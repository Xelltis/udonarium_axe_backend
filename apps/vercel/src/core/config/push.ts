import { check, optional, string } from 'valibot';

/** The keys notices are sent with (VAPID, RFC 8292). Unless they are set, nobody is told of anything. */
export interface PushKeys {
  /** The public key, a point on P-256 in base64url. Browsers subscribe with it. */
  publicKey: string;
  /** The private key, 32 bytes in base64url. */
  privateKey: string;
  /** Where a push service can reach whoever runs the room server: a mailto: or an https: URL. */
  subject: string;
}

/**
 * The keys for telling people of a room kept for play over days while their page is closed, added to the
 * schema of the environment variables. They are set all together or not at all.
 */
export const pushEntries = {
  VAPID_PUBLIC_KEY: optional(string()),
  VAPID_PRIVATE_KEY: optional(string()),
  VAPID_SUBJECT: optional(string()),
};

interface PushEnv {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

/** An uncompressed point on P-256: 65 bytes, the first of them 4. */
const PUBLIC_KEY = /^B[A-P][\w-]{85}$/;
const PRIVATE_KEY = /^[\w-]{43}$/;
const SUBJECT = /^(?:mailto:|https:\/\/)\S+$/;

export const pushKeysValid = <T extends PushEnv>() =>
  check<T, string>(({ VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: subject }) => {
    if (!publicKey && !privateKey && !subject) return true;
    return PUBLIC_KEY.test(String(publicKey)) && PRIVATE_KEY.test(String(privateKey)) && SUBJECT.test(String(subject));
  }, 'VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (both in base64url) and VAPID_SUBJECT (mailto: or https:) must be set together');

/** The keys, from what has passed pushKeysValid. Null when unset. */
export const pushKeysOf = (env: PushEnv): PushKeys | null =>
  env.VAPID_PUBLIC_KEY
    ? {
        publicKey: env.VAPID_PUBLIC_KEY,
        privateKey: env.VAPID_PRIVATE_KEY as string,
        subject: env.VAPID_SUBJECT as string,
      }
    : null;
