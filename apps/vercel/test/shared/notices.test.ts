import { encode } from '@msgpack/msgpack';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AuthorityEvent,
  HANDHELD_CODE,
  MAX_PUSHES_PER_HOUR,
  MAX_PUSH_ADDRESSES,
  PEER_CURSOR_ALIAS,
  PROTOCOL_VERSION,
  PUSH_KINDS,
  SyncEvent,
  TURN_STATE_ALIAS,
  VOTE_ALIAS,
} from '../../contracts/protocol.js';
import type { ObjectContext, PushNotice, PushWishes } from '../../contracts/protocol.js';
import { BanList } from '../../src/core/moderation/bans.js';
import type { PushOutcome } from '../../src/core/push/web-push.js';
import type { PushAddress, PushRoom } from '../../src/core/rooms/notices.js';
import { FakeHost } from './fake-host.js';
import type { FakeConn } from './fake-host.js';

// What people of a room kept for play over days are told of while their page is closed, and when. Checked
// with the room in memory; push.test.ts checks it on the room server.

const HOUR = 60 * 60 * 1000;
/** Noon in Tokyo. */
const NOON = Date.parse('2026-12-29T03:00:00Z');

/** The addresses of a room in memory, and what was sent to them. */
class FakePush implements PushRoom {
  readonly key = 'public-key';
  readonly roomKey = 'room';
  readonly roomName = 'Friday table';
  readonly sent: { to: string; notice: PushNotice }[] = [];
  readonly held = new Map<string, PushAddress>();
  outcome: PushOutcome = 'sent';
  lateTurn = '';
  readonly book = {
    list: () => [...this.held.values()],
    put: (address: PushAddress) => void this.held.set(address.token, address),
    remove: (token: string) => void this.held.delete(token),
    late: () => this.lateTurn,
    setLate: (turnStart: string) => void (this.lateTurn = turnStart),
  };

  stopUrl(token: string): string {
    return `https://rooms.example/stop/${token}`;
  }

  async send(address: PushAddress, text: string): Promise<PushOutcome> {
    this.sent.push({ to: address.endpoint, notice: JSON.parse(text) as PushNotice });
    return this.outcome;
  }
}

const endpointOf = (name: string) => `https://push.example/${name}`;

const contextOf = (
  aliasName: string,
  identifier: string,
  syncData: Record<string, unknown>,
  majorVersion = 1
): ObjectContext => ({ aliasName, identifier, majorVersion, minorVersion: 0.5, syncData });

const update = (data: ObjectContext) => ({ eventName: SyncEvent.UPDATE, data });

/** A room with a GM and a player (bob) in it, and another (alice) who can be told of it once she has left. */
const room = () => {
  const host = new FakeHost();
  const push = new FakePush();
  host.pushes = push;
  host.keptFor = { days: 30 };
  const gm = host.join('gm', 'gm');
  const bob = host.join('bob');
  let versions = 1;
  let lines = 0;

  /** Has a browser told of the room. */
  const ask = (conn: FakeConn, name: string, wishes: Partial<PushWishes> | null = {}) =>
    host.engine.receive(
      conn,
      encode({
        type: 'push',
        endpoint: endpointOf(name),
        keys: wishes && { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
        ...(wishes
          ? { wishes: { kinds: [...PUSH_KINDS], quietFrom: 0, quietTo: 0, zone: 'Asia/Tokyo', words: true, ...wishes } }
          : {}),
      })
    );
  /** Someone under a name, whose browser is told of the room, and who has left it. */
  const away = (peerId: string, name: string, wishes: Partial<PushWishes> = {}, role: 'gm' | 'pl' | 'guest' = 'pl') => {
    const conn = host.join(peerId, role);
    host.emit(conn, [update(contextOf(PEER_CURSOR_ALIAS, `cursor-${peerId}`, { peerId, name }))]);
    ask(conn, peerId, wishes);
    host.engine.closed(conn);
    return conn;
  };
  const line = (value: string, attributes: Record<string, unknown> = {}, parentIdentifier = 'MainTab') =>
    contextOf('chat', `line-${++lines}`, {
      parentIdentifier,
      value,
      attributes: { from: 'user-bob', to: '', tag: '', name: 'Bob', timestamp: Date.now(), ...attributes },
    });
  let speaker = bob;
  const say = (value: string, attributes?: Record<string, unknown>, tab?: string) =>
    host.emit(speaker, [update(line(value, attributes, tab))]);
  /** Moves the clock, and has bob back in with a new token, his old one having run out meanwhile. */
  const later = (now: number) => {
    vi.setSystemTime(now);
    speaker = host.join('bob');
  };
  const piece = (identifier: string, owner: string, name: string, attributes: Record<string, unknown> = {}) => [
    update(contextOf('character', identifier, { attributes: { owner, isNpc: false, ...attributes } })),
    ...[
      ['root', identifier, 'character', ''],
      ['common', `root-${identifier}`, 'common', ''],
      ['name', `common-${identifier}`, 'name', name],
    ].map(([id, parentIdentifier, element, value]) =>
      update(contextOf('data', `${id}-${identifier}`, { parentIdentifier, value, attributes: { name: element } }))
    ),
  ];
  const turn = (identifier: string, more: Record<string, unknown> = {}, at = Date.now()) =>
    host.emit(gm, [
      update(
        contextOf(
          TURN_STATE_ALIAS,
          TURN_STATE_ALIAS,
          { currentIdentifier: identifier, turnStart: `${identifier}@${at}`, turnHours: 0, ...more },
          ++versions
        )
      ),
    ]);
  const tab = (identifier: string, attributes: Record<string, unknown>) =>
    update(contextOf('chat-tab', identifier, { parentIdentifier: 'ChatTabList', attributes }));

  host.emit(gm, [
    update(contextOf('chat-tab-list', 'ChatTabList', { attributes: {} })),
    tab('MainTab', { plCanView: true, guestCanView: true }),
  ]);
  /** What has been sent so far, once it is on its way. */
  const told = async () => {
    await host.engine.notices.settled();
    return push.sent.splice(0).map(({ to, notice }) => [to.slice(endpointOf('').length), notice] as const);
  };
  const kinds = async () => (await told()).map(([to, { kind }]) => `${to}:${kind}`);
  return { host, push, gm, bob, ask, away, line, say, later, piece, turn, tab, told, kinds };
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOON, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a line', () => {
  it('is told of to whoever it whispers to, with its words where they are wanted', async () => {
    const t = room();
    t.away('alice', 'Alice');
    t.away('carol', 'Carol', { words: false });
    t.say('the key is\n in the desk', { to: 'user-alice user-carol', name: 'Bob > Alice、Carol' });

    const [token, other] = [...t.push.held.keys()];
    const notice = { kind: 'whisper', room: 'room', roomName: 'Friday table', by: 'Bob' };
    expect(await t.told()).toEqual([
      ['alice', { ...notice, words: 'the key is in the desk', stop: `https://rooms.example/stop/${token}` }],
      ['carol', { ...notice, stop: `https://rooms.example/stop/${other}` }],
    ]);
  });

  it('is told of to whoever it calls by name, or by that of a character of theirs', async () => {
    const t = room();
    t.host.emit(t.gm, [
      ...t.piece('piece1', 'user-alice', 'レミリア'),
      ...t.piece('piece2', 'user-alice', 'ゴブリン', { isNpc: true }),
      ...t.piece('piece3', 'user-bob', 'ロビン'),
      update(contextOf('character', 'piece4', { attributes: { owner: 'user-alice', isNpc: false } })),
    ]);
    t.away('alice', 'アリス');
    t.say('ありす、いる？');
    t.say('れみりあは？');
    expect(await t.kinds()).toEqual(['alice:called', 'alice:called']);
    t.say('ゴブリンとロビンが来た');
    t.say('nobody in particular');
    expect(await t.kinds()).toEqual([]);
  });

  it('is told of only to those who would see it', async () => {
    const t = room();
    t.host.emit(t.gm, [
      t.tab('GmTab', { plCanView: false, guestCanView: false }),
      t.tab('ReadersTab', { plCanView: false, guestCanView: false, readers: 'user-alice' }),
    ]);
    t.away('alice', 'Alice');
    t.away('carol', 'Carol', {}, 'guest');
    t.say('Alice and Carol', {}, 'GmTab');
    t.say('Alice and Carol', { tag: 'secret' });
    t.say('Alice and Carol', { to: 'user-gm' });
    t.say('Alice and Carol', {}, 'NoTab');
    expect(await t.kinds()).toEqual([]);
    t.host.emit(t.gm, [update(t.line('Alice and Carol', { from: 'user-gm' }, 'ReadersTab'))]);
    expect(await t.kinds()).toEqual(['alice:called']);
  });

  it('is told of without a speaker when it names none', async () => {
    const t = room();
    t.away('alice', 'Alice');
    t.say('Alice!', { tag: undefined, name: undefined });
    const [[, notice]] = await t.told();
    expect(notice).toMatchObject({ kind: 'called', words: 'Alice!' });
    expect(notice).not.toHaveProperty('by');
  });

  it('is seen as a guest by someone who watches, or whose role the room does not know', async () => {
    const t = room();
    t.host.emit(t.gm, [t.tab('PlayersTab', { plCanView: true, guestCanView: false })]);
    t.away('alice', 'Alice');
    t.say('Alice!', {}, 'PlayersTab');
    expect(await t.kinds()).toEqual(['alice:called']);
    t.host.watchers.add('user-alice');
    t.say('Alice!', {}, 'PlayersTab');
    t.host.watchers.clear();
    t.host.roleMap.delete('user-alice');
    t.say('Alice!', {}, 'PlayersTab');
    expect(await t.kinds()).toEqual([]);
  });

  it('is told of neither when a tool or the dice said it, nor when it is old, changed or their own', async () => {
    const t = room();
    t.away('alice', 'Alice');
    t.say('Alice rolled', { tag: 'system' });
    t.say('Alice rolled', { from: 'System-BCDice' });
    t.say('Alice, long ago', { timestamp: Date.now() - HOUR });
    t.say('Alice, no time', { timestamp: undefined });
    t.say('Alice, by herself', { from: 'user-alice' });
    const line = t.line('nothing');
    t.host.emit(t.bob, [update(line)]);
    t.host.emit(t.bob, [
      update({ ...line, majorVersion: 2, syncData: { ...line.syncData, value: 'Alice, on second thought' } }),
    ]);
    expect(await t.kinds()).toEqual([]);
  });

  it('is told of to nobody who has a seat in the room, a phone included', async () => {
    const t = room();
    t.away('alice', 'Alice');
    const back = t.host.join('alice-again', 'pl', 'user-alice');
    t.say('Alice!');
    expect(await t.kinds()).toEqual([]);
    const code = 'a'.repeat(16);
    expect(code).toMatch(HANDHELD_CODE);
    t.host.engine.receive(back, encode({ type: 'handheld', code, way: 'screen', on: true }));
    const phone = t.host.connect();
    const hello = { type: 'hello', protocolVersion: PROTOCOL_VERSION, peerId: 'phone', userId: 'user-alice' };
    t.host.engine.receive(phone, encode({ ...hello, handheld: { code, pass: 'mine' } }));
    expect(phone.of('welcome')[0].push).toEqual({ key: 'public-key' });
    t.host.engine.closed(back);
    t.say('Alice!');
    expect(await t.kinds()).toEqual([]);
    t.host.engine.closed(phone);
    t.say('Alice!');
    expect(await t.kinds()).toEqual(['alice:called']);
  });
});

describe('a turn', () => {
  it('is told of to whoever plays the character it came to, once, by the name it shows', async () => {
    const t = room();
    t.host.emit(t.gm, [
      ...t.piece('piece1', 'user-alice', 'Remilia'),
      ...t.piece('hidden', 'user-alice', 'Dracula', { hideName: true }),
      ...t.piece('foe', 'user-alice', 'Goblin', { isNpc: true }),
      ...t.piece('nobodys', '', 'Statue'),
    ]);
    t.away('alice', 'Alice');
    t.turn('piece1');
    expect((await t.told()).map(([to, { kind, by }]) => [to, kind, by])).toEqual([['alice', 'turn', 'Remilia']]);
    t.turn('piece1', { round: 2 }, NOON);
    t.turn('foe');
    t.turn('nobodys');
    t.turn('gone');
    t.turn('MainTab');
    t.turn('piece1', {}, NOON - HOUR);
    t.turn('piece1', { turnStart: 'unreadable' });
    t.turn('piece1', { turnStart: 7 });
    expect(await t.kinds()).toEqual([]);

    t.turn('hidden', {}, NOON + 1);
    const [[, notice]] = await t.told();
    expect(notice).not.toHaveProperty('by');
  });

  it('is told of without a name where the character has none', async () => {
    const t = room();
    t.host.emit(t.gm, [
      update(contextOf('character', 'piece1', { attributes: { owner: 'user-alice', isNpc: false } })),
    ]);
    t.away('alice', 'Alice');
    t.turn('piece1');
    expect((await t.told())[0][1]).not.toHaveProperty('by');
  });
});

describe('a turn past its hours', () => {
  /** A turn of three hours, in a room whose GM (master) and a player are away. */
  const late = (wishes: Partial<PushWishes> = {}) => {
    const t = room();
    t.host.emit(t.gm, t.piece('piece1', 'user-bob', 'Remilia'));
    t.away('alice', 'Alice');
    t.away('master', 'Master', wishes, 'gm');
    t.turn('piece1', { turnHours: 3 });
    return t;
  };

  it('is told of to the GMs who are away, once', async () => {
    const t = late();
    expect(t.host.tellings.at(-1)).toBe(NOON + 3 * HOUR);
    expect(t.host.engine.nextCheckAt()).toBeLessThanOrEqual(NOON + 3 * HOUR);
    vi.setSystemTime(NOON + 3 * HOUR - 1);
    t.host.engine.notices.tellDue();
    expect(await t.kinds()).toEqual([]);

    vi.setSystemTime(NOON + 3 * HOUR);
    t.host.engine.notices.tellDue();
    t.host.engine.notices.tellDue();
    expect((await t.told()).map(([to, { kind, by }]) => [to, kind, by])).toEqual([['master', 'late', 'Remilia']]);
    expect(t.host.tellings.at(-1)).toBeNull();
  });

  it('is not told of afterwards to a GM who was in the room as it ran out', async () => {
    const t = late();
    const back = t.host.join('master', 'gm');
    vi.setSystemTime(NOON + 3 * HOUR);
    t.host.engine.notices.tellDue();
    t.host.engine.closed(back);
    t.host.engine.notices.tellDue();
    expect(await t.kinds()).toEqual([]);
  });

  it('waits for nobody when no GM wants to hear of it, or there is no such turn', () => {
    const t = late({ kinds: ['turn'] });
    expect(t.host.engine.notices.nextAt()).toBeNull();

    const other = late();
    for (const more of [
      { turnHours: 0 },
      { turnHours: 24 * 366 },
      { turnHours: '3' },
      { turnHours: 3, currentIdentifier: 'another' },
      { turnHours: 3, turnStart: '' },
    ]) {
      other.turn('piece1', more);
      expect(other.host.engine.notices.nextAt()).toBeNull();
    }
    other.turn('piece1', { turnHours: 1 });
    expect(other.host.engine.notices.nextAt()).toBe(NOON + HOUR);
    other.host.objects.delete(TURN_STATE_ALIAS, false);
    expect(other.host.engine.notices.nextAt()).toBeNull();
    other.host.objects.put(contextOf('character', TURN_STATE_ALIAS, {}), null);
    expect(other.host.engine.notices.nextAt()).toBeNull();
  });
});

describe('a vote', () => {
  const vote = (more: Record<string, unknown> = {}, majorVersion = 1) =>
    update(
      contextOf(
        VOTE_ALIAS,
        VOTE_ALIAS,
        {
          voteId: 1,
          voteTitle: 'Go in?',
          initTimeStamp: NOON,
          targetPeerId: ['alice', 'bob'],
          isFinish: false,
          ...more,
        },
        majorVersion
      )
    );

  it('is told of to those it asks as it begins, not as it goes on or ends', async () => {
    const t = room();
    t.away('alice', 'Alice');
    t.away('carol', 'Carol');
    t.host.emit(t.gm, [vote()]);
    expect((await t.told()).map(([to, { kind, by }]) => [to, kind, by])).toEqual([['alice', 'asked', 'Go in?']]);
    t.host.emit(t.gm, [vote({ isFinish: true }, 2)]);
    t.host.emit(t.gm, [vote({ voteId: 2, isFinish: true }, 3)]);
    t.host.emit(t.gm, [vote({ voteId: 3, initTimeStamp: NOON - HOUR }, 4)]);
    t.host.emit(t.gm, [vote({ voteId: 4, targetPeerId: 'alice' }, 5)]);
    expect(await t.kinds()).toEqual([]);
    t.host.emit(t.gm, [vote({ voteId: 5 }, 6)]);
    expect(await t.kinds()).toEqual(['alice:asked']);
  });

  it('asks someone whose phone was told of the room by the peer id of their other seat', async () => {
    const t = room();
    const alice = t.host.join('AbCdEfa1Bc2D3e4F5-', 'pl', 'user-alice');
    expect(alice.closed?.reason).toBe('bad-message');
    t.away('phone', 'Alice');
    const [address] = t.push.held.values();
    t.push.held.set(address.token, { ...address, peerId: 'AbCdEfa1Bc2D3e4F5-' });
    t.host.emit(t.gm, [vote({ targetPeerId: ['AbCdEfa1Bc2D3e4F5-'] })]);
    expect(await t.kinds()).toEqual(['phone:asked']);
  });
});

describe('when it is told', () => {
  it('is only of the kinds wanted', async () => {
    const t = room();
    t.away('alice', 'Alice', { kinds: ['whisper'] });
    t.say('Alice!');
    t.say('psst', { to: 'user-alice' });
    expect(await t.kinds()).toEqual(['alice:whisper']);
  });

  it('is so often an hour, and the rest in one notice in the next hour', async () => {
    const t = room();
    t.away('alice', 'Alice');
    for (let i = 1; i <= MAX_PUSHES_PER_HOUR + 3; i++) t.say(`Alice, ${i}`);
    expect(await t.told()).toHaveLength(MAX_PUSHES_PER_HOUR);
    expect(t.host.tellings.at(-1)).toBe(NOON + HOUR);

    vi.setSystemTime(NOON + HOUR - 1);
    t.host.engine.notices.tellDue();
    expect(await t.told()).toEqual([]);
    t.later(NOON + HOUR);
    t.host.engine.notices.tellDue();
    const rest = await t.told();
    expect(rest.map(([, { words, more }]) => [words, more])).toEqual([['Alice, 13', 2]]);
    expect(t.host.tellings.at(-1)).toBeNull();
    t.say('Alice, again');
    expect((await t.told()).map(([, { more }]) => more)).toEqual([undefined]);
  });

  it('is not in the quiet hours, but in one notice once they are over', async () => {
    const t = room();
    t.away('alice', 'Alice', { quietFrom: 11, quietTo: 14 });
    t.say('Alice, 1');
    t.say('psst', { to: 'user-alice' });
    expect(await t.told()).toEqual([]);
    expect(t.host.tellings.at(-1)).toBe(NOON + 2 * HOUR);

    t.later(NOON + 2 * HOUR);
    t.say('Alice, 3');
    expect((await t.told()).map(([, { kind, words, more }]) => [kind, words, more])).toEqual([
      ['called', 'Alice, 3', 2],
    ]);
    t.host.engine.notices.tellDue();
    expect(await t.told()).toEqual([]);
  });

  it('is no more once they have come in and seen it', async () => {
    const t = room();
    t.away('alice', 'Alice', { quietFrom: 11, quietTo: 14 });
    t.say('Alice, 1');
    const back = t.host.join('alice');
    expect(t.host.tellings.at(-1)).toBeNull();
    t.host.engine.closed(back);
    vi.setSystemTime(NOON + 2 * HOUR);
    t.host.engine.notices.tellDue();
    expect(await t.told()).toEqual([]);
  });
});

describe('the addresses someone is told at', () => {
  it('are offered only to those logged in, where notices are sent', () => {
    const t = room();
    expect(t.gm.of('welcome')[0].push).toEqual({ key: 'public-key' });
    const guest = t.host.connect();
    const hello = { type: 'hello', protocolVersion: PROTOCOL_VERSION, peerId: 'guest', userId: 'guest' };
    t.host.engine.receive(guest, encode(hello));
    expect(guest.of('welcome')[0]).not.toHaveProperty('push');
    t.ask(guest, 'guest');
    expect(t.push.held.size).toBe(0);

    const other = new FakeHost();
    const alice = other.join('alice');
    expect(alice.of('welcome')[0]).not.toHaveProperty('push');
    const keys = { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) };
    const wishes = { kinds: ['turn'], quietFrom: 0, quietTo: 0, zone: 'UTC', words: false };
    other.engine.receive(alice, encode({ type: 'push', endpoint: endpointOf('a'), keys, wishes }));
    other.emit(alice, [update(contextOf('chat', 'line1', { value: 'x', attributes: {} }))]);
    other.engine.notices.tellDue();
    expect(alice.closed).toBeNull();
    expect(other.tellings).toEqual([]);
  });

  it('are kept with the latest wishes, one for each browser, and let go of when asked', () => {
    const t = room();
    t.ask(t.bob, 'laptop', { words: true });
    const [first] = t.push.held.values();
    vi.setSystemTime(NOON + 1000);
    t.ask(t.bob, 'laptop', { words: false });
    t.ask(t.bob, 'phone');
    expect([...t.push.held.values()].map(({ endpoint }) => endpoint)).toEqual([
      endpointOf('laptop'),
      endpointOf('phone'),
    ]);
    expect(t.push.held.get(first.token)).toMatchObject({ at: NOON, wishes: { words: false } });

    t.ask(t.gm, 'laptop', null);
    expect(t.push.held.size).toBe(2);
    t.ask(t.bob, 'laptop', null);
    t.ask(t.bob, 'laptop', null);
    expect([...t.push.held.values()].map(({ endpoint }) => endpoint)).toEqual([endpointOf('phone')]);
  });

  it('are one person’s at a time, the last to be logged in on the browser', () => {
    const t = room();
    t.ask(t.bob, 'shared');
    t.ask(t.gm, 'shared');
    expect([...t.push.held.values()].map(({ userId }) => userId)).toEqual(['user-gm']);
  });

  it('are none of the network the room server is on', () => {
    const t = room();
    const keys = { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) };
    const wishes = { kinds: [], quietFrom: 0, quietTo: 0, zone: 'UTC', words: false };
    t.host.engine.receive(t.bob, encode({ type: 'push', endpoint: 'https://10.0.0.1/x', keys, wishes }));
    expect(t.push.held.size).toBe(0);
  });

  it('are so many for one person, the oldest going first', () => {
    const t = room();
    t.ask(t.gm, 'gm');
    for (let i = 0; i <= MAX_PUSH_ADDRESSES; i++) {
      vi.setSystemTime(NOON + i);
      t.ask(t.bob, `browser${i}`);
    }
    const names = [...t.push.held.values()].map(({ endpoint }) => endpoint.slice(endpointOf('').length));
    expect(names).toEqual(['gm', 'browser1', 'browser2', 'browser3', 'browser4', 'browser5']);
  });

  it('keep the name the person went by last, though a phone of theirs has none', () => {
    const t = room();
    t.away('alice', 'Alice');
    const back = t.host.join('alice');
    t.ask(back, 'second');
    expect([...t.push.held.values()].map(({ name }) => name)).toEqual(['Alice', 'Alice']);
    t.host.emit(back, [update(contextOf(PEER_CURSOR_ALIAS, 'cursor2', { peerId: 'alice', name: 'Alicia' }))]);
    t.host.engine.closed(back);
    expect([...t.push.held.values()].map(({ name }) => name)).toEqual(['Alicia', 'Alicia']);
    t.host.engine.closed(t.host.join('alice'));
    expect([...t.push.held.values()].map(({ name }) => name)).toEqual(['Alicia', 'Alicia']);
  });

  it('go when their push service says they are no more, and stay when it fails', async () => {
    const t = room();
    t.away('alice', 'Alice');
    t.push.outcome = 'failed';
    t.say('Alice!');
    await t.told();
    expect(t.push.held.size).toBe(1);
    t.push.outcome = 'gone';
    t.say('Alice!');
    await t.told();
    expect(t.push.held.size).toBe(0);
  });

  it('go with someone banned, who is told nothing more', async () => {
    const t = room();
    t.away('alice', 'Alice');
    t.host.bansOf = () => new BanList([{ kind: 'discord', value: 'alice', reason: '', createdAt: 0, expiresAt: null }]);
    t.say('Alice!');
    expect(await t.told()).toEqual([]);
    expect(t.push.held.size).toBe(0);
  });

  it('go with someone made to leave the room', () => {
    const t = room();
    t.ask(t.gm, 'gm');
    t.ask(t.bob, 'bob');
    t.host.emit(t.gm, [{ eventName: AuthorityEvent.EXPEL_REQUEST, data: { peerId: 'bob', bar: false } }]);
    expect([...t.push.held.values()].map(({ userId }) => userId)).toEqual(['user-gm']);
  });
});
