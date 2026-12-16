import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeParse } from 'valibot';
import { object, optional, pipe, string } from 'valibot';

import http from '../../contracts/fixtures/http.json' with { type: 'json' };
import type { PeerRole } from '../../contracts/protocol.js';
import {
  REALTIME_API_URL,
  voiceApiUrlValid,
  voiceEntries,
  voiceOf,
  voicePairsComplete,
} from '../../src/core/config/voice.js';
import { MAX_PUSHED_TRACKS, answerVoice, refusal } from '../../src/core/voice/proxy.js';
import type { PushedTrack, VoiceBook, VoiceCall, VoiceSession } from '../../src/core/voice/proxy.js';
import { STUN_SERVERS, TURN_TTL_SECONDS, sfuOf } from '../../src/core/voice/sfu.js';
import { fakeSfu } from './voice-helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const CONFIG = { appId: 'test-app', appSecret: 'test-app-secret', apiUrl: 'https://sfu.test/v1', turn: null };

/**
 * A room's book in memory: who is seated, each seat given to user-<peer id>. Making a session forgets
 * the tracks in forgotten, as if they had been pushed by a session it forgets.
 */
const bookOf = (roles: Record<string, PeerRole>, forgotten: PushedTrack[] = []) => {
  const sessions = new Map<string, VoiceSession>();
  const tracks: PushedTrack[] = [];
  const book: VoiceBook = {
    roleOf: (peerId, userId) => (userId === `user-${peerId}` ? (roles[peerId] ?? null) : null),
    sessionOf: (sessionId) => sessions.get(sessionId) ?? null,
    addSession: (sessionId, session) => {
      sessions.set(sessionId, session);
      return forgotten.splice(0);
    },
    pushedBy: (peerId) => tracks.filter((track) => track.peerId === peerId).length,
    addTracks: (pushed) => void tracks.push(...pushed),
    dropTracks: (sessionId, mids) => {
      for (const mid of mids) {
        const at = tracks.findIndex((track) => track.sessionId === sessionId && track.mid === mid);
        if (at >= 0) tracks.splice(at, 1);
      }
    },
  };
  return { book, sessions, tracks };
};

/** A call, by default from pl. It comes from the person the seat was given to (user-<peer id>). */
const callOf = (call: Partial<VoiceCall>): VoiceCall => ({
  route: 'sessions/new',
  peerId: 'pl',
  userId: `user-${call.peerId ?? 'pl'}`,
  ...call,
});

describe('the refusals of the voice routes', () => {
  it('are worded as the contract’s examples are', () => {
    expect(refusal('not-a-player')).toEqual({ status: 403, body: http.voiceRefusal });
    expect(refusal('transcription-off')).toEqual({ status: 409, body: http.speechRefusal });
  });
});

describe('answerVoice', () => {
  it('makes a session for any seat, a guest’s too, and keeps it as made by that person', async () => {
    fakeSfu();
    const room = bookOf({ guest: 'guest' });

    const made = await answerVoice(callOf({ peerId: 'guest' }), room.book, sfuOf(CONFIG), 'room');

    expect(made.status).toBe(200);
    expect([...room.sessions.values()]).toEqual([{ peerId: 'guest', userId: 'user-guest' }]);
  });

  it('closes what the sessions a new one makes the room forget pushed', async () => {
    const { seen } = fakeSfu();
    const room = bookOf({ pl: 'pl' }, [{ peerId: 'pl', sessionId: 'left', mid: '0', trackName: 'mic', at: 1 }]);

    const made = await answerVoice(callOf({}), room.book, sfuOf(CONFIG), 'room');
    await answerVoice(callOf({}), room.book, sfuOf(CONFIG), 'room');

    expect(made.status).toBe(200);
    expect(seen.map((asked) => [asked.path, asked.body])).toEqual([
      ['apps/test-app/sessions/new', undefined],
      ['apps/test-app/sessions/left/tracks/close', { tracks: [{ mid: '0' }], force: true }],
      ['apps/test-app/sessions/new', undefined],
    ]);
  });

  it('pulls only from sessions of seats in the room now, held by those who made them', async () => {
    fakeSfu();
    const room = bookOf({ pl: 'pl', gm: 'gm' });
    const sfu = sfuOf(CONFIG);
    room.sessions.set('call', { peerId: 'pl', userId: 'user-pl' });
    room.sessions.set('speaker', { peerId: 'gm', userId: 'user-gm' });
    room.sessions.set('left', { peerId: 'away', userId: 'user-away' });
    room.sessions.set('before', { peerId: 'gm', userId: 'someone-before' });
    const pull = (from: string) =>
      answerVoice(
        callOf({
          route: 'tracks/new',
          sessionId: 'call',
          body: { tracks: [{ location: 'remote', sessionId: from, trackName: 'mic' }] },
        }),
        room.book,
        sfu,
        'room'
      );

    expect((await pull('speaker')).status).toBe(200);
    for (const from of ['left', 'before', 'unknown']) expect(await pull(from)).toEqual(refusal('track-not-allowed'));
    expect(
      await answerVoice(
        callOf({ route: 'tracks/new', sessionId: 'call', body: { tracks: [{ location: 'remote', trackName: 'x' }] } }),
        room.book,
        sfu,
        'room'
      )
    ).toEqual(refusal('track-not-allowed'));
  });

  it('keeps nothing of answers that carry no tracks, or that the SFU refused', async () => {
    const room = bookOf({ pl: 'pl' });
    room.sessions.set('call', { peerId: 'pl', userId: 'user-pl' });
    const push = callOf({
      route: 'tracks/new',
      sessionId: 'call',
      body: { tracks: [{ location: 'local', mid: '0', trackName: 'mic' }] },
    });
    const close = callOf({ route: 'tracks/close', sessionId: 'call', body: { tracks: [{ mid: '0' }] } });
    room.tracks.push({ peerId: 'pl', sessionId: 'call', mid: '0', trackName: 'mic', at: 0 });

    fakeSfu(() => ({}));
    await answerVoice(push, room.book, sfuOf(CONFIG), 'room');
    vi.restoreAllMocks();
    fakeSfu(() => ({ tracks: [null] }));
    await answerVoice(push, room.book, sfuOf(CONFIG), 'room');
    vi.restoreAllMocks();
    fakeSfu(() => 404);
    await answerVoice(push, room.book, sfuOf(CONFIG), 'room');
    vi.restoreAllMocks();
    fakeSfu(() => ({ errorCode: 'failed', tracks: [] }));
    await answerVoice(close, room.book, sfuOf(CONFIG), 'room');

    expect(room.tracks).toHaveLength(1);
  });

  it('forgets only the tracks the SFU closed, keeping those it says it could not', async () => {
    const room = bookOf({ pl: 'pl' });
    room.sessions.set('call', { peerId: 'pl', userId: 'user-pl' });
    for (const mid of ['0', '1', '2', '3']) {
      room.tracks.push({ peerId: 'pl', sessionId: 'call', mid, trackName: mid, at: 0 });
    }
    const close = (mids: string[]) =>
      callOf({ route: 'tracks/close', sessionId: 'call', body: { tracks: mids.map((mid) => ({ mid })) } });

    fakeSfu(() => ({ tracks: [{ mid: '0', errorCode: 'failed' }, { mid: '1' }, null, 'odd', { errorCode: 'x' }] }));
    await answerVoice(close(['0', '1']), room.book, sfuOf(CONFIG), 'room');
    vi.restoreAllMocks();
    fakeSfu(() => ({ requiresImmediateRenegotiation: false }));
    await answerVoice(close(['2']), room.book, sfuOf(CONFIG), 'room');

    expect(room.tracks.map((track) => track.mid)).toEqual(['0', '3']);
  });

  it(`closes what it pushed when requests at once took the seat past ${MAX_PUSHED_TRACKS} tracks`, async () => {
    const { seen } = fakeSfu();
    const room = bookOf({ pl: 'pl' });
    room.sessions.set('call', { peerId: 'pl', userId: 'user-pl' });
    // Another request kept its tracks while this one waited on the SFU.
    const counts = [0, MAX_PUSHED_TRACKS + 1];
    room.book.pushedBy = () => counts.shift() as number;

    const pushed = await answerVoice(
      callOf({
        route: 'tracks/new',
        sessionId: 'call',
        body: { tracks: [{ location: 'local', mid: '0', trackName: 'mic' }] },
      }),
      room.book,
      sfuOf(CONFIG),
      'room'
    );

    expect(pushed).toEqual(refusal('too-many-tracks'));
    expect(seen.map((asked) => [asked.path, asked.body])).toEqual([
      ['apps/test-app/sessions/call/tracks/new', { tracks: [{ location: 'local', mid: '0', trackName: 'mic' }] }],
      ['apps/test-app/sessions/call/tracks/close', { tracks: [{ mid: '0' }], force: true }],
    ]);
    expect(room.tracks).toEqual([]);
  });

  it('closes what it pushed when the seat left or became a guest meanwhile', async () => {
    let meanwhile = () => undefined as unknown;
    const { seen } = fakeSfu((asked) => {
      if (asked.path.endsWith('/tracks/new')) meanwhile();
      return undefined;
    });
    const roles: Record<string, PeerRole> = { pl: 'pl' };
    const room = bookOf(roles);
    room.sessions.set('call', { peerId: 'pl', userId: 'user-pl' });
    const push = () =>
      answerVoice(
        callOf({
          route: 'tracks/new',
          sessionId: 'call',
          body: { tracks: [{ location: 'local', mid: '0', trackName: 'mic' }] },
        }),
        room.book,
        sfuOf(CONFIG),
        'room'
      );

    meanwhile = () => (roles.pl = 'guest');
    const demoted = await push();
    roles.pl = 'pl';
    meanwhile = () => delete roles.pl;
    const left = await push();

    expect([demoted, left]).toEqual([refusal('not-a-player'), refusal('not-seated')]);
    expect(seen.filter((asked) => asked.path.endsWith('/tracks/close')).map((asked) => asked.path)).toEqual([
      'apps/test-app/sessions/call/tracks/close',
      'apps/test-app/sessions/call/tracks/close',
    ]);
    expect(room.tracks).toEqual([]);
  });

  it('closes what it pulled when the seat left meanwhile, though not when it became a guest', async () => {
    let meanwhile = () => undefined as unknown;
    const { seen } = fakeSfu((asked) => {
      if (asked.path.endsWith('/tracks/new')) meanwhile();
      return undefined;
    });
    const roles: Record<string, PeerRole> = { pl: 'pl', gm: 'gm' };
    const room = bookOf(roles);
    room.sessions.set('call', { peerId: 'pl', userId: 'user-pl' });
    room.sessions.set('speaker', { peerId: 'gm', userId: 'user-gm' });
    const pull = () =>
      answerVoice(
        callOf({
          route: 'tracks/new',
          sessionId: 'call',
          body: { tracks: [{ location: 'remote', sessionId: 'speaker', trackName: 'mic' }] },
        }),
        room.book,
        sfuOf(CONFIG),
        'room'
      );

    meanwhile = () => (roles.pl = 'guest');
    const demoted = await pull();
    meanwhile = () => delete roles.pl;
    const left = await pull();

    expect(demoted.status).toBe(200);
    expect(left).toEqual(refusal('not-seated'));
    expect(
      seen.filter((asked) => asked.path.endsWith('/tracks/close')).map((asked) => [asked.path, asked.body])
    ).toEqual([['apps/test-app/sessions/call/tracks/close', { tracks: [{ mid: '0' }], force: true }]]);
  });

  it('keeps no session from an answer that carries none', async () => {
    fakeSfu(() => ({ errorCode: 'failed' }));
    const room = bookOf({ pl: 'pl' });

    await answerVoice(callOf({}), room.book, sfuOf(CONFIG), 'room');

    expect(room.sessions.size).toBe(0);
  });

  it('lets anything but the SFU failing go up', async () => {
    const room = bookOf({ pl: 'pl' });
    room.book.sessionOf = () => {
      throw new Error('the store failed');
    };

    await expect(
      answerVoice(callOf({ route: 'renegotiate', sessionId: 'call' }), room.book, sfuOf(CONFIG), 'room')
    ).rejects.toThrow('the store failed');
  });
});

describe('the SFU', () => {
  it('stops sessions hearing the call by closing what they pull, as it lists it, and logs what it could not', async () => {
    const listed = {
      tracks: [
        { location: 'remote', mid: '1', sessionId: 'other', trackName: 'a', status: 'active' },
        { location: 'remote', mid: '2', sessionId: 'other', trackName: 'b', status: 'inactive' },
        { location: 'remote', mid: '3', sessionId: 'other', trackName: 'c', status: 'initializing' },
        { location: 'local', mid: '0', trackName: 'mic', status: 'active' },
        { location: 'remote', status: 'active' },
        'odd',
      ],
    };
    const { seen } = fakeSfu(({ method, path }) => {
      if (method === 'PUT') return path.includes('/refusing/') ? 500 : undefined;
      const sessionId = path.split('/').at(-1) as string;
      return { gone: 410, broken: 503, empty: {}, odd: [] }[sessionId] ?? listed;
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await sfuOf(CONFIG).deafen(['heard', 'gone', 'empty', 'odd', 'broken', 'refusing']);

    expect(seen.filter((asked) => asked.method === 'GET').map((asked) => asked.path)).toEqual(
      ['heard', 'gone', 'empty', 'odd', 'broken', 'refusing'].map((id) => `apps/test-app/sessions/${id}`)
    );
    expect(seen.filter((asked) => asked.method === 'PUT').map((asked) => [asked.path, asked.body])).toEqual([
      ['apps/test-app/sessions/heard/tracks/close', { tracks: [{ mid: '1' }, { mid: '3' }], force: true }],
      ['apps/test-app/sessions/refusing/tracks/close', { tracks: [{ mid: '1' }, { mid: '3' }], force: true }],
    ]);
    expect(errors.mock.calls.map(([message, err]) => [message, (err as Error).message])).toEqual([
      ['Closing pulled tracks failed:', 'reading a session answered 503'],
      ['Closing pulled tracks failed:', 'closing tracks answered 500'],
    ]);
  });

  it('closes tracks without asking the browser, a request for each session, and logs what it could not', async () => {
    const { seen } = fakeSfu();
    await sfuOf(CONFIG).closeTracks([
      { sessionId: 'one', mid: '0' },
      { sessionId: 'two', mid: '0' },
      { sessionId: 'one', mid: '1' },
    ]);
    vi.restoreAllMocks();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A session whose browser has gone (410) has closed its tracks with it: nothing is logged for it.
    const { seen: gone } = fakeSfu(() => 410);
    await sfuOf(CONFIG).closeTracks([{ sessionId: 'gone', mid: '0' }]);
    fakeSfu(() => 500);
    await sfuOf(CONFIG).closeTracks([{ sessionId: 'refusing', mid: '0' }]);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('down'));
    await sfuOf(CONFIG).closeTracks([{ sessionId: 'one', mid: '0' }]);

    expect(seen).toEqual([
      {
        method: 'PUT',
        path: 'apps/test-app/sessions/one/tracks/close',
        body: { tracks: [{ mid: '0' }, { mid: '1' }], force: true },
        authorization: 'Bearer test-app-secret',
      },
      {
        method: 'PUT',
        path: 'apps/test-app/sessions/two/tracks/close',
        body: { tracks: [{ mid: '0' }], force: true },
        authorization: 'Bearer test-app-secret',
      },
    ]);
    expect(gone.map((asked) => asked.path)).toEqual(['apps/test-app/sessions/gone/tracks/close']);
    expect(
      errors.mock.calls.map(([message, err]) => [message, (err as Error).constructor.name, (err as Error).message])
    ).toEqual([
      ['Closing tracks failed:', 'SfuUnreachable', 'closing tracks answered 500'],
      ['Closing tracks failed:', 'SfuUnreachable', expect.stringContaining('TypeError: down')],
    ]);
  });

  it('makes TURN credentials named after the room, with STUN when it cannot', async () => {
    const turn = { ...CONFIG, turn: { keyId: 'key', apiToken: 'turn-token' } };
    const { seen } = fakeSfu();
    const servers = await sfuOf(turn).iceServers('room');
    vi.restoreAllMocks();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const replies = [401, { iceServers: 'none' }];
    fakeSfu(() => replies.shift());
    const refused = await sfuOf(turn).iceServers('room');
    const odd = await sfuOf(turn).iceServers('room');
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('down'));
    const unreachable = await sfuOf(turn).iceServers('room');

    expect(seen).toEqual([
      {
        method: 'POST',
        path: 'turn/keys/key/credentials/generate-ice-servers',
        body: { ttl: TURN_TTL_SECONDS, customIdentifier: 'room' },
        authorization: 'Bearer turn-token',
      },
    ]);
    expect(servers).toEqual([
      { urls: ['stun:stun.cloudflare.com:3478'] },
      { urls: ['turn:t'], username: 'u', credential: 'c' },
    ]);
    expect([refused, odd, unreachable]).toEqual([STUN_SERVERS, STUN_SERVERS, STUN_SERVERS]);
    expect(errors).toHaveBeenCalledTimes(3);
  });
});

describe('the voice settings', () => {
  const schema = pipe(object({ ...voiceEntries, OTHER: optional(string()) }), voicePairsComplete(), voiceApiUrlValid());
  const valid = (env: Record<string, string>) => safeParse(schema, env).success;

  it('take the SFU app and the TURN key each whole or not at all, and only a web address for the API', () => {
    expect(valid({})).toBe(true);
    expect(valid({ REALTIME_SFU_APP_ID: 'a', REALTIME_SFU_APP_SECRET: 's' })).toBe(true);
    expect(valid({ REALTIME_SFU_APP_ID: 'a' })).toBe(false);
    expect(valid({ REALTIME_SFU_APP_ID: 'a', REALTIME_SFU_APP_SECRET: 's', REALTIME_TURN_KEY_ID: 'k' })).toBe(false);
    expect(valid({ REALTIME_API_URL: 'http://localhost:9000/v1' })).toBe(true);
    expect(valid({ REALTIME_API_URL: 'ftp://sfu.example' })).toBe(false);
    expect(valid({ REALTIME_API_URL: 'not a url' })).toBe(false);
  });

  it('read the SFU app, the TURN key and where the API is', () => {
    expect(voiceOf({})).toBeNull();
    expect(voiceOf({ REALTIME_SFU_APP_ID: 'a', REALTIME_SFU_APP_SECRET: 's' })).toEqual({
      appId: 'a',
      appSecret: 's',
      apiUrl: REALTIME_API_URL,
      turn: null,
    });
    expect(
      voiceOf({
        REALTIME_SFU_APP_ID: 'a',
        REALTIME_SFU_APP_SECRET: 's',
        REALTIME_TURN_KEY_ID: 'k',
        REALTIME_TURN_KEY_API_TOKEN: 't',
        REALTIME_API_URL: 'http://localhost:9000/v1/',
      })
    ).toEqual({ appId: 'a', appSecret: 's', apiUrl: 'http://localhost:9000/v1', turn: { keyId: 'k', apiToken: 't' } });
  });
});
