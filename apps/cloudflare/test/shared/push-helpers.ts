import type { PushKeys } from '../../src/core/config/push.js';
import type { BrowserKeys } from '../../src/core/push/web-push.js';

// A browser that is told of a room while its page is closed, as far as the tests need one.

const P256 = { name: 'ECDH', namedCurve: 'P-256' };

const base64urlOf = (bytes: ArrayBuffer | Uint8Array) =>
  Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString('base64url');

const pairOf = async (algorithm: { name: string; namedCurve: string }, usage: 'deriveBits' | 'sign') =>
  (await crypto.subtle.generateKey(algorithm, true, usage === 'sign' ? ['sign', 'verify'] : [usage])) as CryptoKeyPair;

/** Keys for a room server to send notices with. */
export const vapidKeys = async (): Promise<PushKeys> => {
  const { publicKey, privateKey } = await pairOf({ name: 'ECDSA', namedCurve: 'P-256' }, 'sign');
  const { d } = (await crypto.subtle.exportKey('jwk', privateKey)) as { d: string };
  return {
    publicKey: base64urlOf((await crypto.subtle.exportKey('raw', publicKey)) as ArrayBuffer),
    privateKey: d,
    subject: 'mailto:operator@backend.example',
  };
};

export interface TestBrowser {
  /** The keys of its subscription. */
  keys: BrowserKeys;
  /** Decrypts what a push service was sent for it, as RFC 8291 has a browser do. Throws when it is for another. */
  read(body: Uint8Array): Promise<string>;
}

export const browserOf = async (): Promise<TestBrowser> => {
  const { publicKey, privateKey } = await pairOf(P256, 'deriveBits');
  const mine = new Uint8Array((await crypto.subtle.exportKey('raw', publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const derive = async (secret: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) => {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(secret), 'HKDF', false, ['deriveBits']);
    const hkdf = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(salt), info: new Uint8Array(info) };
    return new Uint8Array(await crypto.subtle.deriveBits(hkdf, key, length * 8));
  };
  return {
    keys: { p256dh: base64urlOf(mine), auth: base64urlOf(auth) },
    read: async (body) => {
      const salt = body.subarray(0, 16);
      const theirs = new Uint8Array(body.subarray(21, 21 + body[20]));
      const ecdh = { name: 'ECDH', public: await crypto.subtle.importKey('raw', theirs, P256, false, []) };
      const shared = new Uint8Array(
        await crypto.subtle.deriveBits(ecdh as unknown as Parameters<SubtleCrypto['deriveBits']>[0], privateKey, 256)
      );
      const secret = await derive(shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), mine, theirs]), 32);
      const contentKey = await derive(secret, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
      const iv = await derive(secret, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
      const key = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['decrypt']);
      const sealed = new Uint8Array(body.subarray(21 + body[20]));
      const opened = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, sealed));
      if (opened.at(-1) !== 2) throw new Error('not the end of the last record');
      return Buffer.from(opened.subarray(0, -1)).toString();
    },
  };
};
