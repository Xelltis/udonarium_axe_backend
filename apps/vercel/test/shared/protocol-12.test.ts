import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AUTHORITY_PEER_ID,
  AuthorityEvent,
  HANDOUT_ROLE_ALIAS,
  SAFETY_LINE_ALIAS,
  SAFETY_SIGNAL_SECONDS,
  SeatEvent,
  SyncEvent,
} from '../../contracts/protocol.js';
import type { ObjectContext } from '../../contracts/protocol.js';
import { FakeHost } from './fake-host.js';
import type { FakeConn } from './fake-host.js';

// What protocol 12 brought in, checked with the room in memory. Who may write what is in
// contracts/fixtures/writes.json, and which seat hears which event in events.json (relays); this is
// what those tables do not say.

const contextOf = (aliasName: string, identifier: string, syncData: Record<string, unknown>): ObjectContext => ({
  aliasName,
  identifier,
  majorVersion: 1,
  minorVersion: 0.5,
  syncData,
});

const update = (data: ObjectContext) => ({ eventName: SyncEvent.UPDATE, data });

/** A room with a GM, two players (alice and bob) and a guest (watcher), none of them sent anything yet. */
const room = () => {
  const host = new FakeHost();
  const seats = {
    gm: host.join('gm', 'gm'),
    alice: host.join('alice'),
    bob: host.join('bob'),
    watcher: host.join('watcher', 'guest'),
  };
  const quiet = () => {
    for (const conn of Object.values(seats)) conn.received.length = 0;
  };
  quiet();
  return { host, ...seats, quiet };
};

const signalsAt = (conn: FakeConn) =>
  conn.of('data').flatMap(({ events }) => events.filter(({ eventName }) => eventName === SeatEvent.SAFETY_SIGNAL));

describe('the safety signal', () => {
  const signal = { eventName: SeatEvent.SAFETY_SIGNAL, data: { signal: 'stop' } };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('goes in a batch of its own, apart from what the seat that gave it sent along', () => {
    const t = room();
    t.host.emit(t.alice, [signal, { eventName: 'CURSOR_MOVE', data: [1, 2] }]);

    expect(t.bob.received).toEqual([
      { type: 'data', from: 'alice', events: [{ eventName: 'CURSOR_MOVE', data: [1, 2], sendFrom: 'alice' }] },
      { type: 'data', from: AUTHORITY_PEER_ID, events: [{ ...signal, sendFrom: AUTHORITY_PEER_ID }] },
    ]);
    expect(t.alice.received).toEqual([]);
  });

  it('is taken once in a while from one person, whichever seat of theirs it comes from', () => {
    vi.useFakeTimers();
    const t = room();
    const again = t.host.join('alice2', 'pl', 'user-alice');
    t.host.emit(t.alice, [signal]);
    vi.advanceTimersByTime(SAFETY_SIGNAL_SECONDS * 1000 - 1);
    t.host.emit(t.alice, [signal]);
    t.host.emit(again, [signal]);
    expect(signalsAt(t.gm)).toHaveLength(1);

    t.host.emit(t.bob, [signal]);
    expect(signalsAt(t.gm)).toHaveLength(2);
    vi.advanceTimersByTime(1);
    t.host.emit(t.alice, [signal]);
    expect(signalsAt(t.gm)).toHaveLength(3);
  });

  it('is written neither in the store nor in the log, and who gave it is forgotten once they may again', () => {
    vi.useFakeTimers();
    const t = room();
    const logged = t.host.events.length;
    t.host.emit(t.alice, [signal]);
    vi.advanceTimersByTime(SAFETY_SIGNAL_SECONDS * 1000 + 5_000);

    expect(t.host.events).toHaveLength(logged);
    expect(t.host.objects.rows.size).toBe(0);
    expect((t.host.engine as unknown as { signalled: Map<string, number> }).signalled.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is dropped when it holds nothing', () => {
    const t = room();
    t.host.emit(t.alice, [{ eventName: SeatEvent.SAFETY_SIGNAL, data: null }]);
    expect(t.gm.received).toEqual([]);
  });
});

describe('a line the table leaves out', () => {
  const line = contextOf(SAFETY_LINE_ALIAS, 'line1', { words: 'spiders', treatment: 'avoid' });

  it('goes to the others as the server’s own, apart from what the seat that wrote it sent along', () => {
    const t = room();
    const note = contextOf('chat-tab', 'tab1', { attributes: { name: 'main' } });
    t.host.emit(t.alice, [update(line), update(note)]);

    expect(t.bob.received).toEqual([
      { type: 'data', from: 'alice', events: [{ ...update(note), sendFrom: 'alice' }] },
      { type: 'data', from: AUTHORITY_PEER_ID, events: [{ ...update(line), sendFrom: AUTHORITY_PEER_ID }] },
    ]);
    expect(t.alice.received).toEqual([]);
  });

  it('is handed back to a player who deletes it, who may be the one who wrote it', () => {
    const t = room();
    t.host.emit(t.alice, [update(line)]);
    t.quiet();
    t.host.emit(t.alice, [{ eventName: SyncEvent.DELETE, data: { identifier: 'line1' } }]);

    expect(t.alice.of('data')[0].events).toEqual([
      { eventName: AuthorityEvent.AUTHORITATIVE, data: line, sendFrom: AUTHORITY_PEER_ID },
    ]);
    expect(t.bob.received).toEqual([]);
  });
});

describe('the back of a role', () => {
  const role = (seat: string) => contextOf(HANDOUT_ROLE_ALIAS, 'role1', { name: 'Reporter', seat });
  const back = (named: unknown) => ({ eventName: SeatEvent.HANDOUT_BACK, data: named });

  it('is given to a GM only by whoever the role in the room names', () => {
    const t = room();
    t.host.emit(t.gm, [update(role('user-alice')), update(contextOf('data', 'data1', { seat: 'user-alice' }))]);
    t.quiet();
    for (const data of [null, {}, { role: 7 }, { role: 'role2' }, { role: 'data1' }])
      t.host.emit(t.alice, [back(data)], 'gm');
    expect(t.gm.received).toEqual([]);

    t.host.emit(t.alice, [back({ role: 'role1', kept: {} })], 'gm');
    expect(t.gm.of('data')).toHaveLength(1);
  });

  it('reaches nobody when the seat it is for has gone', () => {
    const t = room();
    t.host.emit(t.gm, [back({ role: 'role1', kept: {} })], 'gone');
    for (const conn of [t.alice, t.bob, t.watcher]) expect(conn.received).toEqual([]);
  });
});
