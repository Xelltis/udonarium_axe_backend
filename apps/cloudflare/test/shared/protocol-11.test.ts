import { describe, expect, it, vi } from 'vitest';

import {
  AUTHORITY_PEER_ID,
  AuthorityEvent,
  MAX_BARRED_MEMBERS,
  MAX_BARRED_NAME_LENGTH,
  PROGRESS_CLOCK_ALIAS,
  SyncEvent,
} from '../../contracts/protocol.js';
import type { ObjectContext } from '../../contracts/protocol.js';
import type { StoredEntry } from '../../src/core/rooms/object-index.js';
import { FakeHost, MemoryStore } from './fake-host.js';
import type { FakeConn } from './fake-host.js';

// What protocol 11 brought in, checked with the room in memory: a chat tab whose readers a GM chose, a
// clock kept to the GM, and what is hard to bring about from the room server of a GM having someone
// leave. What one view looks like is in contracts/fixtures/visibility.json, and who may write what in
// writes.json; this is what the room sends to whom when it changes.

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

describe('a tab whose readers are chosen', () => {
  const tab = (major: number, readers: string, more: Record<string, unknown> = {}) =>
    contextOf(
      'tab1',
      major,
      {
        attributes: {
          name: 'secret talk',
          plCanView: false,
          plCanSpeak: false,
          guestCanView: false,
          guestCanSpeak: false,
          readers,
          ...more,
        },
      },
      'chat-tab'
    );
  const line = (identifier: string, from: string, major = 1, more: Record<string, unknown> = {}) =>
    contextOf(
      identifier,
      major,
      { parentIdentifier: 'tab1', value: `said ${major}`, attributes: { from, to: '', tag: '', ...more } },
      'chat'
    );

  it('hands its lines to a reader added and takes them back from one taken off, the tab going to all', () => {
    const t = room();
    t.host.emit(t.gm, [update(tab(1, 'user-alice')), update(line('line1', 'user-gm'))]);
    expect(takeFrom(t.alice)).toEqual([
      [SyncEvent.UPDATE, 'tab1'],
      [SyncEvent.UPDATE, 'line1'],
    ]);
    expect(takeFrom(t.bob)).toEqual([[SyncEvent.UPDATE, 'tab1']]);
    expect(takeFrom(t.watcher)).toEqual([[SyncEvent.UPDATE, 'tab1']]);

    t.host.emit(t.gm, [update(tab(2, 'user-bob user-watcher'))]);

    expect(takeFrom(t.alice)).toEqual([
      [SyncEvent.UPDATE, 'tab1'],
      [AuthorityEvent.WITHDRAW, 'line1'],
    ]);
    for (const conn of [t.bob, t.watcher]) {
      expect(takeFrom(conn)).toEqual([
        [SyncEvent.UPDATE, 'tab1'],
        [AuthorityEvent.AUTHORITATIVE, 'line1'],
      ]);
    }
  });

  it('keeps a whisper to its addressees, and a secret masked, among its readers too', () => {
    const t = room();
    t.host.emit(t.gm, [update(tab(1, 'user-alice user-bob user-watcher'))]);
    t.quiet();

    t.host.emit(t.alice, [
      update(line('whisper', 'user-alice', 1, { to: 'user-bob' })),
      update(line('secret', 'user-alice', 1, { tag: 'secret' })),
    ]);

    expect(takeFrom(t.gm)).toEqual([[SyncEvent.UPDATE, 'secret']]);
    const [whisper, secret] = t.bob.of('data').flatMap((message) => message.events);
    expect(whisper.data).toEqual(line('whisper', 'user-alice', 1, { to: 'user-bob' }));
    expect((secret.data as ObjectContext).syncData.value).toBe('');
    expect(takeFrom(t.watcher)).toEqual([[SyncEvent.UPDATE, 'secret']]);
  });

  it('lets a guest among them speak and take its words back up, and no guest that is not', () => {
    const t = room();
    const other = t.host.join('other', 'guest');
    t.host.emit(t.gm, [update(tab(1, 'user-watcher'))]);
    t.quiet();
    other.received.length = 0;

    t.host.emit(t.watcher, [update(line('mine', 'user-watcher')), update(line('mine', 'user-watcher', 2))]);
    t.host.emit(other, [update(line('theirs', 'user-other'))]);

    expect(takeFrom(t.watcher)).toEqual([]);
    expect(takeFrom(t.gm)).toEqual([
      [SyncEvent.UPDATE, 'mine'],
      [SyncEvent.UPDATE, 'mine'],
    ]);
    expect(takeFrom(other)).toEqual([[AuthorityEvent.WITHDRAW, 'theirs']]);
    expect(t.host.objects.get('theirs')).toBeNull();

    // Taken off the readers, it may no longer touch its own words.
    t.host.emit(t.gm, [update(tab(2, ''))]);
    t.quiet();
    t.host.emit(t.watcher, [update(line('mine', 'user-watcher', 3))]);
    expect(t.host.objects.get('mine')?.majorVersion).toBe(2);
  });

  it('lets a player rename it, the readers staying as they are', () => {
    const t = room();
    t.host.emit(t.gm, [update(tab(1, 'user-alice'))]);
    t.quiet();

    t.host.emit(t.alice, [update(tab(2, 'user-alice', { name: 'plans' }))]);
    t.host.emit(t.bob, [update(tab(3, 'user-alice user-bob', { name: 'mine too' }))]);

    expect(t.host.objects.get('tab1')).toEqual(tab(2, 'user-alice', { name: 'plans' }));
    expect(takeFrom(t.bob)).toEqual([
      [SyncEvent.UPDATE, 'tab1'],
      [AuthorityEvent.AUTHORITATIVE, 'tab1'],
    ]);
  });
});

describe('a clock kept to the GM', () => {
  const clock = (major: number, attributes: Record<string, unknown> = {}) =>
    contextOf(
      'clock1',
      major,
      { attributes: { name: 'guards', segments: 6, filled: 1, ...attributes } },
      PROGRESS_CLOCK_ALIAS
    );

  it('is taken back from the rest once it is kept to the GM, and handed to them once it is opened', () => {
    const t = room();
    t.host.emit(t.gm, [update(clock(1))]);
    for (const conn of [t.alice, t.bob, t.watcher]) expect(takeFrom(conn)).toEqual([[SyncEvent.UPDATE, 'clock1']]);

    t.host.emit(t.gm, [update(clock(2, { masterOnly: true }))]);
    for (const conn of [t.alice, t.watcher]) expect(takeFrom(conn)).toEqual([[AuthorityEvent.WITHDRAW, 'clock1']]);
    t.host.emit(t.gm, [update(clock(3, { masterOnly: true, filled: 2 }))]);
    expect(takeFrom(t.alice)).toEqual([]);

    t.host.emit(t.gm, [update(clock(4, { masterOnly: false, filled: 2 }))]);
    for (const conn of [t.alice, t.watcher]) expect(takeFrom(conn)).toEqual([[SyncEvent.UPDATE, 'clock1']]);
  });

  it('cannot be written, made over or deleted by one who does not see it', () => {
    const t = room();
    t.host.emit(t.gm, [update(clock(1, { masterOnly: true }))]);
    t.quiet();

    t.host.emit(t.alice, [
      update(clock(2, { filled: 6 })),
      { eventName: SyncEvent.DELETE, data: { aliasName: PROGRESS_CLOCK_ALIAS, identifier: 'clock1' } },
    ]);

    expect(takeFrom(t.alice)).toEqual([[AuthorityEvent.WITHDRAW, 'clock1']]);
    expect(t.host.objects.get('clock1')).toEqual(clock(1, { masterOnly: true }));
  });

  it('is handed to a player made GM, and taken back from one who no longer is', () => {
    const t = room();
    t.host.emit(t.gm, [update(clock(1, { masterOnly: true }))]);
    t.quiet();
    const setRole = (role: string) => [{ eventName: AuthorityEvent.ROLE_REQUEST, data: { peerId: 'alice', role } }];

    t.host.emit(t.gm, setRole('gm'));
    expect(takeFrom(t.alice)[0]).toEqual([AuthorityEvent.AUTHORITATIVE, 'clock1']);
    t.host.emit(t.gm, setRole('pl'));
    expect(takeFrom(t.alice)[0]).toEqual([AuthorityEvent.WITHDRAW, 'clock1']);
  });
});

describe('what was stored before protocol 11', () => {
  it('has its hints made again from what is stored', () => {
    const store = new MemoryStore();
    const keep = (context: ObjectContext, view: unknown) =>
      store.rows.set(context.identifier, {
        entry: {
          alias: context.aliasName,
          majorVersion: 1,
          minorVersion: 0.5,
          owner: null,
          parent: '',
          view: view as StoredEntry['view'],
        },
        data: context.syncData,
      });
    // A tab's hint from before protocol 11, without readers.
    const oldTab = { kind: 'tab', pl: false, guest: false };
    keep(contextOf('plain', 1, { attributes: { plCanView: false } }, 'chat-tab'), oldTab);
    keep(contextOf('chosen', 1, { attributes: { readers: 'user-alice' } }, 'chat-tab'), oldTab);
    keep(contextOf('clock1', 1, { attributes: { masterOnly: true } }, PROGRESS_CLOCK_ALIAS), null);

    expect(store.lookup('plain')?.view).toEqual({ ...oldTab, readers: [] });
    expect(store.lookup('chosen')?.view).toEqual({ ...oldTab, readers: ['user-alice'] });
    expect(store.lookup('clock1')?.view).toEqual({ kind: 'clock', masterOnly: true });
  });
});

describe('a GM having someone leave', () => {
  const expel = (peerId: string, bar: boolean) => ({ eventName: AuthorityEvent.EXPEL_REQUEST, data: { peerId, bar } });
  const barredIn = (conn: FakeConn) =>
    conn
      .of('data')
      .flatMap((message) => message.events)
      .filter((event) => event.eventName === AuthorityEvent.BARRED_MEMBERS)
      .map((event) => (event.data as { members: { userId: string; name: string }[] }).members);

  it('sends them nothing more of the frame they were made to leave in', () => {
    const t = room();
    const piece = contextOf('piece', 1, { attributes: {} }, 'character');

    t.host.emit(t.gm, [update(piece), expel('alice', false), { eventName: 'SAID', data: 'gone at last' }]);

    expect(t.alice.received.map((message) => message.type)).toEqual(['error']);
    expect(t.bob.of('data').flatMap((message) => message.events.map((event) => event.eventName))).toEqual([
      SyncEvent.UPDATE,
      'SAID',
    ]);
  });

  it('does not leave the list with a GM who becomes none in the same frame', () => {
    const t = room();
    t.host.emit(t.gm, [{ eventName: AuthorityEvent.ROLE_REQUEST, data: { peerId: 'bob', role: 'gm' } }]);
    t.quiet();

    t.host.emit(t.gm, [
      expel('alice', true),
      { eventName: AuthorityEvent.ROLE_REQUEST, data: { peerId: 'bob', role: 'pl' } },
    ]);

    expect(barredIn(t.bob).map((members) => members.length)).toEqual([1, 0]);
    expect(barredIn(t.gm)).toHaveLength(1);
    expect(t.bob.of('data').at(-1)).toMatchObject({ from: AUTHORITY_PEER_ID });
  });

  it('keeps the name on their cursor, cut to the longest it may be', () => {
    const t = room();
    const cursor = contextOf(
      'cursor',
      1,
      { peerId: 'alice', name: 'K'.repeat(MAX_BARRED_NAME_LENGTH + 1) },
      'PeerCursor'
    );
    t.host.emit(t.alice, [update(cursor)]);

    t.host.emit(t.gm, [expel('alice', true)]);

    expect(t.host.barred.list()).toMatchObject([{ userId: 'user-alice', name: 'K'.repeat(MAX_BARRED_NAME_LENGTH) }]);
  });

  it('lets in again the one kept out the longest once there are too many', () => {
    const t = room();
    for (let i = 0; i < MAX_BARRED_MEMBERS; i++) {
      t.host.barred.add({ userId: `old-${i}`, name: '', barredAt: i }, `mark-${i}`);
    }

    t.host.emit(t.gm, [expel('alice', true)]);

    const kept = t.host.barred.list().map(({ userId }) => userId);
    expect(kept).toHaveLength(MAX_BARRED_MEMBERS);
    expect(kept[0]).toBe('old-1');
    expect(kept.at(-1)).toBe('user-alice');
    expect(barredIn(t.gm).at(-1)).toHaveLength(MAX_BARRED_MEMBERS);
    // The mark of their account goes with them.
    expect([t.host.barred.hasMark('mark-0'), t.host.barred.hasMark('mark-1')]).toEqual([false, true]);
  });

  it('goes by the user id alone once login is taken away, there being nothing to make a mark with', () => {
    const t = room();
    vi.spyOn(t.host, 'sessionSecret').mockReturnValue(null);

    t.host.emit(t.gm, [expel('alice', true)]);

    expect([...t.host.keptOut.values()]).toMatchObject([{ member: { userId: 'user-alice' }, mark: null }]);
  });
});
