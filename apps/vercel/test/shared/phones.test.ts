import { encode } from '@msgpack/msgpack';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AUTHORITY_PEER_ID,
  AuthorityEvent,
  HANDHELD_CODE_SECONDS,
  HANDHELD_PASS_SECONDS,
  MAX_HANDHELD_CODES,
  PEER_CURSOR_ALIAS,
  PROTOCOL_VERSION,
  SyncEvent,
} from '../../contracts/protocol.js';
import type { HandheldWay } from '../../contracts/protocol.js';
import { hashPassword } from '../../src/core/rooms/password.js';
import { BanList } from '../../src/core/moderation/bans.js';
import { FakeHost } from './fake-host.js';
import type { FakeConn } from './fake-host.js';
import { harness } from '../harness.js';
import { connect, contextOf, createRoom, eventually, join, listRooms } from './room-helpers.js';
import { accessTokenFor } from './helpers.js';

// Phones let in by a code a seat shows (HandheldRequest). The rules are checked with the room in memory,
// and that they hold on the room server at the end.

const codeOf = (name: string) => name.padEnd(16, '0');

/** A room with a GM, a player (alice) and a guest (watcher), and what to have phones come in with. */
const room = () => {
  const host = new FakeHost();
  const seats = { gm: host.join('gm', 'gm'), alice: host.join('alice'), watcher: host.join('watcher', 'guest') };
  const show = (conn: FakeConn, name: string, way: HandheldWay = 'screen', on = true) =>
    host.engine.receive(conn, encode({ type: 'handheld', code: codeOf(name), way, on }));
  /** A phone that says hello with a code, under a pass of its own. */
  const phone = (peerId: string, name: string, userId = 'user-alice', extra: Record<string, unknown> = {}) => {
    const conn = host.connect();
    const hello = { type: 'hello', protocolVersion: PROTOCOL_VERSION, peerId, userId };
    const { pass = peerId, ...rest } = extra;
    host.engine.receive(conn, encode({ ...hello, handheld: { code: codeOf(name), pass }, ...rest }));
    return conn;
  };
  for (const conn of Object.values(seats)) conn.received.length = 0;
  return { host, ...seats, show, phone };
};

/** What became of a hello: the role and the way it was let in, or why it was not. */
const outcomeOf = (host: FakeHost, conn: FakeConn) =>
  conn.closed ? conn.closed.reason : [host.seatOf(conn)?.role, host.seatOf(conn)?.handheld?.way];

const roleRequest = (peerId: string, role: string) => ({
  eventName: AuthorityEvent.ROLE_REQUEST,
  data: { peerId, role },
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a second screen', () => {
  it('is a seat of the same person and role beside the other, and told apart to the others', () => {
    const t = room();
    t.show(t.alice, 'a');
    const phone = t.phone('alice-phone', 'a');

    expect(phone.of('welcome')[0]).toMatchObject({ peerId: 'alice-phone', role: 'pl', keptRole: 'pl' });
    expect(t.alice.closed).toBeNull();
    const member = { peerId: 'alice-phone', userId: 'user-alice', role: 'pl', handheld: 'screen' };
    expect(t.gm.of('join').map((message) => message.member)).toEqual([member]);
    expect(t.host.join('late').of('welcome')[0].members).toContainEqual(member);
    expect(t.host.engine.headCount()).toBe(4);
    expect(t.host.engine.seats()).toHaveLength(5);
  });

  it('sees and may write what the person holding it does', () => {
    const t = room();
    const whisper = contextOf(
      'line1',
      1,
      0.5,
      { value: 'psst', attributes: { from: 'user-gm', to: 'user-alice' } },
      'chat'
    );
    t.show(t.alice, 'a');
    const phone = t.phone('alice-phone', 'a');
    t.host.emit(t.gm, [{ eventName: SyncEvent.UPDATE, data: whisper }]);

    expect(phone.of('data').at(-1)?.events).toMatchObject([{ data: { identifier: 'line1' } }]);
    expect(t.watcher.of('data')).toEqual([]);
    expect(t.host.engine.canUpload('user-alice')).toBe('ok');
  });

  it('follows the role of whoever holds it, from the start and as it changes', () => {
    const t = room();
    t.show(t.alice, 'a');
    t.host.emit(t.alice, [roleRequest('alice', 'guest')]);
    const phone = t.phone('alice-phone', 'a');
    expect(phone.of('welcome')[0]).toMatchObject({ role: 'guest', keptRole: 'pl' });

    t.host.emit(t.alice, [roleRequest('alice', 'pl')]);
    expect(outcomeOf(t.host, phone)).toEqual(['pl', 'screen']);
    t.host.emit(t.gm, [roleRequest('alice', 'gm')]);
    expect(outcomeOf(t.host, phone)).toEqual(['gm', 'screen']);
  });

  it('is let in while whoever showed its code is away, and stays as they leave', () => {
    const t = room();
    t.show(t.alice, 'a');
    t.host.engine.closed(t.alice);
    const phone = t.phone('alice-phone', 'a');
    expect(outcomeOf(t.host, phone)).toEqual(['pl', 'screen']);
  });

  it('makes no cursor of its own', () => {
    const t = room();
    t.show(t.alice, 'a');
    const phone = t.phone('alice-phone', 'a');
    const cursor = contextOf('cursor1', 1, 0.5, { peerId: 'alice-phone' }, PEER_CURSOR_ALIAS);
    t.host.emit(phone, [{ eventName: SyncEvent.UPDATE, data: cursor }]);

    expect(phone.of('data').at(-1)?.events).toEqual([
      { eventName: AuthorityEvent.WITHDRAW, data: { identifier: 'cursor1' }, sendFrom: AUTHORITY_PEER_ID },
    ]);
    expect(t.host.objects.entryOf('cursor1')).toBeNull();
  });

  it('is told apart from the seat it is held beside when both claim one peer id, and gives way', () => {
    const t = room();
    t.show(t.alice, 'a');
    expect(t.phone('alice', 'a').closed?.reason).toBe('bad-message');
    expect(t.alice.closed).toBeNull();

    t.host.engine.closed(t.alice);
    const phone = t.phone('alice', 'a');
    expect(phone.closed).toBeNull();
    const back = t.host.join('alice');
    expect(phone.closed?.reason).toBe('bad-message');
    expect(back.closed).toBeNull();
  });

  it('is not let in under another user id, nor once the account of whoever showed it is banned', () => {
    const t = room();
    t.show(t.alice, 'a');
    expect(t.phone('p1', 'a', 'user-gm').closed?.reason).toBe('handheld-unknown');

    t.host.bansOf = () => new BanList([{ kind: 'discord', value: 'alice', reason: '', createdAt: 0, expiresAt: null }]);
    expect(t.phone('p1', 'a').closed?.reason).toBe('banned');
  });
});

describe('a seat of its own', () => {
  it('is a player though not logged in, whose role nobody changes', () => {
    const t = room();
    t.show(t.gm, 'g', 'seat');
    const phone = t.phone('kai', 'g', 'guest-kai');
    expect(phone.of('welcome')[0]).toMatchObject({ role: 'pl' });
    expect(phone.of('welcome')[0]).not.toHaveProperty('keptRole');
    expect(t.gm.of('join')[0].member).toEqual({
      peerId: 'kai',
      userId: 'guest-kai',
      role: 'pl',
      handheld: 'seat',
    });
    expect(t.host.engine.headCount()).toBe(4);
    expect(t.host.engine.canUpload('guest-kai')).toBe('ok');

    t.host.emit(t.gm, [roleRequest('kai', 'gm')]);
    expect(t.gm.of('data').at(-1)?.events[0].data).toMatchObject({ reason: 'not-logged-in' });
  });

  it('reads neither a token nor an invite sent along', () => {
    const t = room();
    t.show(t.gm, 'g', 'seat');
    expect(outcomeOf(t.host, t.phone('kai', 'g', 'guest-kai', { accessToken: 'no token at all' }))).toEqual([
      'pl',
      'seat',
    ]);
  });

  it('keeps its user id to itself, and closes a guest already there under it', () => {
    const t = room();
    const guestAs = (peerId: string, userId: string) => {
      const conn = t.host.connect();
      t.host.engine.receive(conn, encode({ type: 'hello', protocolVersion: PROTOCOL_VERSION, peerId, userId }));
      return conn;
    };
    const before = guestAs('before', 'guest-kai');
    t.show(t.gm, 'g', 'seat');
    t.show(t.gm, 'h', 'seat');
    const phone = t.phone('kai', 'g', 'guest-kai');
    expect(before.closed?.reason).toBe('unauthorized');

    expect(guestAs('thief', 'guest-kai').closed?.reason).toBe('unauthorized');
    expect(t.phone('thief', 'h', 'guest-kai').closed?.reason).toBe('unauthorized');
    expect(phone.closed).toBeNull();
  });

  it('may not come in under the user id of someone logged in', () => {
    const t = room();
    t.show(t.gm, 'g', 'seat');
    expect(t.phone('p1', 'g', 'acct_someone').closed?.reason).toBe('unauthorized');
    expect(t.phone('p1', 'g', 'user-alice').closed?.reason).toBe('unauthorized');
    expect(t.phone('p1', 'g', 'System').closed?.reason).toBe('bad-message');
  });

  it('comes back under another user id, and leaves the one before to anyone', () => {
    const t = room();
    t.show(t.gm, 'g', 'seat');
    const before = t.phone('kai', 'g', 'guest-kai', { pass: 'mine' });
    const phone = t.phone('kai2', 'g', 'guest-kai2', { pass: 'mine' });
    expect(before.closed?.reason).toBe('handheld-gone');
    expect(phone.closed).toBeNull();
    expect(t.host.codes.get(codeOf('g'))?.heldBy).toBe('guest-kai2');
  });
});

describe('the code a phone comes in by', () => {
  it('is shown by a GM or a player for a second screen, and by a GM alone for a seat of its own', () => {
    const t = room();
    t.show(t.alice, 'a', 'seat');
    t.show(t.watcher, 'b');
    t.show(t.watcher, 'c', 'seat');
    expect(t.host.codes.size).toBe(0);
    expect(t.phone('p1', 'a', 'guest-kai').closed?.reason).toBe('handheld-unknown');

    t.show(t.alice, 'd');
    const phone = t.phone('p1', 'd');
    t.show(phone, 'e');
    expect([...t.host.codes.keys()]).toEqual([codeOf('d')]);
  });

  it('is the first phone’s alone, which comes back by its pass', () => {
    const t = room();
    t.show(t.alice, 'a');
    const first = t.phone('p1', 'a');
    expect(t.phone('p2', 'a').closed?.reason).toBe('handheld-used');
    expect(first.closed).toBeNull();

    const again = t.phone('p1', 'a');
    expect(first.closed?.reason).toBe('replaced');
    expect(outcomeOf(t.host, again)).toEqual(['pl', 'screen']);
    expect(JSON.stringify([...t.host.codes.values()])).not.toContain('"p1"');
  });

  it('is not the phone’s until it is seated', () => {
    const t = room();
    t.show(t.alice, 'a');
    expect(t.phone('alice', 'a', 'user-alice', { pass: 'one' }).closed?.reason).toBe('bad-message');
    expect(outcomeOf(t.host, t.phone('p1', 'a', 'user-alice', { pass: 'two' }))).toEqual(['pl', 'screen']);
  });

  it('runs out after a while unread, and a day after it was first read, closing the phone', () => {
    vi.useFakeTimers();
    const t = room();
    t.show(t.alice, 'a');
    vi.advanceTimersByTime(HANDHELD_CODE_SECONDS * 1000);
    expect(t.phone('p1', 'a').closed?.reason).toBe('handheld-unknown');
    expect(t.host.codes.size).toBe(0);

    t.show(t.alice, 'b');
    vi.advanceTimersByTime(HANDHELD_CODE_SECONDS * 1000 - 1);
    const until = Date.now() + HANDHELD_PASS_SECONDS * 1000;
    t.phone('p1', 'b');
    vi.advanceTimersByTime(HANDHELD_PASS_SECONDS * 1000 - 60_000);
    // Coming back does not make it last longer.
    const phone = t.phone('p1', 'b');
    expect(t.host.engine.nextCheckAt()).toBe(until + 1000);
    vi.advanceTimersByTime(60_001);
    t.host.engine.expireSeats();
    expect(phone.closed?.reason).toBe('handheld-gone');
    expect(t.phone('p1', 'b').closed?.reason).toBe('handheld-unknown');
  });

  it('is not made to last longer, nor made another, by being shown again', () => {
    const t = room();
    t.show(t.gm, 'g', 'seat');
    const shown = t.host.codes.get(codeOf('g'));
    t.show(t.gm, 'g', 'screen');
    t.show(t.alice, 'g');
    expect(t.host.codes.get(codeOf('g'))).toBe(shown);
  });

  it('is let go of by whoever showed it, with the phone that came by it', () => {
    const t = room();
    t.show(t.alice, 'a');
    const phone = t.phone('p1', 'a');
    t.show(t.gm, 'a', 'screen', false);
    t.show(t.alice, 'other', 'screen', false);
    expect(phone.closed).toBeNull();

    t.show(t.alice, 'a', 'screen', false);
    expect(phone.closed?.reason).toBe('handheld-gone');
    expect(t.gm.of('leave')).toEqual([{ type: 'leave', peerId: 'p1' }]);
    expect(t.phone('p1', 'a').closed?.reason).toBe('handheld-unknown');
    expect(t.alice.closed).toBeNull();
  });

  it('is kept for so many at once for each person', () => {
    const t = room();
    for (let i = 0; i <= MAX_HANDHELD_CODES; i++) t.show(t.gm, `g${i}x`, 'seat');
    expect(t.host.codes.size).toBe(MAX_HANDHELD_CODES);
    expect(t.host.codes.has(codeOf(`g${MAX_HANDHELD_CODES}x`))).toBe(false);
    t.show(t.alice, 'a');
    expect(t.host.codes.has(codeOf('a'))).toBe(true);
  });

  it('lets nobody new in once whoever showed it for a seat is no GM, and keeps the phone it let in', () => {
    const t = room();
    const other = t.host.join('gm2', 'gm');
    t.show(other, 'g', 'seat');
    t.show(other, 'h', 'seat');
    t.phone('kai', 'g', 'guest-kai');
    t.host.emit(t.gm, [roleRequest('gm2', 'pl')]);

    expect(t.phone('rin', 'h', 'guest-rin').closed?.reason).toBe('handheld-unknown');
    expect(outcomeOf(t.host, t.phone('kai', 'g', 'guest-kai'))).toEqual(['pl', 'seat']);
  });

  it('stands in for the room’s password, and for nothing else', () => {
    const t = room();
    t.host.facts = { roomKey: 'room', password: hashPassword('s3cret') };
    t.show(t.alice, 'a');
    expect(t.phone('p1', 'b').closed?.reason).toBe('handheld-unknown');
    expect(outcomeOf(t.host, t.phone('p1', 'a'))).toEqual(['pl', 'screen']);
    expect(t.phone('p1', 'a', 'user-alice', { idleMs: 24 * 60 * 60 * 1000 }).closed?.reason).toBe('idle');
  });

  it('goes with the person a GM has leave: the codes they showed, and the one they came in by', () => {
    const t = room();
    const expel = (peerId: string) =>
      t.host.emit(t.gm, [{ eventName: AuthorityEvent.EXPEL_REQUEST, data: { peerId, bar: false } }]);
    t.show(t.alice, 'a');
    t.show(t.gm, 'g', 'seat');
    const screen = t.phone('p1', 'a');
    const seat = t.phone('kai', 'g', 'guest-kai');

    expel('alice');
    expect([t.alice.closed?.reason, screen.closed?.reason, seat.closed]).toEqual(['expelled', 'expelled', null]);
    expect(t.phone('p1', 'a').closed?.reason).toBe('handheld-unknown');
    expel('kai');
    expect(seat.closed?.reason).toBe('expelled');
    expect(t.phone('kai', 'g', 'guest-kai').closed?.reason).toBe('handheld-unknown');
    expect(t.host.codes.size).toBe(0);
  });
});

describe('a phone on the room server', () => {
  const pass = 'made-up-by-the-phone';

  it('is let in by the code, comes back once the room was let go of, and is closed with the code', async () => {
    const roomKey = await createRoom({ password: 's3cret' }, 'gm');
    const { client: gm } = await join(roomKey, 'gm', { password: 's3cret' });
    const code = codeOf('real');
    gm.send({ type: 'handheld', code, way: 'screen', on: true });
    await gm.expectQuiet();
    const hello = { userId: 'user-gm', accessToken: null, handheld: { code, pass } };
    const { client: phone, welcome } = await join(roomKey, 'gm-phone', hello);
    expect(welcome).toMatchObject({ role: 'gm', members: [{ peerId: 'gm', role: 'gm' }] });
    const listed = await eventually(listRooms, (rooms) =>
      rooms.some((each) => each.roomKey === roomKey && each.members === 1)
    );
    expect(listed.find((each) => each.roomKey === roomKey)?.members).toBe(1);

    phone.close();
    gm.close();
    await Promise.all([phone.closed, gm.closed]);
    await eventually(
      () => harness.inside(roomKey, ({ engine }) => engine.seats().length),
      (count) => count === 0
    );

    const other = await connect(roomKey);
    other.hello('thief', { ...hello, handheld: { code, pass: 'another' } });
    expect((await other.next('error')).code).toBe('handheld-used');
    const { client: again } = await join(roomKey, 'gm-phone', hello);
    const { client: back } = await join(roomKey, 'gm', { password: 's3cret' });
    back.send({ type: 'handheld', code, way: 'screen', on: false });
    await again.next('join');
    expect((await again.next('error')).code).toBe('handheld-gone');
    expect((await again.closed).reason).toBe('handheld-gone');

    const late = await connect(roomKey);
    late.hello('gm-phone', { ...hello, accessToken: accessTokenFor('user-gm') });
    expect((await late.next('error')).code).toBe('handheld-unknown');
  });
});
