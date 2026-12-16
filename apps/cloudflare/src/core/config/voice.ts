import { check, optional, string } from 'valibot';

/** Where the Realtime SFU and TURN APIs are, unless REALTIME_API_URL says otherwise. */
export const REALTIME_API_URL = 'https://rtc.live.cloudflare.com/v1';

/** The voice call through Cloudflare Realtime. Unless it is set, the room server carries no call. */
export interface VoiceConfig {
  /** The Realtime SFU app's id. */
  appId: string;
  /** The SFU app's secret, which goes in Authorization: Bearer on each request to it. */
  appSecret: string;
  /** The base of the SFU and TURN APIs, without a trailing slash. */
  apiUrl: string;
  /** The TURN key that makes TURN credentials. Null when only STUN is given. */
  turn: { keyId: string; apiToken: string } | null;
}

/**
 * The voice call, added to the schema of the environment variables.
 *
 * - REALTIME_SFU_APP_ID and REALTIME_SFU_APP_SECRET: the Realtime SFU app. With both set, the room
 *   server carries the call.
 * - REALTIME_TURN_KEY_ID and REALTIME_TURN_KEY_API_TOKEN: a TURN key. With both set, the ICE servers
 *   include TURN, for those whose network lets no direct connection through.
 * - REALTIME_API_URL: where the SFU and TURN APIs are. Only for tests, which put a fake SFU there.
 */
export const voiceEntries = {
  REALTIME_SFU_APP_ID: optional(string()),
  REALTIME_SFU_APP_SECRET: optional(string()),
  REALTIME_TURN_KEY_ID: optional(string()),
  REALTIME_TURN_KEY_API_TOKEN: optional(string()),
  REALTIME_API_URL: optional(string()),
};

interface VoiceEnv {
  REALTIME_SFU_APP_ID?: string;
  REALTIME_SFU_APP_SECRET?: string;
  REALTIME_TURN_KEY_ID?: string;
  REALTIME_TURN_KEY_API_TOKEN?: string;
  REALTIME_API_URL?: string;
}

/** Whether both are set, or neither is. */
const together = (a: string | undefined, b: string | undefined) => Boolean(a) === Boolean(b);

/** The SFU app's id and secret are set together or not at all, and so are the TURN key's. */
export const voicePairsComplete = <T extends VoiceEnv>() =>
  check<T, string>(
    (env) =>
      together(env.REALTIME_SFU_APP_ID, env.REALTIME_SFU_APP_SECRET) &&
      together(env.REALTIME_TURN_KEY_ID, env.REALTIME_TURN_KEY_API_TOKEN),
    'REALTIME_SFU_APP_ID and REALTIME_SFU_APP_SECRET must be set together, and so must REALTIME_TURN_KEY_ID and REALTIME_TURN_KEY_API_TOKEN'
  );

/** The API's base is an http:// or https:// URL. */
export const voiceApiUrlValid = <T extends VoiceEnv>() =>
  check<T, string>((env) => {
    if (!env.REALTIME_API_URL) return true;
    try {
      return ['http:', 'https:'].includes(new URL(env.REALTIME_API_URL).protocol);
    } catch {
      return false;
    }
  }, 'REALTIME_API_URL must be an http:// or https:// URL');

/** The voice call's settings, from what has passed voicePairsComplete and voiceApiUrlValid. Null when unset. */
export const voiceOf = (env: VoiceEnv): VoiceConfig | null =>
  env.REALTIME_SFU_APP_ID
    ? {
        appId: env.REALTIME_SFU_APP_ID,
        appSecret: env.REALTIME_SFU_APP_SECRET as string,
        apiUrl: (env.REALTIME_API_URL || REALTIME_API_URL).replace(/\/+$/, ''),
        turn: env.REALTIME_TURN_KEY_ID
          ? { keyId: env.REALTIME_TURN_KEY_ID, apiToken: env.REALTIME_TURN_KEY_API_TOKEN as string }
          : null,
      }
    : null;
