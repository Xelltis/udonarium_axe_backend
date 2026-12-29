import { afterEach, describe, expect, it, vi } from 'vitest';

import http from '../../contracts/fixtures/http.json' with { type: 'json' };
import { PUSH_KINDS } from '../../contracts/protocol.js';
import type { PushNotice } from '../../contracts/protocol.js';
import { harness } from '../harness.js';
import { ORIGIN, accessTokenFor, freshIp, jsonOf, shapeOf } from './helpers.js';
import { browserOf } from './push-helpers.js';
import { ROOMS, chatTabList, contextOf, eventually, join, listedTabOf } from './room-helpers.js';

// Telling people of a room kept for play over days while their page is closed, on the room server: what the
// push service is sent, and how the browser has it stopped. The rules are in notices.test.ts.

afterEach(() => {
  vi.restoreAllMocks();
});

/** The requests a push service that takes everything was sent. */
const pushService = () => {
  const sent: { url: string; body: Uint8Array; headers: Headers }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://push.example/')) throw new Error(`unexpected request to ${url}`);
    sent.push({ url, body: init?.body as Uint8Array, headers: new Headers(init?.headers) });
    return new Response('ok', { status: 201 });
  });
  return sent;
};

const keptRoom = async (creator: string) => {
  const res = await harness.fetch(
    new Request(ROOMS, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': freshIp(),
        Authorization: `Bearer ${accessTokenFor(`user-${creator}`)}`,
      },
      body: JSON.stringify({ name: 'kept', kept: true }),
    })
  );
  return (await jsonOf<{ roomKey: string }>(res)).roomKey;
};

const addressesIn = (roomKey: string) =>
  harness.inside(
    roomKey,
    ({ host }) =>
      host
        .push()
        ?.book.list()
        .map(({ endpoint }) => endpoint) ?? []
  );

const stop = (url: string, headers: Record<string, string> = { Origin: ORIGIN }) =>
  harness.fetch(new Request(url, { method: 'POST', headers: { 'CF-Connecting-IP': freshIp(), ...headers } }));

describe('someone told of a room while their page is closed', () => {
  it('is sent what only their browser reads, until it is stopped by the notice itself', async () => {
    const roomKey = await keptRoom('push-gm');
    const { client: gm, welcome } = await join(roomKey, 'push-gm');
    expect(welcome.push?.key).toMatch(/^B[\w-]{86}$/);
    gm.emit([
      { eventName: 'UPDATE_GAME_OBJECT', data: chatTabList() },
      { eventName: 'UPDATE_GAME_OBJECT', data: listedTabOf('MainTab', { plCanView: true }) },
    ]);
    const { client: alice } = await join(roomKey, 'alice');
    const browser = await browserOf();
    const endpoint = `https://push.example/${roomKey}`;
    const wishes = { kinds: [...PUSH_KINDS], quietFrom: 0, quietTo: 0, zone: 'Asia/Tokyo', words: true };
    alice.send({ type: 'push', endpoint, keys: browser.keys, wishes });
    await alice.expectQuiet();
    alice.close();
    await gm.next('join');
    await gm.next('leave');

    const sent = pushService();
    const whisper = (identifier: string) => ({
      eventName: 'UPDATE_GAME_OBJECT',
      data: contextOf(
        identifier,
        1,
        0.5,
        {
          parentIdentifier: 'MainTab',
          value: 'the key is in the desk',
          attributes: { from: 'user-push-gm', to: 'user-alice', name: 'GM', tag: '', timestamp: Date.now() },
        },
        'chat'
      ),
    });
    gm.emit([whisper('line1')]);
    await eventually(
      async () => sent.length,
      (count) => count > 0
    );
    expect(sent.map(({ url }) => url)).toEqual([endpoint]);
    expect(sent[0].headers.get('Authorization')).toContain(`k=${welcome.push?.key}`);
    const notice = JSON.parse(await browser.read(new Uint8Array(sent[0].body))) as PushNotice;
    const { more, ...example } = http.pushNoticeWithWords;
    expect(more).toBeGreaterThan(0);
    expect(shapeOf(notice)).toEqual(shapeOf(example));
    expect(notice).toMatchObject({ kind: 'whisper', room: roomKey, by: 'GM', words: 'the key is in the desk' });

    expect((await stop(notice.stop, { Origin: 'https://elsewhere.example' })).status).toBe(403);
    expect(await addressesIn(roomKey)).toEqual([endpoint]);
    const stopped = await stop(notice.stop);
    expect([stopped.status, stopped.headers.get('Access-Control-Allow-Origin')]).toEqual([204, ORIGIN]);
    expect(await addressesIn(roomKey)).toEqual([]);
    gm.emit([whisper('line2')]);
    await gm.expectQuiet();
    expect(sent).toHaveLength(1);
    // It answers the same when there is nothing to stop, or no such room.
    expect((await stop(notice.stop)).status).toBe(204);
    expect((await stop(notice.stop.replace(roomKey, '0'.repeat(32)))).status).toBe(204);
    gm.close();
    await gm.closed;
  });

  it('is asked for by nothing but the token in the URL, and only so often', async () => {
    const url = (room: string, token: string) => `${ROOMS}/${room}/push/${token}/stop`;
    expect((await stop(url('short', 'A'.repeat(43)))).status).toBe(400);
    expect((await stop(url('0'.repeat(32), 'short'))).status).toBe(400);
    const headers = { Origin: ORIGIN, 'CF-Connecting-IP': freshIp() };
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await stop(url('0'.repeat(32), 'A'.repeat(43)), headers)).status);
    expect(statuses).toContain(429);
  });
});
