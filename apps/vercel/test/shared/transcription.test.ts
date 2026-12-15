import { encode } from '@msgpack/msgpack';
import { describe, expect, it, vi } from 'vitest';

import {
  AUTHORITY_PEER_ID,
  AuthorityEvent,
  CHAT_TAB_LIST_IDENTIFIER,
  PEER_CURSOR_ALIAS,
  PROTOCOL_VERSION,
  SPEAK_AS_NAME,
  SyncEvent,
  TRANSCRIPTION_FIELD,
} from '../../contracts/protocol.js';
import type { ObjectContext, PeerRole } from '../../contracts/protocol.js';
import { readToken } from '../../src/core/auth/tokens.js';
import { BanList, NO_PAUSE, NO_TIGHTEN, VOICE_ALLOWED } from '../../src/core/moderation/bans.js';
import { MAX_OBJECTS } from '../../src/core/rooms/limits.js';
import { FakeHost, FakeVoice, SECRET } from './fake-host.js';
import type { FakeConn } from './fake-host.js';
import { chatTabList } from './room-helpers.js';

/** A tab right under the tab list that everyone sees. */
const tab: ObjectContext = {
  aliasName: 'chat-tab',
  identifier: 'voice',
  majorVersion: 1,
  minorVersion: 0.5,
  syncData: { parentIdentifier: CHAT_TAB_LIST_IDENTIFIER, attributes: { plCanView: true, guestCanView: true } },
};

/** A line in the tab, as the room server writes it from what alice said. */
const said = (attributes: Record<string, unknown>, value = 'hello', majorVersion = 1): ObjectContext => ({
  aliasName: 'chat',
  identifier: 'said-1',
  majorVersion,
  minorVersion: 0.5,
  syncData: {
    parentIdentifier: 'voice',
    majorIndex: 0,
    minorIndex: 0.5,
    value,
    attributes: { from: 'user-alice', to: '', name: 'Alice', tag: '', timestamp: 1, ...attributes },
  },
});

/** An object of the room, as Axe sends it. */
const objectOf = (
  aliasName: string,
  identifier: string,
  syncData: Record<string, unknown>,
  majorVersion = 1
): ObjectContext => ({ aliasName, identifier, majorVersion, minorVersion: 0.5, syncData });

/** A seat's cursor, with its name, picture and whom it speaks as. */
const cursorOf = (peerId: string, extra: Record<string, unknown> = {}, majorVersion = 1) =>
  objectOf(
    PEER_CURSOR_ALIAS,
    `cursor-${peerId}`,
    { peerId, userId: `user-${peerId}`, name: peerId.toUpperCase(), imageIdentifier: `face-${peerId}`, ...extra },
    majorVersion
  );

/** A data element named name under parent, with a value. */
const dataOf = (identifier: string, parent: string, name: string, value?: unknown) =>
  objectOf('data', identifier, {
    parentIdentifier: parent,
    attributes: { name },
    ...(value === undefined ? {} : { value }),
  });

/**
 * A character with its data elements: a name and a picture, a number, and a chat palette that holds
 * no data. location puts it where it stands (concealed hides it from players).
 */
const characterOf = (id: string, name?: unknown, location = 'table', image: string | null = `${id}-face`) => [
  objectOf('character', id, { attributes: { location: { name: location } } }),
  dataOf(`${id}-root`, id, 'character'),
  dataOf(`${id}-common`, `${id}-root`, 'common'),
  dataOf(`${id}-name`, `${id}-common`, 'name', name),
  dataOf(`${id}-size`, `${id}-common`, 'size', 1),
  ...(image === null
    ? []
    : [dataOf(`${id}-image`, `${id}-root`, 'image'), dataOf(`${id}-picture`, `${id}-image`, 'imageIdentifier', image)]),
  objectOf('chat-palette', `${id}-palette`, { parentIdentifier: id }),
];

const updates = (objects: ObjectContext[]) => objects.map((data) => ({ eventName: SyncEvent.UPDATE, data }));

/** A room on a server with a call, with a GM, a player and a guest, and the tab the lines go in. */
const table = (voice: FakeVoice | null = new FakeVoice()) => {
  const host = new FakeHost();
  host.calls = voice;
  const gm = host.join('gm', 'gm');
  const pl = host.join('pl', 'pl');
  const guest = host.join('guest', 'guest');
  host.emit(gm, updates([chatTabList(), tab]));
  for (const conn of [gm, pl, guest]) conn.received.length = 0;
  return { host, voice, gm, pl, guest };
};

const ask = (host: FakeHost, conn: FakeConn, request: Record<string, unknown>) =>
  host.engine.receive(conn, encode({ type: 'transcription', ...request }));

/** The lines that reached a seat. */
const linesOf = (conn: FakeConn) =>
  conn
    .of('data')
    .flatMap((message) => message.events)
    .map((event) => event.data as ObjectContext)
    .filter((data) => data.aliasName === 'chat');

const attributesOf = (line: ObjectContext) => line.syncData.attributes as Record<string, unknown>;

describe('the transcription mark', () => {
  it('stays on a transcribed line as it was stored, whatever a rewrite says', () => {
    const host = new FakeHost();
    const gm = host.join('gm', 'gm');
    host.emit(gm, updates([chatTabList(), tab]));
    host.objects.put(said({ [TRANSCRIPTION_FIELD]: 'alice' }), null);
    host.objects.flush();
    const alice = host.join('alice');
    alice.received.length = 0;

    host.emit(alice, [{ eventName: SyncEvent.UPDATE, data: said({}, 'hello there', 2) }]);

    const fixed = said({ [TRANSCRIPTION_FIELD]: 'alice' }, 'hello there', 2);
    expect(host.objects.get('said-1')).toEqual(fixed);
    expect(alice.of('data').flatMap((message) => message.events)).toContainEqual({
      eventName: AuthorityEvent.AUTHORITATIVE,
      data: fixed,
      sendFrom: AUTHORITY_PEER_ID,
    });
  });
});

describe('the voice token in welcome', () => {
  it('comes with the room’s transcription where the room server carries a call', () => {
    const host = new FakeHost();
    host.calls = new FakeVoice();

    const [welcome] = host.join('pl').of('welcome');

    expect(welcome?.voice).toEqual({
      token: expect.any(String),
      expiresAt: expect.any(Number),
      transcription: { on: false, tab: '', language: 'ja' },
    });
    expect(readToken(welcome?.voice?.token as string, 'voice', SECRET)).toMatchObject({ peer: 'pl', role: 'pl' });
  });

  it('comes without the transcription where the room server cannot transcribe', () => {
    const host = new FakeHost();
    host.calls = new FakeVoice(false);

    expect(host.join('pl').of('welcome')[0]?.voice).toEqual({
      token: expect.any(String),
      expiresAt: expect.any(Number),
    });
  });

  it('does not come without a call, nor without login to sign it with', () => {
    const plain = new FakeHost();
    const unsigned = new FakeHost();
    unsigned.calls = new FakeVoice();
    unsigned.sessionSecret = () => null;
    const guest = unsigned.connect();

    unsigned.engine.receive(
      guest,
      encode({ type: 'hello', protocolVersion: PROTOCOL_VERSION, peerId: 'guest', userId: 'someone' })
    );

    expect(plain.join('pl').of('welcome')[0]?.voice).toBeUndefined();
    expect(guest.of('welcome')).toHaveLength(1);
    expect(guest.of('welcome')[0]?.voice).toBeUndefined();
  });
});

describe('changing the transcription', () => {
  it('is for a GM, and everyone hears of it', () => {
    const { host, voice, gm, pl, guest } = table();

    ask(host, pl, { on: true, tab: 'voice' });
    ask(host, gm, { on: true, tab: 'voice', language: 'en' });

    expect(pl.of('transcription')[0]).toEqual({
      type: 'transcription',
      on: false,
      tab: '',
      language: 'ja',
      refused: 'not-game-master',
    });
    const told = { type: 'transcription', on: true, tab: 'voice', language: 'en', by: 'gm' };
    expect(gm.of('transcription')).toEqual([told]);
    expect(pl.of('transcription')[1]).toEqual(told);
    expect(guest.of('transcription')).toEqual([told]);
    expect(voice?.state).toEqual({ on: true, tab: 'voice', language: 'en' });
  });

  it('keeps the tab and language when only turning it off', () => {
    const { host, voice, gm } = table();
    ask(host, gm, { on: true, tab: 'voice', language: 'en' });

    ask(host, gm, { on: false });

    expect(voice?.state).toEqual({ on: false, tab: 'voice', language: 'en' });
  });

  it('takes only a tab right under the tab list', () => {
    const { host, voice, gm } = table();

    ask(host, gm, { on: true });
    ask(host, gm, { on: true, tab: 'nowhere' });
    ask(host, gm, { on: false, tab: 'nowhere' });

    expect(gm.of('transcription').map((message) => message.refused)).toEqual(['invalid', 'invalid', undefined]);
    expect(voice?.state).toEqual({ on: false, tab: '', language: 'ja' });
  });

  it('is turned off though the tab named is gone, leaving the tab as it was', () => {
    const { host, voice, gm } = table();
    ask(host, gm, { on: true, tab: 'voice' });

    ask(host, gm, { on: false, tab: 'deleted' });

    expect(gm.of('transcription').at(-1)).toMatchObject({ on: false, tab: 'voice', by: 'gm' });
    expect(voice?.state).toEqual({ on: false, tab: 'voice', language: 'ja' });
  });

  it('cannot turn it on once the day’s minutes are used up', () => {
    const { host, voice, gm } = table();
    (voice as FakeVoice).spent = true;

    ask(host, gm, { on: true, tab: 'voice' });
    ask(host, gm, { on: false, tab: 'voice' });

    expect(gm.of('transcription').map((message) => message.refused)).toEqual(['limit', undefined]);
  });

  it('is turned away where the room server cannot transcribe, or carries no call', () => {
    const unable = table(new FakeVoice(false));
    const none = table(null);

    ask(unable.host, unable.gm, { on: true, tab: 'voice' });
    ask(none.host, none.gm, { on: true, tab: 'voice' });

    for (const gm of [unable.gm, none.gm]) {
      expect(gm.of('transcription')).toEqual([
        { type: 'transcription', on: false, tab: '', language: 'ja', refused: 'unavailable' },
      ]);
    }
  });

  it('is stopped by the room server, which tells everyone why', () => {
    const { host, voice, gm, pl } = table();
    host.engine.stopTranscription('limit');
    ask(host, gm, { on: true, tab: 'voice' });

    host.engine.stopTranscription('failed');

    expect(voice?.state?.on).toBe(false);
    expect(pl.of('transcription')).toHaveLength(2);
    expect(pl.of('transcription')[1]).toEqual({
      type: 'transcription',
      on: false,
      tab: 'voice',
      language: 'ja',
      stopped: 'failed',
    });
  });

  it('cannot be stopped where there is none', () => {
    const unable = table(new FakeVoice(false));
    const none = table(null);

    unable.host.engine.stopTranscription('limit');
    none.host.engine.stopTranscription('limit');

    expect([...unable.gm.of('transcription'), ...none.gm.of('transcription')]).toEqual([]);
  });
});

describe('a transcribed line', () => {
  const on = () => {
    const room = table();
    ask(room.host, room.gm, { on: true, tab: 'voice' });
    return room;
  };

  it('is written in the tab as the seat would have typed it, at the time the speech ended', () => {
    const { host, gm, pl, guest } = on();
    host.emit(pl, updates([cursorOf('pl')]));

    host.engine.transcribed('pl', 'open the door', 1_792_000_012_000);

    const [line] = linesOf(guest);
    expect(line).toEqual({
      aliasName: 'chat',
      identifier: expect.any(String),
      majorVersion: 1,
      minorVersion: expect.any(Number),
      syncData: {
        parentIdentifier: 'voice',
        majorIndex: 0,
        minorIndex: expect.any(Number),
        value: 'open the door',
        attributes: {
          from: 'user-pl',
          to: '',
          name: 'PL',
          imageIdentifier: 'face-pl',
          tag: '',
          timestamp: 1_792_000_012_000,
          senderRole: 'pl',
          [TRANSCRIPTION_FIELD]: 'pl',
        },
      },
    });
    expect(linesOf(gm)).toEqual([line]);
    expect(host.objects.get((line as ObjectContext).identifier)).toEqual(line);
  });

  it('goes under the name and picture of the character the seat speaks as, when it sees it whole', () => {
    const { host, gm, pl } = on();
    host.emit(
      gm,
      updates([
        ...characterOf('kai', 'Kai'),
        ...characterOf('hidden', 'Hidden', 'concealed'),
        ...characterOf('bare', 7, 'table', null),
        ...characterOf('blank'),
        objectOf('character', 'nameless', {}),
        dataOf('nameless-root', 'nameless', 'character'),
      ])
    );
    let version = 1;
    for (const [text, speakAs] of [
      ['as kai', 'kai'],
      ['as hidden', 'hidden'],
      ['as bare', 'bare'],
      ['as blank', 'blank'],
      ['as nameless', 'nameless'],
      ['as nobody', 'nobody'],
      ['as a tab', 'voice'],
      ['as name', SPEAK_AS_NAME],
      ['as nothing', 3],
    ] as const) {
      host.emit(pl, updates([cursorOf('pl', { voiceSpeakAs: speakAs }, version++)]));
      host.engine.transcribed('pl', text, Date.now());
    }

    expect(
      linesOf(gm).map((line) => [line.syncData.value, attributesOf(line).name, attributesOf(line).imageIdentifier])
    ).toEqual([
      ['as kai', 'Kai', 'kai-face'],
      ['as hidden', 'PL', 'face-pl'],
      ['as bare', '7', ''],
      ['as blank', '', 'blank-face'],
      ['as nameless', 'PL', 'face-pl'],
      ['as nobody', 'PL', 'face-pl'],
      ['as a tab', 'PL', 'face-pl'],
      ['as name', 'PL', 'face-pl'],
      ['as nothing', 'PL', 'face-pl'],
    ]);
  });

  it('goes under no name for a seat that has no cursor', () => {
    const { host, gm } = on();

    host.engine.transcribed('pl', 'no cursor', Date.now());

    expect(linesOf(gm).map((line) => [attributesOf(line).name, attributesOf(line).imageIdentifier])).toEqual([
      ['', ''],
    ]);
  });

  it('is not written for a guest, a seat gone, once the transcription is off, or while the room is deleted', () => {
    const { host, gm, pl } = on();

    host.engine.transcribed('guest', 'a guest', Date.now());
    host.engine.transcribed('nobody', 'gone', Date.now());
    ask(host, gm, { on: false });
    host.engine.transcribed('pl', 'too late', Date.now());
    ask(host, gm, { on: true });
    host.deleting = true;
    host.engine.transcribed('pl', 'deleted', Date.now());

    expect(linesOf(pl)).toEqual([]);
  });

  it('is not written when the room holds as many objects as it may', () => {
    const { host, pl } = on();
    vi.spyOn(host.objects, 'size', 'get').mockReturnValue(MAX_OBJECTS);

    host.engine.transcribed('pl', 'one too many', Date.now());

    expect(linesOf(pl)).toEqual([]);
  });

  it('stops the transcription when its tab is gone', () => {
    const { host, voice, gm, pl } = on();
    host.emit(gm, [{ eventName: SyncEvent.DELETE, data: { aliasName: 'chat-tab', identifier: 'voice' } }]);

    host.engine.transcribed('pl', 'into nothing', Date.now());

    expect(voice?.state?.on).toBe(false);
    expect(pl.of('transcription').at(-1)?.stopped).toBe('tab-gone');
    expect(linesOf(pl)).toEqual([]);
  });
});

describe('a seat in the call', () => {
  it('is silenced when it becomes a guest, and hung up when it leaves', () => {
    const { host, voice, gm, pl, guest } = table();

    host.emit(gm, [{ eventName: AuthorityEvent.ROLE_REQUEST, data: { peerId: 'pl', role: 'guest' } }]);
    host.emit(gm, [{ eventName: AuthorityEvent.ROLE_REQUEST, data: { peerId: 'pl', role: 'pl' } }]);
    host.engine.closed(guest);

    expect(voice?.silenced).toEqual(['pl']);
    expect(voice?.hungUp).toEqual(['guest']);
    expect(
      pl.of('asset-token').map((message) => readToken(message.voice?.token as string, 'voice', SECRET)?.role)
    ).toEqual(['guest', 'pl']);
  });

  it('is hung up when the room is deleted', () => {
    const { host, voice } = table();

    host.engine.closeAll();

    expect(voice?.hungUp).toEqual(['gm', 'pl', 'guest']);
  });

  it('is answered with its role for the voice routes while it is seated, by the person it was given to', () => {
    const { host } = table();
    const roles: (PeerRole | null)[] = [
      host.engine.roleOfPeer('gm'),
      host.engine.roleOfPeer('gm', 'user-gm'),
      host.engine.roleOfPeer('gm', 'user-pl'),
      host.engine.roleOfPeer('nobody'),
    ];
    host.deleting = true;
    roles.push(host.engine.roleOfPeer('gm'));
    host.deleting = false;
    host.facts = null;
    roles.push(host.engine.roleOfPeer('gm'));

    expect(roles).toEqual(['gm', 'gm', null, null, null, null]);
  });
});

describe('what the operator allows of the call', () => {
  /** The bans as a room server's store gives them, with what the operator allows of the call. */
  const allowing = (call: boolean, transcription: boolean) =>
    new BanList([], NO_PAUSE, NO_TIGHTEN, [], { call, transcription });

  /** Lets work that waits on promises already settled run to the end. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('hangs up every seat when the call is stopped, turns its transcription off, and tells everyone', () => {
    const { host, voice, gm, pl, guest } = table();
    ask(host, gm, { on: true, tab: 'voice' });
    for (const conn of [gm, pl, guest]) conn.received.length = 0;
    const untranscribed = table(new FakeVoice(false));

    host.engine.allowVoice({ call: false, transcription: true });
    untranscribed.host.engine.allowVoice({ call: false, transcription: true });

    expect(voice?.hungUp).toEqual(['gm', 'pl', 'guest']);
    expect(voice?.state).toEqual({ on: false, tab: 'voice', language: 'ja' });
    for (const conn of [gm, pl, guest]) expect(conn.received).toEqual([{ type: 'voice' }]);
    expect(host.allowance).toEqual({ call: false, transcription: true });
    expect(untranscribed.voice?.hungUp).toEqual(['gm', 'pl', 'guest']);
    expect(untranscribed.pl.received).toEqual([{ type: 'voice' }]);
  });

  it('leaves the room without the call while it is stopped', () => {
    const { host, gm, pl } = table();
    host.engine.allowVoice({ call: false, transcription: true });
    host.bansOf = () => allowing(false, true);
    gm.received.length = 0;

    ask(host, gm, { on: true, tab: 'voice' });
    host.engine.transcribed('pl', 'hello', 1);
    host.engine.stopTranscription('limit');
    host.engine.receive(pl, encode({ type: 'asset-token' }));

    expect(gm.of('transcription')).toEqual([
      { type: 'transcription', on: false, tab: '', language: 'ja', refused: 'unavailable' },
    ]);
    expect(linesOf(gm)).toEqual([]);
    expect(pl.of('asset-token')).toHaveLength(1);
    expect(pl.of('asset-token')[0]?.voice).toBeUndefined();
    expect(host.join('newcomer').of('welcome')[0]?.voice).toBeUndefined();
  });

  it('turns only the transcription off when that alone is stopped, and the call goes on', () => {
    const { host, voice, gm, pl } = table();

    host.engine.allowVoice({ call: true, transcription: false });
    ask(host, gm, { on: true, tab: 'voice' });

    expect(voice?.hungUp).toEqual([]);
    expect(voice?.state?.on).toBe(false);
    expect(pl.received).toEqual([
      { type: 'voice', voice: { token: expect.any(String), expiresAt: expect.any(Number) } },
    ]);
    expect(gm.of('transcription').at(-1)?.refused).toBe('unavailable');
  });

  it('gives the call back to everyone as welcome gives it once it is allowed again', () => {
    const { host, voice, pl, guest } = table();
    host.engine.allowVoice({ call: false, transcription: false });
    for (const conn of [pl, guest]) conn.received.length = 0;

    host.engine.allowVoice(VOICE_ALLOWED);

    expect(pl.received).toEqual([
      {
        type: 'voice',
        voice: {
          token: expect.any(String),
          expiresAt: expect.any(Number),
          transcription: { on: false, tab: '', language: 'ja' },
        },
      },
    ]);
    expect(readToken(pl.of('voice')[0]?.voice?.token as string, 'voice', SECRET)).toMatchObject({ peer: 'pl' });
    expect(readToken(guest.of('voice')[0]?.voice?.token as string, 'voice', SECRET)).toMatchObject({
      peer: 'guest',
      role: 'guest',
    });
    expect(voice?.hungUp).toEqual(['gm', 'pl', 'guest']);
  });

  it('tells nobody when nothing the room has changes', () => {
    const untranscribed = table(new FakeVoice(false));
    const callless = table(null);

    untranscribed.host.engine.allowVoice(VOICE_ALLOWED);
    untranscribed.host.engine.allowVoice({ call: true, transcription: false });
    callless.host.engine.allowVoice({ call: false, transcription: false });

    expect(untranscribed.pl.received).toEqual([]);
    expect(untranscribed.host.allowance).toEqual({ call: true, transcription: false });
    expect(callless.pl.received).toEqual([]);
    expect(callless.host.allowance).toEqual(VOICE_ALLOWED);
  });

  it('is not kept once the room is gone, or while it is deleted', () => {
    const { host, voice } = table();

    host.deleting = true;
    host.engine.allowVoice({ call: false, transcription: false });
    host.deleting = false;
    host.facts = null;
    host.engine.allowVoice({ call: false, transcription: false });

    expect(host.allowance).toEqual(VOICE_ALLOWED);
    expect(voice?.hungUp).toEqual([]);
  });

  it('is heard with a hello, before the one saying it is let in', () => {
    const { host, voice, pl } = table();
    host.bansOf = () => allowing(false, true);

    const newcomer = host.join('newcomer');

    expect(pl.of('voice')).toEqual([{ type: 'voice' }]);
    expect(pl.received[0]).toEqual({ type: 'voice' });
    expect(voice?.hungUp).toEqual(['gm', 'pl', 'guest']);
    expect(newcomer.of('voice')).toEqual([]);
    expect(newcomer.of('welcome')[0]?.voice).toBeUndefined();
  });

  it('is heard again once the room list has the seat, so that news that came while a hello waited stands', async () => {
    const host = new FakeHost();
    host.calls = new FakeVoice();
    const reads: ((bans: BanList) => void)[] = [];
    host.bansOf = () => new Promise<BanList>((resolve) => reads.push(resolve));
    const pl = host.join('pl');

    host.engine.allowVoice({ call: false, transcription: true });
    reads[0]?.(allowing(true, true));
    await settle();
    expect(pl.of('welcome')[0]?.voice).toBeDefined();
    reads[1]?.(allowing(false, true));
    await settle();

    expect(pl.of('voice')).toEqual([{ type: 'voice' }]);
    expect(host.allowance).toEqual({ call: false, transcription: true });
  });
});
