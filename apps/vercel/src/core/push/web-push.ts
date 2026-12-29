import type { PushKeys } from '../config/push.js';

// Sending a notice to a browser's push service (Web Push, RFC 8030): the body encrypted for the browser
// alone (RFC 8291, with the aes128gcm coding of RFC 8188), and the room server named by a signed token
// (VAPID, RFC 8292). Written on Web Crypto, which every room server has.

/** The keys of a browser's subscription, in base64url: its public key, and the secret it shares. */
export interface BrowserKeys {
  p256dh: string;
  auth: string;
}

/** How long a push service keeps a notice for a browser that is not reachable (seconds). */
export const PUSH_TTL_SECONDS = 24 * 60 * 60;

/** How long the token that names the room server is good for (seconds). A push service takes up to a day. */
const TOKEN_SECONDS = 12 * 60 * 60;

/** The record size written in the body's header. A notice is a single record, well within it. */
const RECORD_SIZE = 4096;

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;

type Bytes = Uint8Array<ArrayBuffer>;

const utf8 = (text: string): Bytes => new TextEncoder().encode(text) as Bytes;

const bytesOf = (base64url: string): Bytes => new Uint8Array(Buffer.from(base64url, 'base64url')) as Bytes;

const base64urlOf = (bytes: ArrayBuffer | Uint8Array): string =>
  Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString('base64url');

const joined = (...parts: Uint8Array[]): Bytes => new Uint8Array(Buffer.concat(parts)) as Bytes;

/** HKDF with SHA-256. */
const derive = async (secret: Bytes, salt: Bytes, info: Bytes, length: number): Promise<Bytes> => {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
};

/** What is made up anew for each notice. Given only by the tests, to match the example in RFC 8291. */
export interface Ephemeral {
  salt: Bytes;
  keys: CryptoKeyPair;
}

const ephemeral = async (): Promise<Ephemeral> => ({
  salt: crypto.getRandomValues(new Uint8Array(16)),
  keys: (await crypto.subtle.generateKey(P256, true, ['deriveBits'])) as CryptoKeyPair,
});

/** Encrypts a notice for the browser with those keys. Throws when they are no keys. */
export const encryptFor = async (browser: BrowserKeys, text: string, made?: Ephemeral): Promise<Bytes> => {
  const { salt, keys } = made ?? (await ephemeral());
  const theirs = bytesOf(browser.p256dh);
  const ours = new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer);
  const algorithm = { name: 'ECDH', public: await crypto.subtle.importKey('raw', theirs, P256, false, []) };
  const shared = new Uint8Array(
    // The types of Cloudflare's runtime name the field otherwise than Web Crypto does.
    await crypto.subtle.deriveBits(
      algorithm as unknown as Parameters<SubtleCrypto['deriveBits']>[0],
      keys.privateKey,
      256
    )
  );
  const secret = await derive(shared, bytesOf(browser.auth), joined(utf8('WebPush: info\0'), theirs, ours), 32);
  const [contentKey, nonce] = await Promise.all([
    derive(secret, salt, utf8('Content-Encoding: aes128gcm\0'), 16),
    derive(secret, salt, utf8('Content-Encoding: nonce\0'), 12),
  ]);
  const key = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt']);
  // The byte 2 marks the end of the last record.
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, joined(utf8(text), Uint8Array.of(2)));
  const header = new Uint8Array(5);
  new DataView(header.buffer).setUint32(0, RECORD_SIZE);
  header[4] = ours.byteLength;
  return joined(salt, header, ours, new Uint8Array(sealed));
};

/** The Authorization that names the room server to the push service at endpoint. */
export const vapidOf = async (endpoint: string, keys: PushKeys, now = Date.now()): Promise<string> => {
  const point = bytesOf(keys.publicKey);
  const key = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: base64urlOf(point.subarray(1, 33)),
      y: base64urlOf(point.subarray(33)),
      d: keys.privateKey,
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const part = (value: unknown) => base64urlOf(utf8(JSON.stringify(value)));
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + TOKEN_SECONDS,
    sub: keys.subject,
  };
  const signed = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(signed));
  return `vapid t=${signed}.${base64urlOf(signature)}, k=${keys.publicKey}`;
};

/** How a request to a push service is sent. Each room server gives its own; none follows a redirect. */
export type PushPost = (
  endpoint: string,
  request: { method: 'POST'; headers: Record<string, string>; body: Bytes }
) => Promise<{ status: number }>;

/** Sent; no longer an address of any browser; or not sent, for a reason that has nothing to do with the address. */
export type PushOutcome = 'sent' | 'gone' | 'failed';

/**
 * Sends a notice to a browser. It is not tried again: what it tells of is in the room, and the next one
 * comes soon enough. Neither the address nor the notice goes into the log.
 */
export const sendPush = async (
  { endpoint, keys }: { endpoint: string; keys: BrowserKeys },
  text: string,
  vapid: PushKeys,
  post: PushPost
): Promise<PushOutcome> => {
  try {
    const [body, authorization] = await Promise.all([encryptFor(keys, text), vapidOf(endpoint, vapid)]);
    const { status } = await post(endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(PUSH_TTL_SECONDS),
        Urgency: 'high',
      },
      body,
    });
    if (status === 404 || status === 410) return 'gone';
    if (status >= 200 && status < 300) return 'sent';
    console.error('A push service did not take a notice:', status);
  } catch (err) {
    // The message of the error may name the address, so only what kind of error it was is told.
    console.error('Could not send a notice:', err instanceof Error ? err.name : 'unknown');
  }
  return 'failed';
};

/** The URL that has the address with that token told of a room no more. host is the one the room was made at. */
export const stopUrlOf = (host: string, roomKey: string, token: string): string => {
  const scheme = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(host) ? 'http' : 'https';
  return `${scheme}://${host}/v1/rooms/${roomKey}/push/${token}/stop`;
};
