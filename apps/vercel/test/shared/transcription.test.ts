import { describe, expect, it } from 'vitest';

import {
  AUTHORITY_PEER_ID,
  AuthorityEvent,
  CHAT_TAB_LIST_IDENTIFIER,
  SyncEvent,
  TRANSCRIPTION_FIELD,
} from '../../contracts/protocol.js';
import type { ObjectContext } from '../../contracts/protocol.js';
import { FakeHost } from './fake-host.js';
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

describe('the transcription mark', () => {
  it('stays on a transcribed line as it was stored, whatever a rewrite says', () => {
    const host = new FakeHost();
    const gm = host.join('gm', 'gm');
    host.emit(
      gm,
      [chatTabList(), tab].map((data) => ({ eventName: SyncEvent.UPDATE, data }))
    );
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
