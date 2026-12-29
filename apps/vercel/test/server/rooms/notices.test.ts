import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';

import { PUSH_KINDS, SyncEvent } from '../../../contracts/protocol.js';
import type { PushNotice } from '../../../contracts/protocol.js';
import type { PushPost } from '../../../src/core/push/web-push.js';
import { memoryBucket } from '../../../src/server/assets/bucket.js';
import { vercelBackend } from '../../../src/server/backend.js';
import { backendProvider, createServerDeps } from '../../../src/server/deps.js';
import type { ServerDeps } from '../../../src/server/backend.js';
import { connectRedis } from '../../../src/server/redis.js';
import { roomKeysOf, tellingKeyOf } from '../../../src/server/rooms/keys.js';
import { browserOf, vapidKeys } from '../../shared/push-helpers.js';
import { REDIS_URL } from '../redis-helpers.js';
import { configOf } from '../server-helpers.js';
import { FakeWs } from './fake-ws.js';

// Telling people of a room kept for play over days while their page is closed, where the room server has no
// clock of its own: by the room's owner while anyone is in it, and else with the next request or a cron.

const HOUR = 60 * 60 * 1000;

const opened: ServerDeps[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const deps of opened.splice(0)) {
    await deps.runtime.close();
    deps.redis.destroy();
  }
});

const settings = async (env: Record<string, string> = {}) => {
  const { publicKey, privateKey, subject } = await vapidKeys();
  return configOf({
    KEPT_ROOM_DAYS: '30',
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: privateKey,
    VAPID_SUBJECT: subject,
    ...env,
  });
};

/** Instances on one Redis, and a kept room the first of them made. */
const instances = async (names: string[], status = 201) => {
  const config = await settings();
  const post = vi.fn<PushPost>(async () => ({ status }));
  const made: ServerDeps[] = [];
  const work: Promise<unknown>[] = [];
  for (const instance of names) {
    const redis = await connectRedis(REDIS_URL);
    const deps = await createServerDeps(
      config,
      {
        bucketOf: () => memoryBucket(),
        instance,
        timing: { leaseMs: 5000, renewMs: 100, tickMs: 50 },
        parkMs: 10,
        postPush: post,
        defer: (each) => void work.push(each),
      },
      redis
    );
    opened.push(deps);
    made.push(deps);
  }
  const init = { roomId: 'abc', name: 'kept', password: '', creatorUserId: 'user-gm', host: 'rooms.example' };
  await vercelBackend(made[0]).rooms.create({ ...init, roomKey: 'room', kept: { days: 30 } });
  return { deps: made, post, work };
};

const enter = async (deps: ServerDeps, peerId: string) => {
  const ws = new FakeWs();
  deps.runtime.attach(ws as unknown as WebSocket, 'room');
  ws.hello(peerId);
  await vi.waitFor(() => expect(ws.messages().some(({ type }) => type === 'welcome')).toBe(true));
  return ws;
};

const leave = async (deps: ServerDeps, ws: FakeWs) => {
  ws.close(1000, 'bye');
  await vi.waitFor(async () => expect(await deps.runtime.openRoom('room')).toBeNull());
  await vi.waitFor(async () => expect(await deps.redis.exists(roomKeysOf(deps.key, 'room').lease)).toBe(0));
};

/** Has a browser of the seat told of the room, and gives a turn its hours, over so long from now. */
const askAndTurn = async (ws: FakeWs, overIn: number) => {
  const browser = await browserOf();
  const wishes = { kinds: [...PUSH_KINDS], quietFrom: 0, quietTo: 0, zone: 'UTC', words: false };
  ws.emitMessage({ type: 'push', endpoint: 'https://push.example/gm', keys: browser.keys, wishes });
  const turnStart = `piece1@${Date.now() - HOUR + overIn}`;
  const syncData = { currentIdentifier: 'piece1', turnStart, turnHours: 1 };
  const data = { aliasName: 'TurnState', identifier: 'TurnState', majorVersion: 1, minorVersion: 0.5, syncData };
  ws.emitMessage({ type: 'send', events: [{ eventName: SyncEvent.UPDATE, data }] });
  return browser;
};

const dueAt = (deps: ServerDeps) => deps.redis.zScore(tellingKeyOf(deps.key), 'room');

describe('what is due in a room nobody is in', () => {
  it('is told when the room server is next asked for something, once, by whichever instance', async () => {
    const { deps, post, work } = await instances(['a', 'b']);
    const [a, b] = deps;
    const gm = await enter(a, 'gm');
    const browser = await askAndTurn(gm, 200);
    await vi.waitFor(async () => expect(await dueAt(a)).toBeGreaterThan(Date.now() - HOUR));
    // Nobody is told while the GM is in the room; the turn runs out after they have left.
    await leave(a, gm);
    expect(await b.sweeper.tell()).toBe(0);
    await vi.waitFor(async () => expect(await b.sweeper.tell()).toBe(1), { timeout: 2000 });

    expect(post).toHaveBeenCalledTimes(1);
    const notice = JSON.parse(await browser.read(post.mock.calls[0][1].body)) as PushNotice;
    expect(notice).toMatchObject({ kind: 'late', room: 'room', roomName: 'kept' });
    expect(notice.stop).toMatch(/^https:\/\/rooms\.example\/v1\/rooms\/room\/push\/[\w-]{43}\/stop$/);
    expect(await dueAt(a)).toBeNull();
    b.sweeper.soon();
    await Promise.all(work);
    expect(await b.sweeper.tell()).toBe(0);
    expect(await a.redis.exists(roomKeysOf(a.key, 'room').lease)).toBe(0);
  });

  it('forgets an address its push service knows no more before it lets the room go', async () => {
    const { deps } = await instances(['a'], 410);
    const gm = await enter(deps[0], 'gm');
    await askAndTurn(gm, 200);
    await leave(deps[0], gm);
    expect(await deps[0].redis.hLen(roomKeysOf(deps[0].key, 'room').push)).toBe(1);
    await vi.waitFor(async () => expect(await deps[0].sweeper.tell()).toBe(1), { timeout: 2000 });
    expect(await deps[0].redis.hLen(roomKeysOf(deps[0].key, 'room').push)).toBe(0);
    const room = await deps[0].runtime.room('room');
    expect(room.push()?.book.late()).toMatch(/^piece1@/);
    await room.release();
  });

  it('is left to the owner while another instance is it, and is dropped for a room that tells nobody', async () => {
    const { deps, post } = await instances(['a', 'b']);
    const [a, b] = deps;
    const gm = await enter(a, 'gm');
    await a.redis.zAdd(tellingKeyOf(a.key), { score: 1, value: 'room' });
    await b.runtime.tellDue('room');
    expect(post).not.toHaveBeenCalled();
    // Where it is the owner itself, it does not let go of a room people are in.
    await a.runtime.tellDue('room');
    expect((await a.runtime.openRoom('room'))?.isReleased).toBe(false);
    await leave(a, gm);

    await a.redis.zAdd(tellingKeyOf(a.key), { score: 1, value: 'no-such-room' });
    await b.runtime.tellDue('no-such-room');
    expect(await a.redis.zScore(tellingKeyOf(a.key), 'no-such-room')).toBeNull();
  });

  it('is said in the log when it could not be told, and the other rooms are told all the same', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { deps } = await instances(['a']);
    await deps[0].redis.zAdd(tellingKeyOf(deps[0].key), [
      { score: 1, value: 'bad' },
      { score: 2, value: 'room' },
    ]);
    const tellDue = deps[0].runtime.tellDue.bind(deps[0].runtime);
    const told = vi
      .spyOn(deps[0].runtime, 'tellDue')
      .mockImplementation((roomKey) => (roomKey === 'bad' ? Promise.reject(new Error('down')) : tellDue(roomKey)));
    expect(await deps[0].sweeper.tell()).toBe(2);
    expect(told.mock.calls).toEqual([['bad'], ['room']]);
    expect(error).toHaveBeenCalledWith('Could not tell what is due in a room:', expect.any(Error));
  });

  it('is told for a cron without the secret only once in a while', async () => {
    const provider = backendProvider({ bucketOf: () => memoryBucket() });
    const config = await settings();
    expect(await provider.tell(config, false)).toBe(0);
    expect(await provider.tell(config, false)).toBeNull();
    expect(await provider.tell(config, true)).toBe(0);
    (await provider.depsFor(config))?.redis.destroy();
    const none = { REDIS_URL: '', DISCORD_CLIENT_ID: '', DISCORD_CLIENT_SECRET: '', SESSION_SECRET: '' };
    expect(await provider.tell(configOf(none), false)).toBe(0);
  });
});

describe('what is due in a room people are in', () => {
  it('is told by its owner as it looks round', async () => {
    const { deps, post } = await instances(['a']);
    const gm = await enter(deps[0], 'gm');
    await enter(deps[0], 'alice');
    await askAndTurn(gm, 150);
    gm.close(1000, 'bye');
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1), { timeout: 2000 });
  });
});

describe('an address told no more', () => {
  const addresses = (deps: ServerDeps) => deps.redis.hKeys(roomKeysOf(deps.key, 'room').push);

  it('goes at the owner, asked by any instance, and from Redis when nobody is in the room', async () => {
    const { deps } = await instances(['a', 'b']);
    const [a, b] = deps;
    const gm = await enter(a, 'gm');
    const tokenOf = async () => {
      await askAndTurn(gm, HOUR);
      return vi.waitFor(async () => {
        const [token] = await addresses(a);
        expect(token).toBeDefined();
        return token;
      });
    };
    await vercelBackend(b).rooms.stopPush('room', await tokenOf());
    await vi.waitFor(async () => expect(await addresses(a)).toEqual([]));
    await vercelBackend(a).rooms.stopPush('room', await tokenOf());
    expect(await addresses(a)).toEqual([]);

    const token = await tokenOf();
    await leave(a, gm);
    await vercelBackend(b).rooms.stopPush('room', token);
    expect(await addresses(a)).toEqual([]);
  });

  it('goes with the room', async () => {
    const { deps } = await instances(['a']);
    const gm = await enter(deps[0], 'gm');
    await askAndTurn(gm, HOUR);
    await vi.waitFor(async () => expect(await addresses(deps[0])).toHaveLength(1));
    await vi.waitFor(async () => expect(await dueAt(deps[0])).not.toBeNull());
    expect(await deps[0].runtime.deleteRoom('room', 'user-gm')).toBe('deleted');
    expect(await addresses(deps[0])).toEqual([]);
    expect(await dueAt(deps[0])).toBeNull();
  });
});
