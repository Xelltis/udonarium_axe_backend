import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cloudflareBackend } from '../src/backend';
import type { RoomDurableObject } from '../src/rooms/room';
import { UNSEATED_SESSION_KEEP_MS } from '../src/core/voice/proxy';
import type { VoiceAnswer } from '../src/core/voice/proxy';
import { WHISPER, dayOf, whisperInput } from '../src/core/voice/speech';
import { harness } from './harness';
import { ORIGIN, accessTokenFor, freshIp } from './shared/helpers';
import { ROOMS, createRoom, eventually, join } from './shared/room-helpers';
import { callVoice, fakeSfu, localTrack, pushMicrophone, transcribing, until, wavOf } from './shared/voice-helpers';

afterEach(() => {
  vi.restoreAllMocks();
});

const stubOf = (roomKey: string) => env.ROOMS.getByName(roomKey);

const sqlOf = (roomKey: string, run: (sql: SqlStorage) => unknown) =>
  runInDurableObject(stubOf(roomKey), (_instance, state) => void run(state.storage.sql));

describe('the call in a room', () => {
  it('forgets the sessions of a seat no longer in the room once they are a day old', async () => {
    const { roomKey, pl, tokens } = await transcribing();
    fakeSfu();
    const gone = (await pushMicrophone(roomKey, tokens.pl)).sessionId;
    const kept = (await pushMicrophone(roomKey, tokens.gm)).sessionId;
    pl.close();
    await pl.closed;
    await runInDurableObject(stubOf(roomKey), (_instance, state) =>
      state.storage.sql.exec('UPDATE voice_sessions SET at = at - ?', UNSEATED_SESSION_KEEP_MS + 1)
    );

    await callVoice(roomKey, 'sessions/new', tokens.gm);
    const sessions = await runInDurableObject(stubOf(roomKey), (_instance, state) =>
      state.storage.sql.exec<{ session_id: string }>('SELECT session_id FROM voice_sessions').toArray()
    );

    expect(sessions.map((row) => row.session_id)).toContain(kept);
    expect(sessions.map((row) => row.session_id)).not.toContain(gone);
  });

  it('forgets a seat’s oldest sessions as it makes new ones, closing what they pushed', async () => {
    const { roomKey, tokens } = await transcribing();
    const { seen } = fakeSfu();
    // All in the same millisecond: they keep the order they were made in.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const sessions: string[] = [];
    for (let i = 0; i < 5; i++) sessions.push((await pushMicrophone(roomKey, tokens.pl)).sessionId);

    const oldest = await callVoice(roomKey, `sessions/${sessions[0]}/renegotiate`, tokens.pl, { method: 'PUT' });
    const next = await callVoice(roomKey, `sessions/${sessions[1]}/renegotiate`, tokens.pl, { method: 'PUT' });

    expect(oldest.status).toBe(403);
    expect(next.status).toBe(200);
    expect(
      seen.filter((asked) => asked.path.endsWith('/tracks/close')).map((asked) => [asked.path, asked.body])
    ).toEqual([[`apps/test-app/sessions/${sessions[0]}/tracks/close`, { tracks: [{ mid: '0' }], force: true }]]);
  });

  it('tells of tracks it could not close', async () => {
    const { roomKey, pl, tokens } = await transcribing();
    fakeSfu((asked) => (asked.path.endsWith('/tracks/close') ? 500 : undefined));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await pushMicrophone(roomKey, tokens.pl);

    pl.close();

    await eventually(
      async () => errors.mock.calls.map((args) => String(args[0])),
      (messages) => messages.includes('Closing tracks failed:')
    );
  });
});

describe('the transcription in a room', () => {
  it('hears the speech through Workers AI where no model stands in for it', async () => {
    const run = vi.fn(async () => ({ text: 'heard' }));
    const backend = cloudflareBackend(
      { ...env, TRANSCRIPTION_MODEL_URL: undefined, AI: { run } as unknown as Ai },
      () => undefined
    );
    const wav = wavOf(1000);

    expect(await backend.hear(wav, 'ja')).toEqual({ text: 'heard' });
    expect(run).toHaveBeenCalledWith(WHISPER, whisperInput(wav, 'ja'));
  });

  it('cannot be turned on again the day its minutes are used up, but can the next', async () => {
    const { roomKey, gm } = await transcribing();
    gm.send({ type: 'transcription', on: false });
    await until(gm, 'transcription', (message) => !message.on);
    // The Worker's 240 minutes a day.
    await sqlOf(roomKey, (sql) =>
      sql.exec('UPDATE voice_state SET speech_day = ?, speech_ms = ?', dayOf(), 240 * 60_000)
    );

    gm.send({ type: 'transcription', on: true });
    const refused = await until(gm, 'transcription', (message) => message.refused !== undefined);
    await sqlOf(roomKey, (sql) => sql.exec("UPDATE voice_state SET speech_day = '2000-01-01'"));
    gm.send({ type: 'transcription', on: true });
    const on = await until(gm, 'transcription', (message) => message.by !== undefined);

    expect(refused).toMatchObject({ on: false, refused: 'limit' });
    expect(on).toMatchObject({ on: true, tab: 'voice' });
  });
});

describe('a room without the call', () => {
  it('carries none where the Worker has no SFU app, and no transcription where it is turned off', async () => {
    const roomKey = await createRoom();
    const call = { route: 'sessions/new', peerId: 'pl', userId: 'user-pl' } as const;

    const answers = await runInDurableObject(stubOf(roomKey), async (instance: RoomDurableObject) => {
      const kept = instance as unknown as { env: Env };
      const original = kept.env;
      const before = instance.voice()?.transcription();
      kept.env = { ...original, TRANSCRIPTION_MINUTES_PER_DAY: '0' } as Env;
      const transcription = instance.voice()?.transcription();
      // Turned on just as the operator turned it off: nothing is heard.
      before?.set({ on: true, tab: '', language: 'ja' });
      kept.env = { ...original, REALTIME_SFU_APP_ID: undefined, REALTIME_SFU_APP_SECRET: undefined } as Env;
      const none = instance.voice();
      const refused = ((await instance.voiceRequest(call)).body as { errorCode: string }).errorCode;
      kept.env = original;
      return { transcription, none, refused };
    });
    const gone = (await stubOf('d'.repeat(32)).voiceRequest(call)) as unknown as VoiceAnswer;
    await runInDurableObject(stubOf('c'.repeat(32)), (instance: RoomDurableObject) =>
      instance.voice()?.transcription()?.set({ on: true, tab: 'voice', language: 'ja' })
    );

    expect(answers.transcription).toBeNull();
    expect(answers.none).toBeNull();
    expect(answers.refused).toBe('voice-unavailable');
    expect(gone.body).toMatchObject({ errorCode: 'room-not-found' });
  });
});

describe('a room deleted while the SFU is asked', () => {
  it('keeps nothing of what the SFU answers after, nor of what a room that never called is asked', async () => {
    const roomKey = await createRoom({}, 'gm');
    const token = (await join(roomKey, 'gm')).welcome.voice?.token as string;
    const sfu = fakeSfu();
    const tables = () =>
      runInDurableObject(stubOf(roomKey), (_instance, state) =>
        state.storage.sql
          .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'voice_%'")
          .toArray()
      );
    const unknown = await callVoice(roomKey, 'sessions/unknown/renegotiate', token, {
      method: 'PUT',
      body: { sessionDescription: { type: 'answer', sdp: 'v=0' } },
    });
    const untouched = await tables();
    const session = (await (await callVoice(roomKey, 'sessions/new', token)).json<{ sessionId: string }>()).sessionId;
    await callVoice(roomKey, `sessions/${session}/tracks/new`, token, { body: { tracks: [localTrack('0')] } });
    // The SFU answers nothing more until the room has been deleted.
    const answer = sfu.spy.getMockImplementation() as typeof fetch;
    const { promise: held, resolve: answerNow } = Promise.withResolvers<undefined>();
    sfu.spy.mockImplementation(async (input, init) => {
      await held;
      return answer(input, init);
    });
    const before = sfu.spy.mock.calls.length;

    const asked = [
      callVoice(roomKey, 'sessions/new', token),
      callVoice(roomKey, `sessions/${session}/tracks/new`, token, { body: { tracks: [localTrack('1')] } }),
      callVoice(roomKey, `sessions/${session}/tracks/close`, token, {
        method: 'PUT',
        body: { tracks: [{ mid: '0' }] },
      }),
    ];
    await eventually(
      async () => sfu.spy.mock.calls.length - before,
      (count) => count === asked.length
    );
    const deleted = await harness.fetch(
      new Request(`${ROOMS}/${roomKey}`, {
        method: 'DELETE',
        headers: {
          Origin: ORIGIN,
          'CF-Connecting-IP': freshIp(),
          Authorization: `Bearer ${accessTokenFor('user-gm')}`,
        },
      })
    );
    answerNow(undefined);
    const answered = await Promise.all(asked);

    expect(unknown.status).toBe(403);
    expect(untouched).toEqual([]);
    expect(deleted.status).toBe(204);
    expect(answered.map((res) => res.status)).toEqual([200, 403, 200]);
    expect(await tables()).toEqual([]);
    // What was pushed as the room went is closed again.
    expect(
      sfu.seen.some(
        (call) =>
          call.path === `apps/test-app/sessions/${session}/tracks/close` &&
          JSON.stringify(call.body) === JSON.stringify({ tracks: [{ mid: '1' }], force: true })
      )
    ).toBe(true);
  });
});
