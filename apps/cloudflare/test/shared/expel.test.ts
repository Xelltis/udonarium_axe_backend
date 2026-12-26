import { describe, expect, it } from 'vitest';

import events from '../../contracts/fixtures/events.json' with { type: 'json' };
import { AUTHORITY_PEER_ID, AuthorityEvent, CLOSE_CODE, SyncEvent } from '../../contracts/protocol.js';
import { signToken } from '../../src/core/auth/tokens.js';
import { SESSION_SECRET, accessTokenFor } from './helpers.js';
import { connect, contextOf, createRoom, join } from './room-helpers.js';
import type { Client } from './room-helpers.js';

// A GM has someone leave the room (EXPEL_REQUEST), keeps them from coming back (bar), and lets them in
// again (ADMIT_REQUEST). What is hard to bring about from the room server is in protocol-11.test.ts.

const expel = (peerId: string, bar: boolean) => [{ eventName: AuthorityEvent.EXPEL_REQUEST, data: { peerId, bar } }];
const admit = (userId: string) => [{ eventName: AuthorityEvent.ADMIT_REQUEST, data: { userId } }];
const setRole = (peerId: string, role: string) => [{ eventName: AuthorityEvent.ROLE_REQUEST, data: { peerId, role } }];

const cursorOf = (peerId: string, name: string) =>
  contextOf(`cursor-${peerId}`, 1, 0.5, { peerId, userId: `user-${peerId}`, name, role: 'pl' }, 'PeerCursor');

/** A room with a GM (gm), a player (pl) and a guest who has not logged in (guest). */
const table = async (password?: string) => {
  const roomKey = await createRoom(password === undefined ? {} : { password }, 'gm');
  const extra = password === undefined ? {} : { password };
  const gm = await join(roomKey, 'gm', extra);
  const pl = await join(roomKey, 'pl', extra);
  const guest = await join(roomKey, 'guest', { ...extra, accessToken: null });
  await gm.client.next('join');
  await gm.client.next('join');
  await pl.client.next('join');
  return { roomKey, gm: gm.client, pl: pl.client, guest: guest.client };
};

/** Checks that the seat was closed with expelled, passing over the others it hears leave before that. */
const expectExpelled = async (client: Client) => {
  let { message } = await client.nextRaw();
  while (typeof message !== 'string' && message.type === 'leave') ({ message } = await client.nextRaw());
  expect(message).toMatchObject({ type: 'error', code: 'expelled' });
  expect(await client.closed).toEqual({ code: CLOSE_CODE, reason: 'expelled' });
};

/** The code a hello is refused with. */
const refusedHello = async (roomKey: string, peerId: string, extra: Record<string, unknown> = {}) => {
  const client = await connect(roomKey);
  client.hello(peerId, extra);
  return (await client.next('error')).code;
};

describe('having someone leave the room', () => {
  it('closes their seat with expelled, tells the others they left, and lets them come back', async () => {
    const { roomKey, gm, pl, guest } = await table();

    gm.emit(expel('pl', false));

    await expectExpelled(pl);
    for (const other of [gm, guest]) expect(await other.next('leave')).toEqual({ type: 'leave', peerId: 'pl' });
    await gm.expectQuiet();
    expect((await join(roomKey, 'pl')).welcome.role).toBe('pl');
  });

  it('closes every seat of theirs', async () => {
    const { roomKey, gm, pl } = await table();
    const other = await join(roomKey, 'pl-2', { userId: 'user-pl', accessToken: accessTokenFor('user-pl') });
    await gm.next('join');
    await pl.next('join');

    gm.emit(expel('pl-2', false));

    // The two go in no set order, and the second hears the first leave.
    await expectExpelled(pl);
    await expectExpelled(other.client);
    const left = [await gm.next('leave'), await gm.next('leave')].map(({ peerId }) => peerId);
    expect(left.sort()).toEqual(['pl', 'pl-2']);
  });

  it.each([
    ['asked by a player', 'pl', 'guest', 'not-game-master'],
    ['asked by a guest', 'guest', 'pl', 'not-game-master'],
    ['for someone not here', 'gm', 'nobody', 'unknown-peer'],
    ['for the GM who asked', 'gm', 'gm', 'game-master'],
  ] as const)('is refused when %s', async (_name, asker, peerId, reason) => {
    const clients = await table();

    clients[asker].emit(expel(peerId, true));

    expect(await clients[asker].events()).toEqual([
      { eventName: AuthorityEvent.EXPEL_REJECTED, data: { peerId, reason }, sendFrom: AUTHORITY_PEER_ID },
    ]);
    for (const client of Object.values(clients)) if (typeof client !== 'string') await client.expectQuiet();
  });

  it('is refused for another GM, even while they watch as a guest', async () => {
    const { gm, pl } = await table();
    gm.emit(setRole('pl', 'gm'));
    await pl.next('asset-token');
    await pl.barredMembers();
    gm.emit(expel('pl', false));
    expect((await gm.events())[0].data).toEqual({ peerId: 'pl', reason: 'game-master' });

    pl.emit(setRole('pl', 'guest'));
    expect((await pl.next('asset-token')).role).toBe('guest');
    gm.emit(expel('pl', true));

    expect((await gm.events())[0].data).toEqual({ peerId: 'pl', reason: 'game-master' });
  });

  it('passes over a request it cannot read, and relays one meant for another peer', async () => {
    const { gm, pl } = await table();

    gm.emit([
      { eventName: AuthorityEvent.EXPEL_REQUEST, data: { peerId: 'pl' } },
      { eventName: AuthorityEvent.ADMIT_REQUEST, data: null },
    ]);
    gm.emit([...expel('pl', true), ...admit('user-pl')], 'pl');

    expect(await pl.events()).toEqual([
      { ...expel('pl', true)[0], sendFrom: 'gm' },
      { ...admit('user-pl')[0], sendFrom: 'gm' },
    ]);
    await gm.expectQuiet();
  });
});

describe('keeping someone out', () => {
  it('refuses their hello before the password is looked at, until a GM lets them in again to their role', async () => {
    const { roomKey, gm, pl, guest } = await table('secret');
    gm.emit(setRole('pl', 'guest'));
    await pl.next('asset-token');
    pl.emit([{ eventName: SyncEvent.UPDATE, data: cursorOf('pl', 'Kai') }]);
    await pl.events();
    await gm.events();
    await guest.events();
    const before = Date.now();

    gm.emit(expel('pl', true));

    await expectExpelled(pl);
    await gm.next('leave');
    const members = await gm.barredMembers();
    expect(members).toEqual([{ userId: 'user-pl', name: 'Kai', barredAt: expect.any(Number) }]);
    expect(Math.abs(members[0].barredAt - before)).toBeLessThan(60_000);
    expect(await refusedHello(roomKey, 'pl', { password: 'wrong' })).toBe('expelled');
    // Nor may anyone come in under their user id from another page, logged in or not.
    expect(await refusedHello(roomKey, 'pl-2', { userId: 'user-pl', password: 'secret', accessToken: null })).toBe(
      'expelled'
    );
    // Nobody else hears of it.
    expect(await guest.next('leave')).toEqual({ type: 'leave', peerId: 'pl' });
    await guest.expectQuiet();

    gm.emit(admit('user-pl'));

    expect(await gm.barredMembers()).toEqual([]);
    expect((await join(roomKey, 'pl', { password: 'secret' })).welcome.role).toBe('guest');
  });

  it('only closes the seat of someone who has not logged in', async () => {
    const { roomKey, gm, guest } = await table();

    gm.emit(expel('guest', true));

    await expectExpelled(guest);
    await gm.next('leave');
    await gm.expectQuiet();
    expect((await join(roomKey, 'guest', { accessToken: null })).welcome.role).toBe('guest');
  });

  it('is undone by a GM alone, and only for someone kept out', async () => {
    const { roomKey, gm, pl } = await table();
    const other = await join(roomKey, 'other');
    await gm.next('join');
    await pl.next('join');
    gm.emit(expel('other', true));
    await expectExpelled(other.client);
    await gm.next('leave');
    await gm.barredMembers();
    await pl.next('leave');

    pl.emit(admit('user-other'));
    gm.emit(admit('user-nobody'));

    await pl.expectQuiet();
    await gm.expectQuiet();
    expect(await refusedHello(roomKey, 'other')).toBe('expelled');
  });

  it('is told to those who come in or become a GM, and emptied for one who no longer is', async () => {
    const { roomKey, gm, pl, guest } = await table();
    gm.emit(expel('guest', false));
    await expectExpelled(guest);
    const other = await join(roomKey, 'other');
    gm.emit(expel('other', true));
    await expectExpelled(other.client);
    for (const told of ['leave', 'join', 'leave'] as const) await gm.next(told);
    const kept = [{ userId: 'user-other', name: '', barredAt: expect.any(Number) }];
    expect(await gm.barredMembers()).toEqual(kept);
    for (const told of ['leave', 'join', 'leave'] as const) await pl.next(told);
    await pl.expectQuiet();

    gm.emit(setRole('pl', 'gm'));
    await pl.next('asset-token');
    expect(await pl.barredMembers()).toEqual(kept);

    pl.emit(setRole('pl', 'guest'));
    await pl.next('asset-token');
    expect(await pl.barredMembers()).toEqual([]);

    // A second page of the GM is told along with the catalog, and that of a player nothing.
    const again = await join(roomKey, 'gm-2', { userId: 'user-gm', accessToken: accessTokenFor('user-gm') });
    expect(again.catalog.map((event) => event.eventName)).toEqual([SyncEvent.CATALOG, AuthorityEvent.BARRED_MEMBERS]);
    expect(again.catalog[1].data).toEqual({ members: kept });
    const visitor = await join(roomKey, 'visitor');
    expect(visitor.catalog.map((event) => event.eventName)).toEqual([SyncEvent.CATALOG]);
  });
});

describe('keeping out someone who makes their account anew', () => {
  /** What a hello of `user-<name>` carries, logged in with the Discord account of that id. */
  const as = (name: string, discordId: string) => ({
    userId: `user-${name}`,
    accessToken: signToken<'access'>(
      { aud: 'access', sub: `discord:${discordId}`, uid: `user-${name}`, name },
      60,
      SESSION_SECRET
    ),
  });
  const DISCORD_ID = '123456789012345678';

  it('knows them by their Discord account under another user id, in this room alone, until they are let in', async () => {
    const { roomKey, gm } = await table();
    const first = await join(roomKey, 'kai', as('kai', DISCORD_ID));
    await gm.next('join');
    gm.emit(expel('kai', true));
    await expectExpelled(first.client);
    await gm.next('leave');
    // Nobody is told how the account is known.
    expect(await gm.barredMembers()).toEqual([{ userId: 'user-kai', name: '', barredAt: expect.any(Number) }]);

    expect(await refusedHello(roomKey, 'new', as('new', DISCORD_ID))).toBe('expelled');
    const other = await join(roomKey, 'other', as('other', '876543210987654321'));
    expect(other.welcome.role).toBe('pl');
    await gm.next('join');
    const elsewhere = await createRoom();
    expect((await join(elsewhere, 'new', as('new', DISCORD_ID))).welcome.role).toBe('pl');

    gm.emit(admit('user-kai'));

    expect(await gm.barredMembers()).toEqual([]);
    expect((await join(roomKey, 'new', as('new', DISCORD_ID))).welcome.role).toBe('pl');
  });
});

describe('what only the server sends', () => {
  it('passes on neither answer when it comes from a client', async () => {
    const { gm, pl } = await table();

    pl.emit([
      { eventName: AuthorityEvent.EXPEL_REJECTED, data: events.expelRejected },
      { eventName: AuthorityEvent.BARRED_MEMBERS, data: events.barredMembers },
    ]);

    await pl.expectQuiet();
    await gm.expectQuiet();
  });
});
