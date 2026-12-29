import { afterEach, describe, expect, it, vi } from 'vitest';
import { object, pipe, safeParse } from 'valibot';

import { MAX_PUSH_WORDS_LENGTH } from '../../contracts/protocol.js';
import type { PushWishes } from '../../contracts/protocol.js';
import { pushEntries, pushKeysOf, pushKeysValid } from '../../src/core/config/push.js';
import { isPushEndpoint } from '../../src/core/push/endpoint.js';
import { encryptFor, sendPush, stopUrlOf, vapidOf } from '../../src/core/push/web-push.js';
import type { PushPost } from '../../src/core/push/web-push.js';
import { callsByName, noticeText, quietUntil, speakerOf } from '../../src/core/push/wishes.js';
import { browserOf, vapidKeys } from './push-helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the encryption of a notice', () => {
  it('is that of the example in RFC 8291', async () => {
    const point = Buffer.from(
      'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
      'base64url'
    );
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    };
    const curve = { name: 'ECDH', namedCurve: 'P-256' };
    const d = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
    const keys = {
      publicKey: await crypto.subtle.importKey('jwk', jwk, curve, true, []),
      privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d }, curve, false, ['deriveBits']),
    };
    const browser = {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    };
    const salt = new Uint8Array(Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'));

    const body = await encryptFor(browser, 'When I grow up, I want to be a watermelon', { salt, keys });

    expect(Buffer.from(body).toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
    );
  });

  it('is made anew each time, and read by the browser alone', async () => {
    const browser = await browserOf();
    const [one, two] = [await encryptFor(browser.keys, '{"a":1}'), await encryptFor(browser.keys, '{"a":1}')];

    expect(Buffer.from(one).equals(Buffer.from(two))).toBe(false);
    expect(await browser.read(one)).toBe('{"a":1}');
    await expect((await browserOf()).read(two)).rejects.toThrow();
  });
});

describe('how the room server is named to a push service', () => {
  it('is a token signed for that service alone, and the key it was signed with', async () => {
    const keys = await vapidKeys();
    const header = await vapidOf('https://push.example/send/abc', keys, 1_800_000_000_000);
    const [, token, key] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(header) as RegExpExecArray;
    const [head, claims, signature] = token.split('.');

    expect(key).toBe(keys.publicKey);
    const read = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString()) as unknown;
    expect(read(head)).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(read(claims)).toEqual({ aud: 'https://push.example', exp: 1_800_043_200, sub: keys.subject });
    const verifier = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(Buffer.from(key, 'base64url')),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const signed = new Uint8Array(Buffer.from(`${head}.${claims}`));
    const bytes = new Uint8Array(Buffer.from(signature, 'base64url'));
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifier, bytes, signed)).toBe(true);
  });
});

describe('sending a notice', () => {
  const send = async (post: PushPost, keys?: { p256dh: string; auth: string }) => {
    const browser = await browserOf();
    const address = { endpoint: 'https://push.example/send/secret-address', keys: keys ?? browser.keys };
    return { browser, outcome: await sendPush(address, '{"kind":"turn"}', await vapidKeys(), post) };
  };

  it('posts it encrypted, to be kept a day for a browser that is not reachable', async () => {
    const post = vi.fn<PushPost>(async () => ({ status: 201 }));
    const { browser, outcome } = await send(post);

    expect(outcome).toBe('sent');
    const [endpoint, { method, headers, body }] = post.mock.calls[0];
    expect([endpoint, method]).toEqual(['https://push.example/send/secret-address', 'POST']);
    expect(headers).toEqual({
      Authorization: expect.stringMatching(/^vapid t=/),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'high',
    });
    expect(await browser.read(body)).toBe('{"kind":"turn"}');
  });

  it('tells an address that is no more from one that could not be reached, naming neither in the log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const answering = (status: number) => send(async () => ({ status })).then(({ outcome }) => outcome);
    expect([await answering(404), await answering(410)]).toEqual(['gone', 'gone']);
    expect(error).not.toHaveBeenCalled();

    expect([await answering(302), await answering(429), await answering(500)]).toEqual(['failed', 'failed', 'failed']);
    const down = await send(async () => {
      throw new TypeError('could not reach https://push.example/send/secret-address');
    });
    const odd = await send(() => Promise.reject('secret-address'));
    const unreadable = await send(async () => ({ status: 201 }), { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) });
    expect([down.outcome, odd.outcome, unreadable.outcome]).toEqual(['failed', 'failed', 'failed']);
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret-address');
  });
});

describe('the address of a push service', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc:def',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
  ])('may be %s', (endpoint) => {
    expect(isPushEndpoint(endpoint)).toBe(true);
  });

  it.each([
    'not an address',
    'http://push.example/abc',
    'https://push.example:8443/abc',
    'https://user@push.example/abc',
    'https://:secret@push.example/abc',
    'https://localhost/abc',
    'https://intranet/abc',
    'https://redis.internal/abc',
    'https://printer.local./abc',
    'https://10.0.0.1/abc',
    'https://127.1/abc',
    'https://0x7f000001/abc',
    'https://[::1]/abc',
    'https://[::ffff:10.0.0.1]/abc',
    'https://169.254.169.254/latest/meta-data',
  ])('may not be %s', (endpoint) => {
    expect(isPushEndpoint(endpoint)).toBe(false);
  });
});

describe('the quiet hours', () => {
  const wishes = (quietFrom: number, quietTo: number, zone = 'Asia/Tokyo'): PushWishes => ({
    kinds: [],
    quietFrom,
    quietTo,
    zone,
    words: false,
  });
  const at = (time: string) => Date.parse(time);

  it('are those of the person’s own clock, over midnight or not', () => {
    // 23:30 in Tokyo.
    const late = at('2026-12-29T14:30:15.250Z');
    expect(quietUntil(wishes(23, 7), late)).toBe(at('2026-12-29T22:00:00Z'));
    expect(quietUntil(wishes(7, 23), late)).toBeNull();
    expect(quietUntil(wishes(23, 7, 'Europe/Paris'), late)).toBeNull();
    // 06:59 and 07:00 in Tokyo.
    expect(quietUntil(wishes(23, 7), at('2026-12-29T21:59:59Z'))).toBe(at('2026-12-29T22:00:00Z'));
    expect(quietUntil(wishes(23, 7), at('2026-12-29T22:00:00Z'))).toBeNull();
    // 13:00 in Tokyo.
    expect(quietUntil(wishes(12, 14), at('2026-12-29T04:00:00Z'))).toBe(at('2026-12-29T05:00:00Z'));
  });

  it('end on the hour in a zone half an hour off', () => {
    // 23:45 in Kolkata.
    expect(quietUntil(wishes(23, 0, 'Asia/Kolkata'), at('2026-12-29T18:15:00Z'))).toBe(at('2026-12-29T18:30:00Z'));
  });

  it('are none when they end as they begin, and are of UTC in a zone there is not', () => {
    expect(quietUntil(wishes(5, 5), at('2026-12-29T05:00:00Z'))).toBeNull();
    expect(quietUntil(wishes(5, 6, 'Nowhere/City'), at('2026-12-29T05:10:00Z'))).toBe(at('2026-12-29T06:00:00Z'));
  });
});

describe('what a line calls someone by, and how a notice shows it', () => {
  it('finds a name of two letters or more, whatever its width, case and kana', () => {
    expect(callsByName('ねえカイさん', ['かい'])).toBe(true);
    expect(callsByName('ＫＡＩ、いる？', ['kai'])).toBe(true);
    expect(callsByName('ｶｲ！', ['カイ'])).toBe(true);
    expect(callsByName('a line', ['a', ' ', ''])).toBe(false);
    expect(callsByName('nobody here', ['Kai'])).toBe(false);
  });

  it('shows words on one line, cut past a length by letters', () => {
    expect(noticeText('  one\n two\t three ')).toBe('one two three');
    const long = '🎲'.repeat(MAX_PUSH_WORDS_LENGTH + 1);
    expect(noticeText('🎲'.repeat(MAX_PUSH_WORDS_LENGTH))).toBe('🎲'.repeat(MAX_PUSH_WORDS_LENGTH));
    expect(noticeText(long)).toBe(`${'🎲'.repeat(MAX_PUSH_WORDS_LENGTH - 1)}…`);
  });

  it('names the speaker of a whisper without those it is to', () => {
    expect(speakerOf('Kai > Rin、Sora')).toBe('Kai');
    expect(speakerOf('Kai')).toBe('Kai');
    expect(speakerOf(' > Rin')).toBe(' > Rin');
  });
});

describe('the settings notices are sent with', () => {
  const schema = pipe(object(pushEntries), pushKeysValid());

  it('are set all together, or not at all', async () => {
    const { publicKey, privateKey, subject } = await vapidKeys();
    const all = { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: subject };
    expect(safeParse(schema, all).success).toBe(true);
    expect(pushKeysOf(all)).toEqual({ publicKey, privateKey, subject });
    expect(safeParse(schema, {}).success).toBe(true);
    expect(pushKeysOf({ VAPID_PUBLIC_KEY: '' })).toBeNull();

    for (const name of Object.keys(all)) expect(safeParse(schema, { ...all, [name]: '' }).success).toBe(false);
    for (const wrong of [
      { VAPID_PUBLIC_KEY: privateKey },
      { VAPID_PRIVATE_KEY: publicKey },
      { VAPID_SUBJECT: 'operator@backend.example' },
    ])
      expect(safeParse(schema, { ...all, ...wrong }).success).toBe(false);
    expect(safeParse(schema, { VAPID_SUBJECT: subject }).success).toBe(false);
  });
});

describe('the URL a notice is stopped at', () => {
  it('is where the room was made, over https but on this computer', () => {
    expect(stopUrlOf('rooms.example.com', 'key', 'token')).toBe(
      'https://rooms.example.com/v1/rooms/key/push/token/stop'
    );
    expect(stopUrlOf('localhost:8787', 'key', 'token')).toBe('http://localhost:8787/v1/rooms/key/push/token/stop');
    expect(stopUrlOf('localhost.example.com', 'key', 'token')).toMatch(/^https:/);
  });
});
