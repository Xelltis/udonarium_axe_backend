import { afterEach, describe, expect, it, vi } from 'vitest';

import http from '../../contracts/fixtures/http.json' with { type: 'json' };
import messages from '../../contracts/fixtures/messages.json' with { type: 'json' };
import { AuthorityEvent } from '../../contracts/protocol.js';
import { readToken } from '../../src/core/auth/tokens.js';
import type { AdminVoiceResponse } from '../../src/core/http/routes/admin-tools.js';
import type { Activity } from '../../src/core/moderation/activity.js';
import { VOICE_ALLOWED } from '../../src/core/moderation/bans.js';
import type { VoiceAllowance } from '../../src/core/moderation/bans.js';
import { MAX_SPEECH_BODY_BYTES, MAX_SPEECH_CLIP_MS } from '../../contracts/protocol.js';
import { MAX_PUSHED_TRACKS, MAX_VOICE_BODY_BYTES } from '../../src/core/voice/proxy.js';
import { MAX_SPEECH_FAILURES } from '../../src/core/voice/speech.js';
import { harness } from '../harness.js';
import { callAdmin } from './admin-helpers.js';
import { BACKEND, callApi } from './auth-helpers.js';
import { ORIGIN, SESSION_SECRET, accessTokenFor, freshIp, jsonOf, shapeOf, withinOneWindow } from './helpers.js';
import { ROOMS, createRoom, eventually, join } from './room-helpers.js';
import {
  callVoice,
  fakeSfu,
  linesOf,
  localTrack,
  remoteTrack,
  sendSpeech,
  stoppedOf,
  transcribing,
  until,
  voiceTokenFor,
  wavOf,
} from './voice-helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
});

/** A room with a GM (gm), a player (pl) and a guest who has not logged in (guest), each with its voice token. */
const table = async () => {
  const roomKey = await createRoom({}, 'gm');
  const gm = await join(roomKey, 'gm');
  const pl = await join(roomKey, 'pl');
  const guest = await join(roomKey, 'guest', { accessToken: null });
  const tokens = {
    gm: gm.welcome.voice?.token as string,
    pl: pl.welcome.voice?.token as string,
    guest: guest.welcome.voice?.token as string,
  };
  return { roomKey, gm: gm.client, pl: pl.client, guest: guest.client, tokens };
};

/** Makes a session of the call and returns its id. */
const sessionOf = async (roomKey: string, token: string) => {
  const res = await callVoice(roomKey, 'sessions/new', token);
  return (await jsonOf<{ sessionId: string }>(res)).sessionId;
};

/** The refusal a voice route answers with. */
const refusalOf = async (res: Response) => {
  const body = await jsonOf<{ error: string; errorCode: string; errorDescription: string }>(res);
  expect(body.errorCode).toBe(body.error);
  expect(shapeOf(body)).toEqual(shapeOf(http.voiceRefusal));
  return [res.status, body.error];
};

/** The status of an answer to a clip: 204, or the refusal's code. */
const outcomeOf = async (res: Response) => (res.status === 204 ? 204 : (await refusalOf(res))[1]);

/**
 * Whether the SFU was asked to close those tracks of a session at once, without asking the browser.
 * In any order: the Vercel version reads them from a Redis hash, whose order differs from one Redis
 * server to the next.
 */
const closedOn = (seen: ReturnType<typeof fakeSfu>['seen'], sessionId: string, mids: string[]) =>
  seen.some((asked) => {
    if (asked.method !== 'PUT' || asked.path !== `apps/test-app/sessions/${sessionId}/tracks/close`) return false;
    const { tracks, force } = asked.body as { tracks: { mid: string }[]; force?: boolean };
    const closed = tracks.map((track) => track.mid).sort();
    return force === true && JSON.stringify(closed) === JSON.stringify([...mids].sort());
  });

describe('the voice token', () => {
  it('comes with welcome and every asset token, naming the room, the seat and its role', async () => {
    const { roomKey, pl } = await table();
    await pl.next('join');
    pl.send({ type: 'asset-token' });
    const renewed = await pl.next('asset-token');

    expect(readToken(renewed.voice?.token as string, 'voice', SESSION_SECRET)).toMatchObject({
      aud: 'voice',
      room: roomKey,
      peer: 'pl',
      uid: 'user-pl',
      role: 'pl',
    });
    expect(renewed.voice?.expiresAt).toBeGreaterThan(Date.now());
  });

  it('is asked for, for this room, before anything else is', async () => {
    const { roomKey, tokens } = await table();
    const other = await createRoom();
    fakeSfu();

    expect(await refusalOf(await callVoice(roomKey, 'sessions/new', null))).toEqual([401, 'voice-token-required']);
    expect(await refusalOf(await callVoice(other, 'sessions/new', tokens.pl))).toEqual([401, 'voice-token-required']);
    expect(await refusalOf(await callVoice(roomKey, 'sessions/new', accessTokenFor('user-pl')))).toEqual([
      401,
      'voice-token-required',
    ]);
    expect(await refusalOf(await callVoice('not-a-room', 'sessions/new', tokens.pl))).toEqual([400, 'invalid-id']);
    expect(await refusalOf(await callVoice(roomKey, 'sessions/old', tokens.pl))).toEqual([404, 'not-found']);
    expect(await refusalOf(await callVoice(roomKey, 'sessions/new', tokens.pl, { method: 'GET' }))).toEqual([
      404,
      'not-found',
    ]);
  });

  it('works only for a seat in the room now, held by the person it was given to, in a room that is there', async () => {
    const { roomKey } = await table();
    const gone = '0'.repeat(32);
    fakeSfu();

    expect(await refusalOf(await callVoice(roomKey, 'sessions/new', voiceTokenFor(roomKey, 'nobody')))).toEqual([
      403,
      'not-seated',
    ]);
    expect(
      await refusalOf(await callVoice(roomKey, 'sessions/new', voiceTokenFor(roomKey, 'pl', { uid: 'someone-else' })))
    ).toEqual([403, 'not-seated']);
    expect(await refusalOf(await callVoice(gone, 'sessions/new', voiceTokenFor(gone, 'pl')))).toEqual([
      404,
      'room-not-found',
    ]);
  });

  it('is not asked for on a room server without the call, or without login', async () => {
    const roomKey = '0'.repeat(32);
    for (const env of [
      { REALTIME_SFU_APP_ID: undefined, REALTIME_SFU_APP_SECRET: undefined },
      { DISCORD_CLIENT_ID: undefined, DISCORD_CLIENT_SECRET: undefined, SESSION_SECRET: undefined },
    ]) {
      const res = await harness.fetchWith(
        new Request(`${BACKEND}/v1/rooms/${roomKey}/voice/sessions/new`, {
          method: 'POST',
          headers: { Origin: ORIGIN, Authorization: `Bearer ${voiceTokenFor(roomKey, 'pl')}` },
        }),
        env
      );
      expect(await refusalOf(res)).toEqual([503, 'voice-unavailable']);
    }
  });

  it('is counted against the rate limit for reads', async () => {
    const { roomKey, tokens } = await table();
    fakeSfu();

    const statuses = await withinOneWindow(async (ip) => {
      const results: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await callApi(`/v1/rooms/${roomKey}/voice/generate-ice-servers`, {
          token: tokens.pl,
          headers: { 'CF-Connecting-IP': ip, 'X-Forwarded-For': ip },
        });
        results.push(res.status);
      }
      return results;
    });

    expect(statuses.at(-1)).toBe(429);
  });
});

describe('the voice routes', () => {
  it('make a session for a seat with the app secret, push its microphone, and let others pull it', async () => {
    const { roomKey, tokens } = await table();
    const { seen } = fakeSfu();

    const made = await callVoice(roomKey, 'sessions/new', tokens.pl);
    const session = (await jsonOf<{ sessionId: string }>(made)).sessionId;
    const offer = { sessionDescription: { type: 'offer', sdp: 'v=0' }, tracks: [localTrack()] };
    const pushed = await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, { body: offer });
    const pushedTrack = (await jsonOf<{ tracks: { trackName: string }[] }>(pushed)).tracks[0]?.trackName as string;
    const listener = await sessionOf(roomKey, tokens.guest);
    const pulled = await callVoice(roomKey, `sessions/${listener}/tracks/new`, tokens.guest, {
      body: { tracks: [remoteTrack(session, pushedTrack)] },
    });

    expect(made.status).toBe(200);
    expect(shapeOf({ sessionId: session })).toEqual(shapeOf(http.voiceSessionNew));
    expect(pushed.status).toBe(200);
    expect(pulled.status).toBe(200);
    expect(seen[0]).toEqual({
      method: 'POST',
      path: 'apps/test-app/sessions/new',
      body: undefined,
      authorization: 'Bearer test-app-secret',
    });
    expect(seen[1]).toMatchObject({
      method: 'POST',
      path: `apps/test-app/sessions/${session}/tracks/new`,
      body: offer,
    });
  });

  it('let only a GM or a player push', async () => {
    const { roomKey, tokens } = await table();
    fakeSfu();
    const session = await sessionOf(roomKey, tokens.guest);

    const res = await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.guest, {
      body: { tracks: [localTrack()] },
    });

    expect(await refusalOf(res)).toEqual([403, 'not-a-player']);
  });

  it('keep each session to the seat that made it', async () => {
    const { roomKey, tokens } = await table();
    const { seen } = fakeSfu();
    const session = await sessionOf(roomKey, tokens.pl);

    for (const [method, path, body] of [
      ['POST', 'tracks/new', { tracks: [localTrack()] }],
      ['PUT', 'renegotiate', { sessionDescription: { type: 'answer', sdp: 'v=0' } }],
      ['PUT', 'tracks/update', { tracks: [localTrack()] }],
      ['PUT', 'tracks/close', { tracks: [{ mid: '0' }], force: false }],
    ] as const) {
      const res = await callVoice(roomKey, `sessions/${session}/${path}`, tokens.gm, { method, body });
      expect(await refusalOf(res)).toEqual([403, 'not-your-session']);
    }
    const own = await callVoice(roomKey, `sessions/${session}/renegotiate`, tokens.pl, {
      method: 'PUT',
      body: { sessionDescription: { type: 'answer', sdp: 'v=0' } },
    });

    expect(own.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ method: 'PUT', path: `apps/test-app/sessions/${session}/renegotiate` });
  });

  it('keep each session to the person who made it, though another takes the seat’s peer id', async () => {
    const { roomKey, pl, tokens } = await table();
    fakeSfu();
    const left = await sessionOf(roomKey, tokens.pl);
    const listener = await sessionOf(roomKey, tokens.gm);
    pl.close();
    await pl.closed;
    const other = await join(roomKey, 'pl', { userId: 'user-other', accessToken: accessTokenFor('user-other') });
    const token = other.welcome.voice?.token as string;
    const pull = (sessionId: string) =>
      callVoice(roomKey, `sessions/${listener}/tracks/new`, tokens.gm, { body: { tracks: [remoteTrack(sessionId)] } });

    const renegotiated = await callVoice(roomKey, `sessions/${left}/renegotiate`, token, {
      method: 'PUT',
      body: { sessionDescription: { type: 'answer', sdp: 'v=0' } },
    });

    expect(await refusalOf(renegotiated)).toEqual([403, 'not-your-session']);
    expect(await refusalOf(await pull(left))).toEqual([403, 'track-not-allowed']);
    expect((await pull(await sessionOf(roomKey, token))).status).toBe(200);
  });

  it('pull only from the call sessions of seats in the room now', async () => {
    const { roomKey, pl, tokens } = await table();
    fakeSfu();
    const speaker = await sessionOf(roomKey, tokens.pl);
    const listener = await sessionOf(roomKey, tokens.gm);
    const pull = (track: object) =>
      callVoice(roomKey, `sessions/${listener}/tracks/new`, tokens.gm, { body: { tracks: [track] } });

    expect((await pull(remoteTrack(speaker))).status).toBe(200);
    expect(await refusalOf(await pull(remoteTrack('unknown')))).toEqual([403, 'track-not-allowed']);
    expect(await refusalOf(await pull({ location: 'remote', trackName: 'x' }))).toEqual([403, 'track-not-allowed']);
    pl.close();
    await pl.closed;
    const after = await eventually(
      () => pull(remoteTrack(speaker)),
      (res) => res.status === 403
    );
    expect(await refusalOf(after)).toEqual([403, 'track-not-allowed']);
  });

  it('check the tracks of an update as those of a new request', async () => {
    const { roomKey, tokens } = await table();
    fakeSfu();
    const speaker = await sessionOf(roomKey, tokens.pl);
    const listener = await sessionOf(roomKey, tokens.guest);
    const update = (token: string, session: string, tracks: object[]) =>
      callVoice(roomKey, `sessions/${session}/tracks/update`, token, { method: 'PUT', body: { tracks } });

    expect((await update(tokens.guest, listener, [{ ...remoteTrack(speaker), mid: '0' }])).status).toBe(200);
    expect(await refusalOf(await update(tokens.guest, listener, [remoteTrack('unknown')]))).toEqual([
      403,
      'track-not-allowed',
    ]);
    expect(await refusalOf(await update(tokens.guest, listener, [localTrack()]))).toEqual([403, 'not-a-player']);
    expect((await update(tokens.pl, speaker, [localTrack()])).status).toBe(200);
  });

  it(`hold a seat to ${MAX_PUSHED_TRACKS} tracks pushed and not closed`, async () => {
    const { roomKey, tokens } = await table();
    fakeSfu();
    const session = await sessionOf(roomKey, tokens.pl);
    const push = (mids: string[]) =>
      callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, { body: { tracks: mids.map(localTrack) } });
    const mids = Array.from({ length: MAX_PUSHED_TRACKS }, (_, i) => String(i));

    expect((await push(mids)).status).toBe(200);
    expect(await refusalOf(await push(['extra']))).toEqual([409, 'too-many-tracks']);
    const closed = await callVoice(roomKey, `sessions/${session}/tracks/close`, tokens.pl, {
      method: 'PUT',
      body: { tracks: [{ mid: '0' }], force: false },
    });
    expect(closed.status).toBe(200);
    expect((await push(['extra'])).status).toBe(200);
  });

  it('forget no track whose closing the SFU refused', async () => {
    const { roomKey, tokens } = await table();
    fakeSfu((asked) => (asked.path.endsWith('/tracks/close') ? 500 : undefined));
    const session = await sessionOf(roomKey, tokens.pl);
    const mids = Array.from({ length: MAX_PUSHED_TRACKS }, (_, i) => String(i));
    await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, { body: { tracks: mids.map(localTrack) } });

    const closed = await callVoice(roomKey, `sessions/${session}/tracks/close`, tokens.pl, {
      method: 'PUT',
      body: { tracks: [{ mid: '0' }] },
    });
    const again = await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, {
      body: { tracks: [localTrack('extra')] },
    });

    expect(closed.status).toBe(500);
    expect(await refusalOf(again)).toEqual([409, 'too-many-tracks']);
  });

  it('keep only the tracks the SFU says it took', async () => {
    const { roomKey, tokens } = await table();
    fakeSfu((asked) =>
      asked.path.endsWith('/tracks/new')
        ? {
            tracks: [
              { mid: '0', trackName: 'a', errorCode: 'failed' },
              { mid: '1' },
              'odd',
              { mid: '2', trackName: 'c' },
            ],
          }
        : undefined
    );
    const session = await sessionOf(roomKey, tokens.pl);
    const mids = Array.from({ length: MAX_PUSHED_TRACKS - 1 }, (_, i) => String(i));

    await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, { body: { tracks: mids.map(localTrack) } });
    // Only one of them was kept, so there is room for one more besides.
    const again = await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, {
      body: { tracks: [localTrack('a'), localTrack('b')] },
    });

    expect(again.status).toBe(200);
  });

  it('turn away what the SFU would not take here', async () => {
    const { roomKey, tokens } = await table();
    fakeSfu();
    const session = await sessionOf(roomKey, tokens.pl);
    const send = (path: string, body: unknown, method = 'POST') =>
      callVoice(roomKey, `sessions/${session}/${path}`, tokens.pl, { method, body });

    for (const res of [
      await send('tracks/new', { autoDiscover: true, tracks: [localTrack()] }),
      await send('tracks/new', { tracks: [localTrack(), remoteTrack(session)] }),
      await send('tracks/new', { tracks: [] }),
      await send('tracks/new', '{not json'),
      await send('tracks/close', { tracks: [{}] }, 'PUT'),
    ]) {
      expect(await refusalOf(res)).toEqual([400, 'invalid-request']);
    }
    expect(await refusalOf(await callVoice(roomKey, 'sessions/a.b/renegotiate', tokens.pl, { method: 'PUT' }))).toEqual(
      [400, 'invalid-request']
    );
  });

  it('pass the SFU’s refusals on, and say when it cannot be reached', async () => {
    const { roomKey, tokens } = await table();
    fakeSfu(() => ({ errorCode: 'session_error', errorDescription: 'no' }));
    const refused = await callVoice(roomKey, 'sessions/new', tokens.pl);
    expect(await jsonOf(refused)).toEqual({ errorCode: 'session_error', errorDescription: 'no' });

    vi.restoreAllMocks();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fakeSfu(() => 'not json');
    expect(await refusalOf(await callVoice(roomKey, 'sessions/new', tokens.pl))).toEqual([502, 'sfu-unreachable']);

    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network down'));
    expect(await refusalOf(await callVoice(roomKey, 'sessions/new', tokens.pl))).toEqual([502, 'sfu-unreachable']);
    expect(errors.mock.calls.map((args) => String(args[0]))).toEqual([
      expect.stringContaining('answered 200 without JSON'),
      expect.stringContaining('network down'),
    ]);
  });

  it(`turn away a body past ${MAX_VOICE_BODY_BYTES} bytes before reading the rest`, async () => {
    const { roomKey, tokens } = await table();
    const { seen } = fakeSfu();

    const big = await callVoice(roomKey, 'sessions/new', tokens.pl, { body: 'x'.repeat(MAX_VOICE_BODY_BYTES + 1) });

    expect(await refusalOf(big)).toEqual([400, 'invalid-request']);
    expect(seen).toEqual([]);
  });

  it('give STUN for a room server without a TURN key', async () => {
    const { roomKey, tokens } = await table();
    fakeSfu();

    const res = await callApi(`/v1/rooms/${roomKey}/voice/generate-ice-servers`, { token: tokens.guest });

    expect(await jsonOf(res)).toEqual(http.voiceIceServersStunOnly);
  });
});

describe('a seat that pushed', () => {
  it('has its tracks closed when it leaves', async () => {
    const { roomKey, pl, tokens } = await table();
    const { seen } = fakeSfu();
    const session = await sessionOf(roomKey, tokens.pl);
    await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, { body: { tracks: [localTrack()] } });

    pl.close();

    expect(await eventually(async () => closedOn(seen, session, ['0']), Boolean)).toBe(true);
  });

  it('has its tracks closed when it becomes a guest, and pushes no more', async () => {
    const { roomKey, gm, pl, tokens } = await table();
    const { seen } = fakeSfu();
    const session = await sessionOf(roomKey, tokens.pl);
    await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, {
      body: { tracks: [localTrack('0'), localTrack('1')] },
    });

    gm.emit([{ eventName: AuthorityEvent.ROLE_REQUEST, data: { peerId: 'pl', role: 'guest' } }]);
    const renewed = await eventually(
      async () => (await pl.nextRaw()).message,
      (message) => typeof message !== 'string' && message.type === 'asset-token'
    );
    const again = await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, {
      body: { tracks: [localTrack('2')] },
    });

    expect(readToken((renewed as { voice: { token: string } }).voice.token, 'voice', SESSION_SECRET)?.role).toBe(
      'guest'
    );
    expect(await eventually(async () => closedOn(seen, session, ['0', '1']), Boolean)).toBe(true);
    expect(await refusalOf(again)).toEqual([403, 'not-a-player']);
  });

  it('has its tracks closed when the room is deleted', async () => {
    const { roomKey, tokens } = await table();
    const { seen } = fakeSfu();
    const session = await sessionOf(roomKey, tokens.pl);
    await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, { body: { tracks: [localTrack()] } });

    const res = await harness.fetch(
      new Request(`${ROOMS}/${roomKey}`, {
        method: 'DELETE',
        headers: {
          Origin: ORIGIN,
          'CF-Connecting-IP': freshIp(),
          Authorization: `Bearer ${accessTokenFor('user-gm')}`,
        },
      })
    );

    expect(res.status).toBe(204);
    expect(await eventually(async () => closedOn(seen, session, ['0']), Boolean)).toBe(true);
  });

  it('stops hearing the call when it leaves or the room is deleted, though not when it becomes a guest', async () => {
    const { roomKey, gm, pl, tokens } = await table();
    const pulling = { location: 'remote', mid: '5', sessionId: 'other', trackName: 'mic', status: 'active' };
    const { seen } = fakeSfu(({ method }) => (method === 'GET' ? { tracks: [pulling] } : undefined));
    const listener = await sessionOf(roomKey, tokens.pl);
    const host = await sessionOf(roomKey, tokens.gm);

    const asked = () => seen.filter((asked) => asked.method === 'GET').map((asked) => asked.path);

    gm.emit([{ eventName: AuthorityEvent.ROLE_REQUEST, data: { peerId: 'pl', role: 'guest' } }]);
    await eventually(
      async () => (await pl.nextRaw()).message,
      (message) => typeof message !== 'string' && message.type === 'asset-token'
    );
    // A request after it, by which time the guest's tracks have been closed.
    await callVoice(roomKey, 'generate-ice-servers', tokens.gm, { method: 'GET' });
    const askedAsGuest = asked();
    pl.close();
    const leftHears = await eventually(async () => closedOn(seen, listener, ['5']), Boolean);
    const res = await harness.fetch(
      new Request(`${ROOMS}/${roomKey}`, {
        method: 'DELETE',
        headers: {
          Origin: ORIGIN,
          'CF-Connecting-IP': freshIp(),
          Authorization: `Bearer ${accessTokenFor('user-gm')}`,
        },
      })
    );

    expect(askedAsGuest).toEqual([]);
    expect(leftHears).toBe(true);
    expect(res.status).toBe(204);
    expect(await eventually(async () => closedOn(seen, host, ['5']), Boolean)).toBe(true);
    // The Vercel version asks again once the copy of the seats has the change.
    expect([...new Set(asked())]).toEqual([`apps/test-app/sessions/${listener}`, `apps/test-app/sessions/${host}`]);
  });

  it('keeps its tracks when nothing it pushed is open', async () => {
    const { pl } = await table();
    const { seen } = fakeSfu();

    pl.close();
    await pl.closed;

    expect(seen).toEqual([]);
  });
});

describe('a clip of speech for the transcription', () => {
  it('is written as its seat’s line in the tab, at the time it says the speech ended', async () => {
    const { roomKey, gm, pl, tokens } = await transcribing();
    const { heard } = fakeSfu(undefined, () => ({ text: ' 扉を開けます ' }));
    const wav = wavOf(1500);
    const endedAt = Date.now() - 2000;

    const res = await sendSpeech(roomKey, tokens.pl, wav, { endedAt });
    const [line] = await linesOf(gm, 1);
    const [same] = await linesOf(pl, 1);

    expect(res.status).toBe(204);
    expect(heard).toMatchObject([{ audio: Buffer.from(wav).toString('base64'), language: 'ja' }]);
    expect(line).toEqual(same);
    expect(line).toMatchObject({
      parentIdentifier: 'voice',
      value: '扉を開けます',
      attributes: { from: 'user-pl', to: '', tag: '', senderRole: 'pl', timestamp: endedAt, transcription: 'pl' },
    });
  });

  it('is heard in the language the GM chose, and writes nothing when nothing was said in it', async () => {
    const { roomKey, gm, tokens } = await transcribing();
    const answers: object[] = [{ text: '' }, { text: 'open the door' }];
    const { heard } = fakeSfu(undefined, () => answers.shift());
    gm.send({ type: 'transcription', on: true, language: 'en' });
    await until(gm, 'transcription', (message) => message.language === 'en');

    const quiet = await sendSpeech(roomKey, tokens.gm, wavOf(1000));
    const before = Date.now();
    const said = await sendSpeech(roomKey, tokens.gm, wavOf(1000), { endedAt: 'soon' });
    const [line] = await linesOf(gm, 1);

    expect([quiet.status, said.status]).toEqual([204, 204]);
    expect(heard.map((asked) => asked.language)).toEqual(['en', 'en']);
    expect(line).toMatchObject({ value: 'open the door', attributes: { from: 'user-gm', transcription: 'gm' } });
    // Without an end it can read, the line goes at the time the clip came.
    expect(line?.attributes.timestamp).toBeGreaterThanOrEqual(before);
  });

  it('is turned away from a guest, a seat not in the room, and without a token for it', async () => {
    const { roomKey, tokens } = await transcribing();
    const other = await createRoom();
    const gone = '0'.repeat(32);
    const { heard } = fakeSfu();
    const wav = wavOf(1000);

    expect(await refusalOf(await sendSpeech(roomKey, tokens.guest, wav))).toEqual([403, 'not-a-player']);
    expect(await refusalOf(await sendSpeech(roomKey, voiceTokenFor(roomKey, 'nobody'), wav))).toEqual([
      403,
      'not-seated',
    ]);
    expect(
      await refusalOf(await sendSpeech(roomKey, voiceTokenFor(roomKey, 'pl', { uid: 'someone-else' }), wav))
    ).toEqual([403, 'not-seated']);
    expect(await refusalOf(await sendSpeech(roomKey, null, wav))).toEqual([401, 'voice-token-required']);
    expect(await refusalOf(await sendSpeech(other, tokens.pl, wav))).toEqual([401, 'voice-token-required']);
    expect(await refusalOf(await sendSpeech('not-a-room', tokens.pl, wav))).toEqual([400, 'invalid-id']);
    expect(await refusalOf(await sendSpeech(gone, voiceTokenFor(gone, 'pl'), wav))).toEqual([404, 'room-not-found']);
    expect(heard).toEqual([]);
  });

  it('is turned away while the transcription is off', async () => {
    const { roomKey, gm, tokens } = await transcribing();
    const { heard } = fakeSfu();
    gm.send({ type: 'transcription', on: false });
    await until(gm, 'transcription', (message) => !message.on);

    expect(await refusalOf(await sendSpeech(roomKey, tokens.pl, wavOf(1000)))).toEqual([409, 'transcription-off']);
    expect(heard).toEqual([]);
  });

  it(`is taken only as a WAV of the form Whisper hears, up to ${MAX_SPEECH_BODY_BYTES} bytes`, async () => {
    const { roomKey, tokens } = await transcribing();
    const { heard } = fakeSfu();
    const big = new Uint8Array(MAX_SPEECH_BODY_BYTES + 1);
    big.set(wavOf(1000).subarray(0, 44));

    for (const wav of [
      wavOf(1000, { rate: 48_000 }),
      wavOf(100),
      wavOf(MAX_SPEECH_CLIP_MS + 1),
      big,
      new Uint8Array(),
    ]) {
      expect(await refusalOf(await sendSpeech(roomKey, tokens.pl, wav))).toEqual([400, 'invalid-audio']);
    }
    expect(heard).toEqual([]);
  });

  it('is turned away where the room server does not transcribe, or carries no call', async () => {
    const roomKey = '0'.repeat(32);
    const ask = (env: Record<string, string | undefined>) =>
      harness.fetchWith(
        new Request(`${BACKEND}/v1/rooms/${roomKey}/voice/speech`, {
          method: 'POST',
          headers: { Origin: ORIGIN, Authorization: `Bearer ${voiceTokenFor(roomKey, 'pl')}` },
          body: wavOf(1000),
        }),
        env
      );

    expect(await refusalOf(await ask({ TRANSCRIPTION_MINUTES_PER_DAY: '0' }))).toEqual([
      503,
      'transcription-unavailable',
    ]);
    expect(await refusalOf(await ask({ REALTIME_SFU_APP_ID: undefined, REALTIME_SFU_APP_SECRET: undefined }))).toEqual([
      503,
      'voice-unavailable',
    ]);
  });

  it('is counted against the rate limit for reads', async () => {
    const { roomKey, tokens } = await transcribing();
    fakeSfu();

    const statuses = await withinOneWindow(async (ip) => {
      const results: number[] = [];
      for (let i = 0; i < 6; i++) results.push((await sendSpeech(roomKey, tokens.pl, wavOf(1000), { ip })).status);
      return results;
    });

    expect(statuses.at(-1)).toBe(429);
  });

  it('that uses up the day’s minutes is written, and then the transcription stops for everyone', async () => {
    const { roomKey, gm, pl, tokens } = await transcribing();
    fakeSfu();
    const ask = (wav: Uint8Array<ArrayBuffer>) =>
      harness.fetchWith(
        new Request(`${BACKEND}/v1/rooms/${roomKey}/voice/speech`, {
          method: 'POST',
          headers: { Origin: ORIGIN, Authorization: `Bearer ${tokens.pl}`, 'CF-Connecting-IP': freshIp() },
          body: wav,
        }),
        { TRANSCRIPTION_MINUTES_PER_DAY: '1' }
      );

    const first = await ask(wavOf(30_000));
    const last = await ask(wavOf(30_000));
    const lines = await linesOf(gm, 2);
    const stopped = await stoppedOf(pl);

    expect([first.status, last.status]).toEqual([204, 204]);
    expect(lines).toHaveLength(2);
    expect(stopped).toMatchObject({ on: false, tab: 'voice', stopped: 'limit' });
  });

  it(`stops the transcription when Whisper fails on ${MAX_SPEECH_FAILURES} in a row`, async () => {
    const { roomKey, gm, tokens } = await transcribing();
    const answers: (object | number)[] = [500, 500, { text: 'ok' }, 500, 500, 500];
    fakeSfu(undefined, () => answers.shift());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const statuses: unknown[] = [];
    for (let i = 0; i < 6; i++) statuses.push(await outcomeOf(await sendSpeech(roomKey, tokens.pl, wavOf(1000))));
    const stopped = await stoppedOf(gm);

    expect(statuses).toEqual([
      'transcription-failed',
      'transcription-failed',
      204,
      'transcription-failed',
      'transcription-failed',
      'transcription-failed',
    ]);
    expect(stopped).toMatchObject({ on: false, stopped: 'failed' });
    expect(errors.mock.calls.map((args) => args[0])).toEqual(Array(5).fill('Hearing speech failed:'));
  });

  it('writes nothing, and counts no failure, once the room is deleted while Whisper hears it', async () => {
    const { roomKey, tokens } = await transcribing();
    const { promise: held, resolve: answerNow } = Promise.withResolvers<undefined>();
    const short = Buffer.from(wavOf(1000)).toString('base64');
    // Whisper answers nothing until the room has been deleted: the short clip was heard, the long one failed.
    const { heard } = fakeSfu(undefined, async (asked) => {
      await held;
      return asked.audio === short ? { text: 'too late' } : 500;
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sent = [sendSpeech(roomKey, tokens.pl, wavOf(1000)), sendSpeech(roomKey, tokens.pl, wavOf(2000))];
    await eventually(
      async () => heard.length,
      (count) => count === sent.length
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
    const [late, failed] = await Promise.all(sent);

    expect(deleted.status).toBe(204);
    expect(late?.status).toBe(204);
    expect(await refusalOf(failed as Response)).toEqual([502, 'transcription-failed']);
  });
});

describe('the operator’s say on the call', () => {
  /** Sets what the operator lets the rooms use of the call, from the dashboard. */
  const allow = async (voice: VoiceAllowance) =>
    jsonOf<AdminVoiceResponse>(await callAdmin('voice', { method: 'PUT', body: voice }));

  /** Whether the operator’s record has that step. */
  const noted = (detail: string) =>
    eventually(
      async () => (await jsonOf<{ activity: Activity[] }>(await callAdmin('activity'))).activity,
      (entries) => entries.some((entry) => entry.detail === detail)
    );

  it('stops the call in every room with someone in it at once, and gives it back', async () => {
    const { roomKey, gm, pl, tokens } = await transcribing();
    const { seen } = fakeSfu();
    const session = await sessionOf(roomKey, tokens.pl);
    await callVoice(roomKey, `sessions/${session}/tracks/new`, tokens.pl, { body: { tracks: [localTrack()] } });
    try {
      expect(await jsonOf<AdminVoiceResponse>(await callAdmin('voice'))).toEqual({
        voice: VOICE_ALLOWED,
        carries: VOICE_ALLOWED,
      });
      expect(await allow({ call: false, transcription: true })).toEqual({
        voice: { call: false, transcription: true },
        carries: VOICE_ALLOWED,
      });

      expect(await until(pl, 'voice')).toEqual(messages.server.voiceStopped);
      expect(await until(gm, 'voice')).toEqual(messages.server.voiceStopped);
      expect(await eventually(async () => closedOn(seen, session, ['0']), Boolean)).toBe(true);
      expect(await refusalOf(await callVoice(roomKey, 'sessions/new', tokens.pl))).toEqual([503, 'voice-unavailable']);
      expect(await refusalOf(await sendSpeech(roomKey, tokens.pl, wavOf(1000)))).toEqual([
        503,
        'transcription-unavailable',
      ]);
      expect((await join(roomKey, 'late')).welcome.voice).toBeUndefined();
    } finally {
      expect((await allow(VOICE_ALLOWED)).voice).toEqual(VOICE_ALLOWED);
    }

    const back = await until(pl, 'voice');
    expect(back.voice).toEqual({
      token: expect.any(String),
      expiresAt: expect.any(Number),
      transcription: { on: false, tab: 'voice', language: 'ja' },
    });
    expect(await sessionOf(roomKey, back.voice?.token as string)).toEqual(expect.any(String));
    expect(await noted('voice call=off,transcription=on')).not.toEqual([]);
    expect(await noted('voice call=on,transcription=on')).not.toEqual([]);
    expect((await callAdmin('voice', { method: 'PUT', body: { call: 'no', transcription: true } })).status).toBe(400);
    expect((await callAdmin('voice', { method: 'PUT', body: '{' })).status).toBe(400);
  });

  it('stops the transcription alone, turning it off, and the call goes on', async () => {
    const { roomKey, gm, pl, tokens } = await transcribing();
    const { heard } = fakeSfu();
    try {
      await allow({ call: true, transcription: false });

      expect(await until(pl, 'voice')).toEqual({
        type: 'voice',
        voice: { token: expect.any(String), expiresAt: expect.any(Number) },
      });
      expect(await refusalOf(await sendSpeech(roomKey, tokens.pl, wavOf(1000)))).toEqual([
        503,
        'transcription-unavailable',
      ]);
      expect(await sessionOf(roomKey, tokens.pl)).toEqual(expect.any(String));
      gm.send({ type: 'transcription', on: true, tab: 'voice' });
      expect((await until(gm, 'transcription', (message) => message.refused !== undefined)).refused).toBe(
        'unavailable'
      );
    } finally {
      await allow(VOICE_ALLOWED);
    }

    expect((await until(pl, 'voice')).voice?.transcription).toEqual({ on: false, tab: 'voice', language: 'ja' });
    expect(heard).toEqual([]);
  });

  it('reaches a room that had nobody in it when someone next comes in', async () => {
    const roomKey = await createRoom({}, 'gm');
    fakeSfu();
    try {
      await allow({ call: false, transcription: false });
      const gm = await join(roomKey, 'gm');

      expect(gm.welcome.voice).toBeUndefined();
      // The Vercel version's owner writes what it heard with the room's meta, which the routes read.
      expect(
        await eventually(
          async () => (await callVoice(roomKey, 'sessions/new', voiceTokenFor(roomKey, 'gm', { role: 'gm' }))).status,
          (status) => status === 503
        )
      ).toBe(503);
    } finally {
      await allow(VOICE_ALLOWED);
    }
  });

  it('says what the room server carries of the call', async () => {
    const carriesOf = async (env: Record<string, string | undefined>) =>
      (await jsonOf<AdminVoiceResponse>(await callAdmin('voice', { env }))).carries;

    expect(await carriesOf({ TRANSCRIPTION_MINUTES_PER_DAY: '0' })).toEqual({ call: true, transcription: false });
    expect(await carriesOf({ REALTIME_SFU_APP_ID: undefined, REALTIME_SFU_APP_SECRET: undefined })).toEqual({
      call: false,
      transcription: false,
    });
  });
});
