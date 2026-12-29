import { describe, expect, it } from 'vitest';

import http from '../../contracts/fixtures/http.json' with { type: 'json' };
import { callApi, logIn } from './auth-helpers.js';
import { harness } from '../harness.js';
import {
  ORIGIN,
  ROOM_KEY,
  accessTokenFor,
  freshIp,
  assetTokenFor,
  freshFile,
  put,
  jsonOf,
  shapeOf,
} from './helpers.js';
import { createRoom, prepareAssetRooms } from './room-helpers.js';

// Checks with real calls that the HTTP answers have the same shape as the examples in
// contracts/fixtures/http.json.

describe('the HTTP contract', () => {
  it('opens a room as the example says', async () => {
    const res = await callApi('/v1/rooms', {
      method: 'POST',
      token: accessTokenFor('user-shape'),
      body: http.createRoomRequest,
    });
    expect(shapeOf(await res.json())).toEqual(shapeOf(http.createRoomResponse));
  });

  it('lists rooms as the example says, with and without the delete mark', async () => {
    const mine = await createRoom({}, 'shape-gm');
    const theirs = await createRoom({}, 'shape-other');

    const res = await callApi('/v1/rooms', { token: accessTokenFor('user-shape-gm') });
    const { rooms } = await jsonOf<{ rooms: { roomKey: string }[] }>(res);

    expect(shapeOf(rooms.find((room) => room.roomKey === mine))).toEqual(shapeOf(http.roomList.rooms[0]));
    expect(shapeOf(rooms.find((room) => room.roomKey === theirs))).toEqual(shapeOf(http.roomList.rooms[1]));
  });

  it('finds a room by its key as the example says', async () => {
    const mine = await createRoom({}, 'shape-finder');

    const res = await callApi(`/v1/rooms/${mine}`, { token: accessTokenFor('user-shape-finder') });

    expect(shapeOf(await res.json())).toEqual(shapeOf(http.room));
  });

  it('opens a room kept for play over days, and refuses one past the limit, as the examples say', async () => {
    const post = (env: Record<string, string>) =>
      harness.fetchWith(
        new Request('https://backend.example/v1/rooms', {
          method: 'POST',
          headers: {
            Origin: ORIGIN,
            'CF-Connecting-IP': freshIp(),
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessTokenFor('user-shape-keeper')}`,
          },
          body: JSON.stringify(http.createKeptRoomRequest),
        }),
        env
      );
    const made = await post({});
    const { roomKey } = await jsonOf<{ roomKey: string }>(made);
    const found = await callApi(`/v1/rooms/${roomKey}`, { token: accessTokenFor('user-shape-keeper') });
    expect(shapeOf(await found.json())).toEqual(shapeOf(http.keptRoom));

    const full = await post({ KEPT_ROOMS_PER_ACCOUNT: '1' });
    expect([full.status, await full.json()]).toEqual([409, http.keptRoomsFull]);
  });

  it('tells its login, the tokens and the account as the examples say', async () => {
    const kept = await callApi('/v1/auth/config');
    const config = await harness.fetchWith(
      new Request('https://backend.example/v1/auth/config', {
        headers: { Origin: ORIGIN, 'CF-Connecting-IP': freshIp() },
      }),
      { KEPT_ROOM_DAYS: undefined }
    );
    const tokens = await logIn({ id: '77', username: 'shape' });
    const account = await callApi('/v1/account', { token: tokens.accessToken });

    expect(shapeOf(await config.json())).toEqual(shapeOf(http.authConfig));
    expect(shapeOf(await kept.json())).toEqual(shapeOf(http.authConfigKept));
    expect(shapeOf(tokens)).toEqual(shapeOf(http.tokenResponse));
    expect(shapeOf(await account.json())).toEqual(shapeOf(http.account));
  });

  it('stores, finds and lists assets as the examples say', async () => {
    await prepareAssetRooms();
    const { file, id } = await freshFile();
    const stored = await put(id, file, { 'X-Asset-Name': 'shape.png' });
    const again = await put(id, file);
    const listed = await callApi(`/v1/rooms/${ROOM_KEY}/assets`, { token: assetTokenFor('guest') });

    expect(shapeOf(await stored.json())).toEqual(shapeOf(http.assetStored));
    expect(shapeOf(await again.json())).toEqual(shapeOf(http.assetExists));
    expect(shapeOf(await listed.json())).toEqual(shapeOf(http.roomAssetList));
  });

  it('answers an error as the example says', async () => {
    const res = await callApi(`/v1/rooms/${'0'.repeat(32)}`, {
      method: 'DELETE',
      token: accessTokenFor('user-shape'),
    });
    expect(res.status).toBe(404);
    expect(shapeOf(await res.json())).toEqual(shapeOf(http.error));
  });
});
