import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AUTHORITY_PEER_ID, AuthorityEvent, SyncEvent } from '../contracts/protocol';
import type { RoomDurableObject } from '../src/rooms/room';
import { LOBBY_NAME } from '../src/rooms/lobby';
import type { LobbyDurableObject } from '../src/rooms/lobby';
import { ACCESS_TOKEN_SECONDS, signToken } from '../src/core/auth/tokens';
import { KEPT_ROOM_MAKING_MS } from '../src/core/http/backend';
import { IDLE_MS, OCCUPIED_CHECK_MS, TOKEN_GRACE_MS } from '../src/core/rooms/limits';
import { CHUNK_BYTES, RoomStore } from '../src/rooms/store';
import { writeLegacyRoom } from './rows/legacy';
import { browserOf } from './shared/push-helpers';
import { connect, contextOf, createRoom, eventually, join, listRooms, refusalOf } from './shared/room-helpers';
import { SESSION_SECRET, accessTokenFor } from './shared/helpers';
import { stubOf } from './cf-helpers';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Reads the room's store after writing the gathered changes. */
const flushed = async <T>(roomKey: string, read: (sql: SqlStorage) => T): Promise<T> =>
  runInDurableObject(stubOf(roomKey), (instance: RoomDurableObject, state) => {
    instance.store().flush();
    return read(state.storage.sql);
  });

const countRows = (sql: SqlStorage, table: string) =>
  sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;

describe('joining a room', () => {
  it('counts an error on a socket as leaving, and the close after it as nothing more', async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const bob = await join(roomKey, 'bob');
    await alice.client.next('join');

    await runInDurableObject(stubOf(roomKey), (instance: RoomDurableObject, state) => {
      const ws = state
        .getWebSockets()
        .find((socket) => (socket.deserializeAttachment() as { peerId: string }).peerId === 'bob');
      instance.webSocketError(ws as WebSocket);
    });
    bob.client.close();

    expect(await alice.client.next('leave')).toEqual({ type: 'leave', peerId: 'bob' });
    await alice.client.expectQuiet();
  });
});

describe('peer cursors', () => {
  const twoInRoom = async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const bob = await join(roomKey, 'bob');
    await alice.client.next('join');
    return { roomKey, alice: alice.client, bob: bob.client };
  };
  const cursorOf = (peerId: string, majorVersion = 1) =>
    contextOf(
      `cursor-${peerId}`,
      majorVersion,
      0.5,
      { peerId, userId: `user-${peerId}`, name: peerId, role: 'pl' },
      'PeerCursor'
    );

  it('clears away the cursor of someone who went without a word', async () => {
    const { roomKey, alice } = await twoInRoom();
    await runInDurableObject(stubOf(roomKey), (instance: RoomDurableObject, state) => {
      instance.store().put(cursorOf('ghost'), 'ghost');
      return state.storage.setAlarm(Date.now() + 60_000);
    });

    expect(await runDurableObjectAlarm(stubOf(roomKey))).toBe(true);
    expect(await alice.events()).toEqual([
      {
        eventName: SyncEvent.DELETE,
        data: { aliasName: 'PeerCursor', identifier: 'cursor-ghost' },
        sendFrom: AUTHORITY_PEER_ID,
      },
    ]);
  });
});

describe('keeping the room', () => {
  it('writes changes together, after a short wait', async () => {
    const roomKey = await createRoom();
    const { client } = await join(roomKey, 'alice');

    for (let i = 1; i <= 5; i++) {
      client.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('piece', i, 0.5) }]);
    }
    await client.expectQuiet();
    // What is written, as a room that woke up would read it.
    const written = () =>
      runInDurableObject(
        stubOf(roomKey),
        (_instance, state) => new RoomStore(state.storage).entryOf('piece')?.majorVersion ?? null
      );
    const before = await written();
    // Written a second later, and later still on a busy machine. The first thing there is the last change.
    const after = await eventually(written, (version) => version !== null);

    expect(before).toBeNull();
    expect(after).toBe(5);
  });

  it('comes back from hibernation keeping out whom a GM kept out, the oldest first', async () => {
    const roomKey = await createRoom({}, 'gm');
    const gm = await join(roomKey, 'gm');
    const tables = () =>
      runInDurableObject(stubOf(roomKey), (_instance, state) =>
        state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'barred'").toArray()
      );
    // A room that has kept nobody out is not given the table by the hellos that ask.
    expect(await tables()).toEqual([]);
    const discordId = '123456789012345678';
    const accountOf = (uid: string) => ({
      userId: uid,
      accessToken: signToken<'access'>(
        { aud: 'access', sub: `discord:${discordId}`, uid, name: uid },
        ACCESS_TOKEN_SECONDS,
        SESSION_SECRET
      ),
    });
    for (const peerId of ['zoe', 'abe']) {
      const { client } = await join(roomKey, peerId, peerId === 'zoe' ? accountOf('user-zoe') : {});
      gm.client.emit([{ eventName: AuthorityEvent.EXPEL_REQUEST, data: { peerId, bar: true } }]);
      await client.closed;
    }
    expect(await tables()).toHaveLength(1);
    const kept = await runInDurableObject(stubOf(roomKey), (_instance, state) =>
      state.storage.sql.exec('SELECT * FROM barred').toArray()
    );
    expect(kept).toHaveLength(2);
    for (const row of kept) expect(row.mark).toMatch(/^[\w-]{43}$/);
    expect(JSON.stringify(kept)).not.toMatch(new RegExp(`discord|${discordId}`));

    await evictDurableObject(stubOf(roomKey));
    const back = await connect(roomKey);
    back.hello('zoe');

    expect((await back.next('error')).code).toBe('expelled');
    // So is their Discord account, under the user id it has once it is made anew.
    const anew = await connect(roomKey);
    anew.hello('anew', accountOf('user-anew'));
    expect((await anew.next('error')).code).toBe('expelled');
    const again = await join(roomKey, 'gm');
    const member = (name: string) => ({ userId: `user-${name}`, name: '', barredAt: expect.any(Number) });
    expect(again.catalog.at(-1)?.data).toEqual({ members: [member('zoe'), member('abe')] });

    again.client.emit([{ eventName: AuthorityEvent.ADMIT_REQUEST, data: { userId: 'user-zoe' } }]);
    expect(await again.client.barredMembers()).toEqual([member('abe')]);
    await evictDurableObject(stubOf(roomKey));
    expect((await join(roomKey, 'anew', accountOf('user-anew'))).welcome.role).toBe('pl');
  });

  it('comes back from hibernation with its members and its state', async () => {
    const roomKey = await createRoom();
    const alice = await join(roomKey, 'alice');
    const big = { scene: 'x'.repeat(CHUNK_BYTES + 10) };
    alice.client.emit([
      { eventName: SyncEvent.UPDATE, data: contextOf('board', 1, 0.5, big, 'white-board') },
      { eventName: SyncEvent.UPDATE, data: contextOf('piece', 1, 0.5) },
      { eventName: SyncEvent.DELETE, data: { identifier: 'gone' } },
    ]);
    await alice.client.expectQuiet();
    const chunks = await flushed(roomKey, (sql) => countRows(sql, 'blobs'));

    await evictDurableObject(stubOf(roomKey));
    const bob = await join(roomKey, 'bob');
    bob.client.emit(
      [
        { eventName: SyncEvent.REQUEST, data: 'board' },
        { eventName: SyncEvent.REQUEST, data: 'piece' },
        { eventName: SyncEvent.REQUEST, data: 'gone' },
      ],
      AUTHORITY_PEER_ID
    );

    expect(chunks).toBe(2);
    expect(bob.welcome.members).toEqual([{ peerId: 'alice', userId: 'user-alice', role: 'pl' }]);
    expect(bob.catalog[0].data).toEqual(
      expect.arrayContaining([
        { identifier: 'board', version: 1.5 },
        { identifier: 'piece', version: 1.5 },
      ])
    );
    const answers = await bob.client.events();
    expect(answers[0].data).toEqual(contextOf('board', 1, 0.5, big, 'white-board'));
    expect(answers[1].data).toEqual(contextOf('piece', 1, 0.5));
    expect(answers[2]).toEqual({
      eventName: SyncEvent.DELETE,
      data: { aliasName: '', identifier: 'gone' },
      sendFrom: AUTHORITY_PEER_ID,
    });
    expect(await alice.client.next('join')).toEqual({
      type: 'join',
      member: { peerId: 'bob', userId: 'user-bob', role: 'pl' },
    });
  });

  it('rewrites a large object in place and deletes its pieces with it', async () => {
    const roomKey = await createRoom();
    const { client } = await join(roomKey, 'alice');
    const big = { scene: 'x'.repeat(2 * CHUNK_BYTES + 10) };

    client.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('board', 1, 0.5, big) }]);
    await client.expectQuiet();
    const first = await flushed(roomKey, (sql) => countRows(sql, 'blobs'));
    client.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('board', 2, 0.5, { scene: '' }) }]);
    await client.expectQuiet();
    const second = await flushed(roomKey, (sql) => countRows(sql, 'blobs'));
    client.emit([
      { eventName: SyncEvent.FORGET_DELETED, data: { identifiers: ['board'] } },
      { eventName: SyncEvent.DELETE, data: { identifier: 'board' } },
    ]);
    await client.expectQuiet();
    const third = await flushed(roomKey, (sql) => [countRows(sql, 'pages'), countRows(sql, 'marks')]);
    client.emit([{ eventName: SyncEvent.FORGET_DELETED, data: { identifiers: ['board'] } }]);
    await client.expectQuiet();
    const fourth = await flushed(roomKey, (sql) => countRows(sql, 'marks'));

    expect([first, second, third, fourth]).toEqual([3, 0, [0, 1], 0]);
  });
});

describe('a room made before pages', () => {
  it('keeps its objects in the rows it was made with, and goes on writing them there', async () => {
    const roomKey = await createRoom();
    await runInDurableObject(stubOf(roomKey), (_instance, state) => {
      const sql = state.storage.sql;
      for (const table of ['pages', 'blobs', 'marks']) sql.exec(`DROP TABLE ${table}`);
      writeLegacyRoom(sql, [{ context: contextOf('piece', 1, 0.5) }], ['gone']);
    });
    await evictDurableObject(stubOf(roomKey));

    const alice = await join(roomKey, 'alice');
    alice.client.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('piece', 2, 0.5) }]);
    await alice.client.expectQuiet();
    const written = await flushed(
      roomKey,
      (sql) => sql.exec<{ major: number }>("SELECT major FROM objects WHERE identifier = 'piece'").one().major
    );

    expect(alice.catalog[0].data).toEqual([{ identifier: 'piece', version: 1.5 }]);
    expect(written).toBe(2);
  });
});

/** When the room became empty, and when the alarm goes off. */
const clockOf = (roomKey: string) =>
  runInDurableObject(stubOf(roomKey), async (_instance, state) => ({
    emptiedAt: state.storage.sql.exec<{ emptied_at: number | null }>('SELECT emptied_at FROM room').one().emptied_at,
    alarm: await state.storage.getAlarm(),
  }));

describe('the places for rooms kept for play over days', () => {
  it('are given up when their room never came to the list', async () => {
    await runInDurableObject(env.LOBBY.getByName('kept-places'), (lobby: LobbyDurableObject) => {
      const limits = { days: 30, limit: 2, perAccount: 1 };
      const summary = { roomId: 'abc', name: 'kept', hasPassword: false, members: 0, kept: true as const };
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      expect(lobby.keep('a', 'discord:1', limits)).toBe(true);
      expect(lobby.keep('b', 'discord:1', limits)).toBe(false);
      expect(lobby.keep('b', 'discord:2', limits)).toBe(true);
      expect(lobby.keep('c', 'discord:3', limits)).toBe(false);
      lobby.register({ ...summary, roomKey: 'b' });

      now.mockReturnValue(1_000_000 + KEPT_ROOM_MAKING_MS + 1);
      expect(lobby.keep('c', 'discord:3', limits)).toBe(true);
      expect(lobby.keep('d', 'discord:4', limits)).toBe(false);
      expect(lobby.find('b')?.kept).toBe(true);
      expect(lobby.all().map((room) => room.kept)).toEqual([true]);
      lobby.remove('b');
      expect(lobby.keep('d', 'discord:4', limits)).toBe(true);
    });
  });
});

describe('closing the room', () => {
  it('deletes the room once the last one has been gone for the retention', async () => {
    const roomKey = await createRoom();
    const { client } = await join(roomKey, 'alice');
    client.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('piece', 1, 0.5) }]);
    await client.expectQuiet();
    const occupied = await clockOf(roomKey);

    client.close();
    const emptied = await eventually(
      () => clockOf(roomKey),
      (clock) => clock.emptiedAt !== null
    );
    const ran = await runDurableObjectAlarm(stubOf(roomKey));

    // While people are in the room, the alarm is for checks. When the token of a logged-in seat runs
    // out sooner, the check comes around then.
    expect(occupied.emptiedAt).toBeNull();
    expect(occupied.alarm).toBeGreaterThan(Date.now() + ACCESS_TOKEN_SECONDS * 1000 - 60_000);
    expect(occupied.alarm).toBeLessThan(Date.now() + OCCUPIED_CHECK_MS);
    expect(emptied.alarm).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
    expect(ran).toBe(true);
    expect((await listRooms()).some((room) => room.roomKey === roomKey)).toBe(false);
    expect(await refusalOf(roomKey)).toBe('room-not-found');
  });

  it('keeps a room made for play over days for its days after the last one leaves, counted afresh each time', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const kept = 'a'.repeat(31) + '1';
    const init = { roomId: 'abc', name: 'kept', password: '', creatorUserId: 'user-gm', host: 'backend.example' };
    await stubOf(kept).create({ ...init, roomKey: kept, kept: { days: 7 } });
    const made = await clockOf(kept);
    // The days are those of the settings now (30), whatever they were when it was made.
    expect(made.alarm).toBeGreaterThan(Date.now() + 30 * DAY - 60_000);

    const { client, welcome } = await join(kept, 'alice');
    expect(welcome.kept).toEqual({ days: 30 });
    expect((await clockOf(kept)).alarm).toBeLessThan(Date.now() + DAY);
    client.close();
    const emptied = await eventually(
      () => clockOf(kept),
      (clock) => clock.emptiedAt !== null
    );
    expect(emptied.alarm).toBeGreaterThan(Date.now() + 30 * DAY - 60_000);
    // Once the room server keeps no more of them, the room stays for the days it was made with.
    const days = await runInDurableObject(stubOf(kept), (instance: RoomDurableObject) => {
      const room = instance as unknown as { env: Env };
      const env = room.env;
      room.env = { ...env, KEPT_ROOM_DAYS: undefined };
      const left = instance.kept();
      room.env = env;
      return left;
    });
    expect(days).toEqual({ days: 7 });
  });

  it('wakes a room nobody is in for a turn past its hours, tells its GM, and goes on keeping it', async () => {
    const HOUR = 60 * 60 * 1000;
    const kept = 'a'.repeat(31) + '2';
    await stubOf(kept).create({
      roomKey: kept,
      roomId: 'abc',
      name: 'kept',
      password: '',
      creatorUserId: 'user-gm',
      host: 'backend.example',
      kept: { days: 30 },
    });
    const { client } = await join(kept, 'gm');
    const browser = await browserOf();
    const wishes = { kinds: ['asked'], quietFrom: 0, quietTo: 0, zone: 'UTC', words: false };
    client.send({ type: 'push', endpoint: 'https://push.example/gm', keys: browser.keys, wishes });
    const turnStart = `piece1@${Date.now() - 2 * HOUR}`;
    const turn = { currentIdentifier: 'piece1', turnStart, turnHours: 3 };
    client.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('TurnState', 1, 0.5, turn, 'TurnState') }]);
    await client.expectQuiet();
    // Moving the turn on moves the alarm, while people are in the room too.
    const sooner = { ...turn, turnHours: 2 + 1 / 60 };
    client.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('TurnState', 2, 0.5, sooner, 'TurnState') }]);
    await client.expectQuiet();
    expect((await clockOf(kept)).alarm).toBeLessThan(Date.now() + 61_000);
    client.emit([{ eventName: SyncEvent.UPDATE, data: contextOf('TurnState', 3, 0.5, turn, 'TurnState') }]);
    await client.expectQuiet();
    client.close();
    const emptied = await eventually(
      () => clockOf(kept),
      (clock) => clock.emptiedAt !== null
    );
    expect(emptied.alarm).toBeLessThanOrEqual(Date.now() + HOUR);
    await evictDurableObject(stubOf(kept));

    const sent: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      sent.push(String(input));
      return new Response(null, { status: 410 });
    });
    // An alarm that comes early tells nothing and deletes nothing.
    await runDurableObjectAlarm(stubOf(kept));
    expect(sent).toEqual([]);
    expect((await clockOf(kept)).alarm).toBeLessThanOrEqual(Date.now() + HOUR);
    const now = Date.now();
    await runInDurableObject(stubOf(kept), async (instance: RoomDurableObject) => {
      vi.spyOn(Date, 'now').mockReturnValue(now + HOUR);
      await instance.alarm();
      vi.mocked(Date.now).mockRestore();
    });
    await eventually(
      async () => sent.length,
      (count) => count > 0
    );
    expect(sent).toEqual(['https://push.example/gm']);
    const after = await clockOf(kept);
    expect(after.alarm).toBeGreaterThan(Date.now() + 29 * 24 * HOUR);
    // The push service knew the address no more, so the room does not either. What it was told is late stays so.
    const left = await eventually(
      () =>
        runInDurableObject(stubOf(kept), (_instance, state) => ({
          addresses: state.storage.sql.exec('SELECT token FROM push').toArray().length,
          late: state.storage.sql.exec<{ turn: string }>('SELECT turn FROM push_late').one().turn,
        })),
      ({ addresses }) => addresses === 0
    );
    expect(left).toEqual({ addresses: 0, late: turnStart });
  });

  it('lets out a seat whose login ran out though nobody sends anything, and keeps the room', async () => {
    const roomKey = await createRoom();
    const { client } = await join(roomKey, 'alice');
    await runInDurableObject(stubOf(roomKey), (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const seat = ws.deserializeAttachment() as Record<string, unknown>;
        ws.serializeAttachment({ ...seat, expiresAt: Date.now() - TOKEN_GRACE_MS - 1 });
      }
    });

    expect(await runDurableObjectAlarm(stubOf(roomKey))).toBe(true);

    expect((await client.next('error')).code).toBe('unauthorized');
    const clock = await clockOf(roomKey);
    expect(clock.emptiedAt).not.toBeNull();
    expect(clock.alarm).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
  });

  it('moves the check along when a seat hands over a fresh token, rather than coming for nothing', async () => {
    const roomKey = await createRoom();
    const { client } = await join(roomKey, 'alice');
    // The token alice came in with runs out in a minute, and the check waits for it.
    await runInDurableObject(stubOf(roomKey), async (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const seat = ws.deserializeAttachment() as Record<string, unknown>;
        ws.serializeAttachment({ ...seat, expiresAt: Date.now() + 60_000 });
      }
      await state.storage.setAlarm(Date.now() + 60_000 + TOKEN_GRACE_MS + 1000);
    });

    client.send({ type: 'auth', accessToken: accessTokenFor('user-alice') });
    await client.expectQuiet();

    expect((await clockOf(roomKey)).alarm).toBeGreaterThan(Date.now() + ACCESS_TOKEN_SECONDS * 1000 - 60_000);
  });

  it('checks around when a seat would be left alone for long enough, and lets it out then', async () => {
    const roomKey = await createRoom();
    const { client } = await join(roomKey, 'alice', { accessToken: null, idleMs: IDLE_MS - 10 * 60_000 });

    // A guest has no token to run out, so the check comes when the seat would be idle.
    const occupied = await clockOf(roomKey);
    expect(occupied.alarm).toBeGreaterThan(Date.now() + 9 * 60_000);
    expect(occupied.alarm).toBeLessThanOrEqual(Date.now() + 10 * 60_000 + 1000);

    await runInDurableObject(stubOf(roomKey), (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const seat = ws.deserializeAttachment() as Record<string, unknown>;
        ws.serializeAttachment({ ...seat, activeAt: Date.now() - IDLE_MS - 1 });
      }
    });
    expect(await runDurableObjectAlarm(stubOf(roomKey))).toBe(true);

    expect((await client.next('error')).code).toBe('idle');
    expect((await clockOf(roomKey)).emptiedAt).not.toBeNull();
  });

  it('deletes a room nobody entered', async () => {
    const roomKey = await createRoom();
    const early = await connect(roomKey);

    expect(await runDurableObjectAlarm(stubOf(roomKey))).toBe(true);
    early.hello('alice');

    expect((await early.next('error')).code).toBe('room-not-found');
  });

  it('keeps a room someone is in, and looks again later', async () => {
    const roomKey = await createRoom();
    await join(roomKey, 'alice', { accessToken: null });
    await runInDurableObject(stubOf(roomKey), (_instance, state) => state.storage.setAlarm(Date.now() + 60_000));

    expect(await runDurableObjectAlarm(stubOf(roomKey))).toBe(true);
    expect((await listRooms()).find((room) => room.roomKey === roomKey)?.members).toBe(1);
    expect((await clockOf(roomKey)).alarm).toBeGreaterThan(Date.now() + OCCUPIED_CHECK_MS - 60_000);
  });

  it('counts afresh a room left without anyone seen going out, and deletes it after the retention', async () => {
    // A room whose connected people are gone after the Worker went down, with no word of their leaving.
    const roomKey = await createRoom();
    await runInDurableObject(stubOf(roomKey), (_instance, state) => {
      state.storage.sql.exec('UPDATE room SET emptied_at = NULL');
    });
    await env.LOBBY.getByName(LOBBY_NAME).setMembers(roomKey, 2);

    expect(await runDurableObjectAlarm(stubOf(roomKey))).toBe(true);
    const counted = await eventually(listRooms, (all) =>
      all.some((room) => room.roomKey === roomKey && room.members === 0)
    );
    const clock = await clockOf(roomKey);
    expect(await runDurableObjectAlarm(stubOf(roomKey))).toBe(true);

    expect(counted.some((room) => room.roomKey === roomKey)).toBe(true);
    expect(clock.emptiedAt).not.toBeNull();
    expect(clock.alarm).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
    expect((await listRooms()).some((room) => room.roomKey === roomKey)).toBe(false);
  });

  it('cleans up a store that never became a room', async () => {
    const stub = env.ROOMS.getByName('f'.repeat(32));
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(Date.now() + 60_000));

    expect(await runDurableObjectAlarm(stub)).toBe(true);
  });
});

describe('the lobby', () => {
  it('writes nothing when the count and the GMs are the same as it has', async () => {
    const roomKey = await createRoom();
    const written = await runInDurableObject(env.LOBBY.getByName(LOBBY_NAME), (instance: LobbyDurableObject, state) => {
      const sql = state.storage.sql;
      const gameMasters = sql
        .exec<{ user_id: string }>('SELECT user_id FROM game_masters WHERE room_key = ?', roomKey)
        .toArray()
        .map((row) => row.user_id);
      const exec = sql.exec.bind(sql);
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
        const cursor = exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      });
      instance.setMembers(roomKey, 0);
      instance.setGameMasters(roomKey, gameMasters);
      return cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0);
    });

    expect(written).toBe(0);
  });

  it('goes on counting after a failed update', async () => {
    const roomKey = await createRoom();
    const failure = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runInDurableObject(stubOf(roomKey), (instance: RoomDurableObject) => {
      const broken = { getByName: () => ({ setMembers: () => Promise.reject(new Error('down')) }) };
      (instance as unknown as { env: Env }).env = { ...env, LOBBY: broken } as unknown as Env;
    });

    await join(roomKey, 'alice');

    await eventually(
      async () => failure.mock.calls.length,
      (calls) => calls > 0
    );
    expect(failure).toHaveBeenCalledWith('Lobby update failed:', expect.any(Error));
  });
});

describe('what a room’s assets take up', () => {
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);

  it('is counted once from the listing, then as assets come and go, each once', async () => {
    const room = stubOf(await createRoom());

    expect(await room.assetBytes()).toBeNull();
    // Before it is counted, nothing is kept: the listing will find it.
    await room.keepAsset(B, 3);
    await room.dropAsset(B);
    expect(await room.assetBytes()).toBeNull();
    expect(await room.countAssetBytes([{ id: A, size: 10 }])).toBe(10);
    expect(await room.countAssetBytes([{ id: B, size: 99 }])).toBe(10);

    // Stored twice at once, or taken out twice at once: counted once each way.
    await room.keepAsset(B, 5);
    await room.keepAsset(B, 5);
    expect(await room.assetBytes()).toBe(15);
    await room.dropAsset(A);
    await room.dropAsset(A);
    expect(await room.assetBytes()).toBe(5);
  });

  it('keeps nothing for a room that is not there', async () => {
    const missing = stubOf('d'.repeat(32));

    expect(await missing.countAssetBytes([{ id: A, size: 7 }])).toBe(7);
    await missing.keepAsset(A, 7);
    await missing.dropAsset(A);
    expect(await missing.assetBytes()).toBeNull();
  });
});
