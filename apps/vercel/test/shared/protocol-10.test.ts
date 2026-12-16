import { describe, expect, it } from 'vitest';

import { AuthorityEvent, SyncEvent } from '../../contracts/protocol.js';
import type { ObjectContext } from '../../contracts/protocol.js';
import type { StoredEntry } from '../../src/core/rooms/object-index.js';
import { FakeHost, MemoryStore } from './fake-host.js';
import type { FakeConn } from './fake-host.js';

// What protocol 10 brought in, checked with the room in memory: the GM can conceal a card on the
// table, a range, a ruler and an effect field by their place, and a light, a whiteboard and a sound of
// the table in the table's stash. What one view looks like is in contracts/fixtures/visibility.json;
// this is what the room sends to whom when it is done.

const contextOf = (
  identifier: string,
  majorVersion: number,
  syncData: Record<string, unknown>,
  aliasName: string
): ObjectContext => ({ aliasName, identifier, majorVersion, minorVersion: 0.5, syncData });

const update = (data: ObjectContext) => ({ eventName: SyncEvent.UPDATE, data });

/** The events a seat has been sent since last asked, as [event name, identifier]. */
const takeFrom = (conn: FakeConn): [string, string][] => {
  const events = conn.of('data').flatMap((message) => message.events);
  conn.received.length = 0;
  return events.map((event) => [event.eventName, (event.data as { identifier: string }).identifier]);
};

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

/** A data element right under an object, as the name of a card's face or of a ruler. */
const named = (holder: string) =>
  contextOf(`name_${holder}`, 1, { parentIdentifier: holder, value: 'secret', attributes: { name: 'name' } }, 'data');

describe('a card the GM conceals', () => {
  const card = (major: number, place: string, owner = '') =>
    contextOf('card1', major, { attributes: { state: 0, owner, location: { name: place, x: 30, y: 40 } } }, 'card');

  it('reaches the rest as a shell, and the face under it is taken back', () => {
    const t = room();
    t.host.emit(t.gm, [update(card(1, 'table')), update(named('card1'))]);
    t.quiet();

    t.host.emit(t.gm, [update(card(2, 'concealed'))]);

    for (const conn of [t.alice, t.watcher]) {
      expect(takeFrom(conn)).toEqual([
        [AuthorityEvent.AUTHORITATIVE, 'card1'],
        [AuthorityEvent.WITHDRAW, 'name_card1'],
      ]);
    }
  });

  it('is shown whole to the one peeking at it', () => {
    const t = room();
    t.host.emit(t.gm, [update(card(1, 'table', 'user-alice')), update(named('card1'))]);
    t.quiet();

    t.host.emit(t.gm, [update(card(2, 'concealed', 'user-alice'))]);

    expect(takeFrom(t.alice)).toEqual([[SyncEvent.UPDATE, 'card1']]);
    expect(takeFrom(t.bob)).toEqual([
      [AuthorityEvent.AUTHORITATIVE, 'card1'],
      [AuthorityEvent.WITHDRAW, 'name_card1'],
    ]);
  });

  it('can be brought back by one holding the shell, keeping all else it had', () => {
    const t = room();
    t.host.emit(t.gm, [update(card(1, 'concealed')), update(named('card1'))]);
    t.quiet();

    t.host.emit(t.bob, [
      update({ ...card(2, 'table'), syncData: { attributes: { state: 1, location: { name: 'table', x: 0, y: 0 } } } }),
    ]);

    expect(t.host.objects.get('card1')).toEqual(card(2, 'table'));
    expect(takeFrom(t.watcher)).toEqual([
      [AuthorityEvent.AUTHORITATIVE, 'card1'],
      [AuthorityEvent.AUTHORITATIVE, 'name_card1'],
    ]);
  });
});

describe('the other kinds protocol 10 lets the GM conceal', () => {
  it('conceals a range, a ruler and an effect field by their place', () => {
    for (const alias of ['range', 'table-ruler', 'effect-field']) {
      const t = room();
      const thing = (major: number, place: string) =>
        contextOf('thing1', major, { attributes: { location: { name: place, x: 5, y: 6 } } }, alias);
      t.host.emit(t.gm, [update(thing(1, 'table')), update(named('thing1'))]);
      t.quiet();

      t.host.emit(t.gm, [update(thing(2, 'concealed'))]);

      expect(takeFrom(t.bob)).toEqual([
        [AuthorityEvent.AUTHORITATIVE, 'thing1'],
        [AuthorityEvent.WITHDRAW, 'name_thing1'],
      ]);
    }
  });

  it('conceals a light, a whiteboard and a sound of the table in the stash, and lets anyone take them out', () => {
    for (const alias of ['light-source', 'white-board', 'table-ambience']) {
      const t = room();
      const thing = (major: number, parent: string) =>
        contextOf('thing1', major, { parentIdentifier: parent, attributes: { location: { name: 'table' } } }, alias);
      t.host.emit(t.gm, [
        update(contextOf('table1', 1, { attributes: { name: 'main' } }, 'game-table')),
        update(contextOf('stash1', 1, { parentIdentifier: 'table1', attributes: {} }, 'board-stash')),
        update(thing(1, 'table1')),
        update(named('thing1')),
      ]);
      t.quiet();

      t.host.emit(t.gm, [update(thing(2, 'stash1'))]);
      expect(takeFrom(t.bob)).toEqual([
        [AuthorityEvent.AUTHORITATIVE, 'thing1'],
        [AuthorityEvent.WITHDRAW, 'name_thing1'],
      ]);
      t.quiet();

      t.host.emit(t.bob, [update({ ...thing(3, 'table1'), syncData: { parentIdentifier: 'table1', attributes: {} } })]);
      expect(t.host.objects.get('thing1')).toEqual(thing(3, 'table1'));
      expect(takeFrom(t.watcher)).toEqual([
        [AuthorityEvent.AUTHORITATIVE, 'thing1'],
        [AuthorityEvent.AUTHORITATIVE, 'name_thing1'],
      ]);
    }
  });

  it('makes the hints written before protocol 10 again from what is stored', () => {
    const store = new MemoryStore();
    const rowOf = (context: ObjectContext, view: StoredEntry['view']) => ({
      entry: {
        alias: context.aliasName,
        majorVersion: 1,
        minorVersion: 0.5,
        owner: null,
        parent: (context.syncData.parentIdentifier as string | undefined) ?? '',
        view,
      },
      data: context.syncData,
    });
    const range = contextOf(
      'range1',
      1,
      { attributes: { owner: 'user-alice', location: { name: 'concealed' } } },
      'range'
    );
    const light = contextOf('light1', 1, { parentIdentifier: 'stash1', attributes: {} }, 'light-source');
    const card = contextOf('card1', 1, { attributes: { state: 0, location: { name: 'concealed' } } }, 'card');
    store.rows.set('range1', rowOf(range, null));
    store.rows.set('light1', rowOf(light, null));
    // A card's hint from before protocol 10, without concealed.
    const oldCard = { kind: 'card', front: true, owner: '', hand: '' };
    store.rows.set('card1', rowOf(card, oldCard as unknown as StoredEntry['view']));

    expect(store.lookup('range1')?.view).toEqual({ kind: 'thing', owner: 'user-alice', concealed: true });
    expect(store.lookup('light1')).toMatchObject({ parent: 'stash1', view: { kind: 'thing', concealed: false } });
    expect(store.lookup('card1')?.view).toEqual({ kind: 'card', front: true, owner: '', hand: '', concealed: true });
  });
});
