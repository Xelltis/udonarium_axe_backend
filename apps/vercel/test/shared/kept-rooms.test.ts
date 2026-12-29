import { describe, expect, it } from 'vitest';
import { object, pipe, safeParse } from 'valibot';

import type { RoomSummary } from '../../contracts/protocol.js';
import {
  DEFAULT_KEPT_ROOMS_PER_ACCOUNT,
  DEFAULT_KEPT_ROOM_LIMIT,
  keptEntries,
  keptRoomsOf,
  keptRoomsValid,
} from '../../src/core/config/kept.js';
import { harness } from '../harness.js';
import { ORIGIN, accessTokenFor, freshIp, jsonOf } from './helpers.js';
import { ROOMS, createRoom, join } from './room-helpers.js';

// Rooms kept for play over days (KEPT_ROOM_DAYS). How long each room server keeps one is in its own tests.

/** Asks for a room to be kept for play over days, made by that person, with other settings where given. */
const postKept = (userId: string, env: Record<string, string | undefined> = {}) =>
  harness.fetchWith(
    new Request(ROOMS, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': freshIp(),
        Authorization: `Bearer ${accessTokenFor(userId)}`,
      },
      body: JSON.stringify({ name: 'kept', kept: true }),
    }),
    env
  );

const roomsOf = async (userId: string) => {
  const res = await harness.fetch(
    new Request(ROOMS, {
      headers: { Origin: ORIGIN, 'CF-Connecting-IP': freshIp(), Authorization: `Bearer ${accessTokenFor(userId)}` },
    })
  );
  return (await jsonOf<{ rooms: RoomSummary[] }>(res)).rooms.filter((room) => room.deletable);
};

const remove = (roomKey: string, userId: string) =>
  harness.fetch(
    new Request(`${ROOMS}/${roomKey}`, {
      method: 'DELETE',
      headers: { Origin: ORIGIN, 'CF-Connecting-IP': freshIp(), Authorization: `Bearer ${accessTokenFor(userId)}` },
    })
  );

describe('a room kept for play over days', () => {
  it('is told apart in the list and in welcome, and any other room is not', async () => {
    const { roomKey } = await jsonOf<{ roomKey: string }>(await postKept('user-keeper'));
    const other = await createRoom({}, 'keeper');

    const listed = Object.fromEntries((await roomsOf('user-keeper')).map((room) => [room.roomKey, room.kept]));
    expect(listed).toEqual({ [roomKey]: true, [other]: undefined });
    expect((await join(roomKey, 'keeper')).welcome.kept).toEqual({ days: 30 });
    expect((await join(other, 'keeper')).welcome).not.toHaveProperty('kept');
  });

  it('is refused where the room server keeps none, and made as no other room instead', async () => {
    const res = await postKept('user-nowhere', { KEPT_ROOM_DAYS: undefined });
    expect([res.status, await res.json()]).toEqual([409, { error: 'kept-rooms-full' }]);
    expect(await roomsOf('user-nowhere')).toEqual([]);
  });

  it('is made only so often by one account, a deleted one making place for another', async () => {
    const made = [];
    for (let i = 0; i < DEFAULT_KEPT_ROOMS_PER_ACCOUNT; i++) made.push(await postKept('user-many'));
    expect(made.map((res) => res.status)).toEqual(made.map(() => 201));
    expect((await postKept('user-many')).status).toBe(409);
    expect((await postKept('user-other')).status).toBe(201);

    const { roomKey } = await jsonOf<{ roomKey: string }>(made[0]);
    expect((await remove(roomKey, 'user-many')).status).toBe(204);
    expect((await postKept('user-many')).status).toBe(201);
  });

  it('is made only while the room server has a place for it', async () => {
    expect((await postKept('user-late', { KEPT_ROOM_LIMIT: '1' })).status).toBe(409);
  });
});

describe('the settings of the rooms kept for play over days', () => {
  const schema = pipe(object(keptEntries), keptRoomsValid());

  it('keep none until the days are given, and have limits of their own', () => {
    expect(keptRoomsOf({})).toBeNull();
    expect(keptRoomsOf({ KEPT_ROOM_DAYS: '', KEPT_ROOM_LIMIT: '9' })).toBeNull();
    expect(keptRoomsOf({ KEPT_ROOM_DAYS: '30' })).toEqual({
      days: 30,
      limit: DEFAULT_KEPT_ROOM_LIMIT,
      perAccount: DEFAULT_KEPT_ROOMS_PER_ACCOUNT,
    });
    expect(keptRoomsOf({ KEPT_ROOM_DAYS: '7', KEPT_ROOM_LIMIT: '2', KEPT_ROOMS_PER_ACCOUNT: '1' })).toEqual({
      days: 7,
      limit: 2,
      perAccount: 1,
    });
  });

  it('are whole numbers above nothing', () => {
    for (const env of [{}, { KEPT_ROOM_DAYS: '' }, { KEPT_ROOM_DAYS: '30', KEPT_ROOM_LIMIT: '5' }])
      expect(safeParse(schema, env).success).toBe(true);
    for (const env of [
      { KEPT_ROOM_DAYS: '0' },
      { KEPT_ROOM_DAYS: '4000' },
      { KEPT_ROOM_DAYS: 'a month' },
      { KEPT_ROOM_LIMIT: '1.5' },
      { KEPT_ROOMS_PER_ACCOUNT: '-1' },
    ])
      expect(safeParse(schema, env).success).toBe(false);
  });
});
