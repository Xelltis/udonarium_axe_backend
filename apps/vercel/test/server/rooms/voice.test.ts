import { afterEach, describe, expect, it, vi } from 'vitest';

import type { VoiceConfig } from '../../../src/core/config/voice.js';
import { MAX_SESSIONS_PER_SEAT, UNSEATED_SESSION_KEEP_MS } from '../../../src/core/voice/proxy.js';
import type { PushedTrack } from '../../../src/core/voice/proxy.js';
import { sfuOf } from '../../../src/core/voice/sfu.js';
import { vercelBackend } from '../../../src/server/backend.js';
import type { Redis } from '../../../src/server/redis.js';
import { createRoom, roomKeysOf } from '../../../src/server/rooms/keys.js';
import { hangUpSeat, redisVoiceBook, silenceSeat } from '../../../src/server/rooms/voice.js';
import { SFU, fakeSfu } from '../../shared/voice-helpers.js';
import { freshKey, useRedis } from '../redis-helpers.js';
import { depsOf } from '../server-helpers.js';

const connection = useRedis();

afterEach(() => {
  vi.restoreAllMocks();
});

const CONFIG: VoiceConfig = { appId: 'test-app', appSecret: 'test-app-secret', apiUrl: SFU, turn: null };

/** A room in a Redis prefix of its own, with its voice book. */
const roomOf = async (made = true) => {
  const key = freshKey();
  const { redis } = connection;
  if (made) {
    await createRoom(
      redis,
      key,
      { roomKey: 'room', roomId: 'abc', name: 'room', password: '', creatorUserId: 'user-gm', host: 'h' },
      3600
    );
  }
  const keys = roomKeysOf(key, 'room');
  return { redis, keys, book: redisVoiceBook(redis, keys) };
};

const trackOf = (peerId: string, sessionId: string, mid: string): PushedTrack => ({
  peerId,
  sessionId,
  mid,
  trackName: `${sessionId}-${mid}`,
  at: 1,
});

describe('the voice book in Redis', () => {
  it('reads a seat’s role from the copy of the seats the owner writes, by the person it was given to', async () => {
    const { redis, keys, book } = await roomOf();
    await redis.hSet(keys.seats, 'conn', JSON.stringify({ peerId: 'pl', userId: 'user-pl', role: 'pl' }));

    expect(await book.roleOf('pl')).toBe('pl');
    expect(await book.roleOf('pl', 'user-pl')).toBe('pl');
    expect(await book.roleOf('pl', 'user-gm')).toBeNull();
    expect(await book.roleOf('gone')).toBeNull();
  });

  it('waits once, for the first seat looked for, the one that asks, to reach the copy', async () => {
    const { redis, keys } = await roomOf();
    const late = redisVoiceBook(redis, keys, 100);
    const seated = redisVoiceBook(redis, keys, 60_000);

    const asked = late.roleOf('late', 'user-late');
    await redis.hSet(keys.seats, 'conn', JSON.stringify({ peerId: 'late', userId: 'user-late', role: 'pl' }));

    expect(await asked).toBe('pl');
    expect(await late.roleOf('gone')).toBeNull();
    expect(await seated.roleOf('late', 'user-late')).toBe('pl');
    expect(await seated.roleOf('gone')).toBeNull();
  });

  it('keeps sessions as their seats’, forgetting each seat’s oldest with what they pushed', async () => {
    const { keys, redis, book } = await roomOf();
    const made: string[] = [];
    const first: PushedTrack[][] = [];
    for (let i = 0; i <= MAX_SESSIONS_PER_SEAT; i++) {
      made.push(`s${i}`);
      first.push(await book.addSession(`s${i}`, { peerId: 'pl', userId: 'user-pl' }));
      if (i === 0) await book.addTracks([trackOf('pl', 's0', '0'), trackOf('pl', 's0', '1')]);
    }
    await book.addSession('other', { peerId: 'gm', userId: 'user-gm' });
    await book.addTracks([trackOf('pl', 's1', '0')]);
    // s5 forgets s1 and the track it pushed; s6 forgets s2, which pushed nothing.
    const forgotten = [
      await book.addSession('s5', { peerId: 'pl', userId: 'user-pl' }),
      await book.addSession('s6', { peerId: 'pl', userId: 'user-pl' }),
    ];

    expect(forgotten).toEqual([[trackOf('pl', 's1', '0')], []]);
    expect(first.at(-1)?.sort((a, b) => a.mid.localeCompare(b.mid))).toEqual([
      trackOf('pl', 's0', '0'),
      trackOf('pl', 's0', '1'),
    ]);
    expect(await book.sessionOf('s0')).toBeNull();
    expect(await book.sessionOf('s1')).toBeNull();
    expect(await book.sessionOf('s2')).toBeNull();
    expect(await book.sessionOf('s3')).toEqual({ peerId: 'pl', userId: 'user-pl' });
    expect(await book.sessionOf('other')).toEqual({ peerId: 'gm', userId: 'user-gm' });
    expect(await book.pushedBy('pl')).toBe(0);
    expect(await redis.hLen(keys.voiceTracks)).toBe(0);
  });

  it('forgets the sessions of seats no longer in the room once they are a day old', async () => {
    const { keys, redis, book } = await roomOf();
    await redis.hSet(keys.seats, 'conn', JSON.stringify({ peerId: 'gm', userId: 'user-gm', role: 'gm' }));
    const [seconds] = await redis.time();
    const old = Number(seconds) * 1000 - UNSEATED_SESSION_KEEP_MS - 1000;
    await redis.hSet(keys.voiceSessions, {
      stale: JSON.stringify({ peerId: 'gone', userId: 'user-gone', at: old }),
      seated: JSON.stringify({ peerId: 'gm', userId: 'user-gm', at: old }),
      recent: JSON.stringify({ peerId: 'away', userId: 'user-away', at: Number(seconds) * 1000 }),
    });
    await book.addTracks([trackOf('gone', 'stale', '0')]);

    const forgotten = await book.addSession('new', { peerId: 'gm', userId: 'user-gm' });

    expect(forgotten).toEqual([trackOf('gone', 'stale', '0')]);
    expect(await book.sessionOf('stale')).toBeNull();
    expect(await book.sessionOf('seated')).toEqual({ peerId: 'gm', userId: 'user-gm' });
    expect(await book.sessionOf('recent')).toEqual({ peerId: 'away', userId: 'user-away' });
  });

  it('counts the tracks a seat pushed and not closed', async () => {
    const { book } = await roomOf();
    await book.addTracks([trackOf('pl', 'a', '0'), trackOf('pl', 'a', '1'), trackOf('gm', 'b', '0')]);
    await book.dropTracks('a', ['0', 'never']);
    await book.dropTracks('a', []);

    expect(await book.pushedBy('pl')).toBe(1);
    expect(await book.pushedBy('gm')).toBe(1);
  });

  it('keeps nothing for a room that is not there, or is being deleted', async () => {
    const missing = await roomOf(false);
    const deleting = await roomOf();
    await deleting.redis.hSet(deleting.keys.meta, 'deleting', '1');

    for (const { redis, keys, book } of [missing, deleting]) {
      await book.addSession('s', { peerId: 'pl', userId: 'user-pl' });
      await book.addTracks([trackOf('pl', 's', '0')]);
      expect(await redis.exists([keys.voiceSessions, keys.voiceTracks])).toBe(0);
    }
  });
});

describe('silencing a seat', () => {
  it('closes what it pushed, session by session, and forgets it', async () => {
    const { keys, book, redis } = await roomOf();
    const { seen } = fakeSfu();
    await book.addTracks([trackOf('pl', 'a', '0'), trackOf('pl', 'a', '1'), trackOf('pl', 'b', '0')]);
    await book.addTracks([trackOf('gm', 'c', '0')]);

    await silenceSeat(redis, keys, sfuOf(CONFIG), 'pl');
    await silenceSeat(redis, keys, sfuOf(CONFIG), 'guest');

    // Redis gives a hash's fields in no set order.
    const closed = seen.map(({ path, body }) => {
      const { tracks, force } = body as { tracks: { mid: string }[]; force: boolean };
      return [path, tracks.map(({ mid }) => mid).sort(), force];
    });
    expect(closed.sort()).toEqual([
      ['apps/test-app/sessions/a/tracks/close', ['0', '1'], true],
      ['apps/test-app/sessions/b/tracks/close', ['0'], true],
    ]);
    expect(await book.pushedBy('pl')).toBe(0);
    expect(await book.pushedBy('gm')).toBe(1);
  });

  it('hangs a seat up: closes what it pushed, and what each of its sessions pulls', async () => {
    const { keys, book, redis } = await roomOf();
    const pulling = { location: 'remote', mid: '5', sessionId: 'other', trackName: 'mic', status: 'active' };
    const { seen } = fakeSfu(({ method, path }) =>
      method === 'GET' ? { tracks: path.endsWith('/call') ? [pulling] : [] } : undefined
    );
    await book.addSession('call', { peerId: 'pl', userId: 'user-pl' });
    await book.addSession('reloaded', { peerId: 'pl', userId: 'user-pl' });
    await book.addSession('other', { peerId: 'gm', userId: 'user-gm' });
    await book.addTracks([trackOf('pl', 'reloaded', '0')]);

    await hangUpSeat(redis, keys, sfuOf(CONFIG), 'pl');
    await hangUpSeat(redis, keys, sfuOf(CONFIG), 'guest');

    expect(seen.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
      'GET apps/test-app/sessions/call',
      'GET apps/test-app/sessions/reloaded',
      'PUT apps/test-app/sessions/call/tracks/close',
      'PUT apps/test-app/sessions/reloaded/tracks/close',
    ]);
    expect(seen.filter(({ method }) => method === 'PUT').map(({ body }) => body)).toContainEqual({
      tracks: [{ mid: '5' }],
      force: true,
    });
    expect(await book.pushedBy('pl')).toBe(0);
  });

  it('tells of what it could not close, and of a Redis it could not reach', async () => {
    const { keys, book, redis } = await roomOf();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fakeSfu(() => 500);
    await book.addTracks([trackOf('pl', 'a', '0')]);
    const down = {
      hVals: () => Promise.reject(new Error('down')),
      hGetAll: () => Promise.reject(new Error('down')),
    } as unknown as Redis;

    await silenceSeat(redis, keys, sfuOf(CONFIG), 'pl');
    await hangUpSeat(down, keys, sfuOf(CONFIG), 'pl');

    expect(errors.mock.calls.map((args) => args[0]).sort()).toEqual([
      'Closing pulled tracks failed:',
      'Closing tracks failed:',
      'Closing tracks failed:',
    ]);
    expect(await book.pushedBy('pl')).toBe(0);
  });
});

describe('the voice routes on the Vercel backend', () => {
  it('carry no call without an SFU app', async () => {
    const backend = vercelBackend(await depsOf(connection.redis));

    expect(await backend.rooms.voice('room', { route: 'ice', peerId: 'pl', userId: 'user-pl' })).toMatchObject({
      status: 503,
      body: { errorCode: 'voice-unavailable' },
    });
  });
});
