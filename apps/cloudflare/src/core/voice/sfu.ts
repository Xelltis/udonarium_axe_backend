import type { IceServer } from '../../../contracts/protocol.js';
import type { VoiceConfig } from '../config/voice.js';

/** An answer from the SFU: its status and the JSON it sent. */
export interface SfuAnswer {
  status: number;
  body: unknown;
}

/** The SFU could not be reached, or answered with something that is not JSON. */
export class SfuUnreachable extends Error {
  override name = 'SfuUnreachable';
}

/** STUN, which Cloudflare gives without a TURN key. */
export const STUN_SERVERS: IceServer[] = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] }];

/** How long TURN credentials last, in seconds: longer than any session at the table. */
export const TURN_TTL_SECONDS = 24 * 60 * 60;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Sends a request and reads its JSON. Throws SfuUnreachable when there is no JSON answer. */
const send = async (url: string, method: string, bearer: string, body?: unknown): Promise<SfuAnswer> => {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new SfuUnreachable(`${method} ${url} failed: ${String(err)}`);
  }
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    throw new SfuUnreachable(`${method} ${url} answered ${response.status} without JSON`);
  }
};

/**
 * The Realtime SFU and TURN APIs, with the app's secret and the TURN key. Every request is made with
 * the global fetch, so that tests can answer in place of Cloudflare.
 */
export const sfuOf = (config: VoiceConfig) => {
  const app = `${config.apiUrl}/apps/${config.appId}`;
  /**
   * Closes tracks of a session without asking its browser. A session whose browser has gone (410) has
   * nothing left to close: its tracks ended with it. A seat leaving the call usually closes its
   * connection before the room closes what it pushed.
   */
  const forceClose = async (sessionId: string, mids: string[]): Promise<void> => {
    const answer = await send(`${app}/sessions/${sessionId}/tracks/close`, 'PUT', config.appSecret, {
      tracks: mids.map((mid) => ({ mid })),
      force: true,
    });
    if (answer.status === 410) return;
    if (answer.status >= 400) throw new SfuUnreachable(`closing tracks answered ${answer.status}`);
  };
  return {
    /** Passes a request on to one of the app's routes (such as sessions/new). */
    call: (method: 'POST' | 'PUT', path: string, body?: unknown): Promise<SfuAnswer> =>
      send(`${app}/${path}`, method, config.appSecret, body),

    /**
     * Closes pushed tracks, of whatever sessions, without asking the browsers that pushed them. Never
     * fails: what could not be closed is logged, but not the tracks of a session already gone.
     */
    closeTracks: async (tracks: readonly { sessionId: string; mid: string }[]): Promise<void> => {
      const sessions = new Map<string, string[]>();
      for (const { sessionId, mid } of tracks) sessions.set(sessionId, [...(sessions.get(sessionId) ?? []), mid]);
      await Promise.all(
        [...sessions].map(async ([sessionId, mids]) => {
          try {
            await forceClose(sessionId, mids);
          } catch (err) {
            console.error('Closing tracks failed:', err);
          }
        })
      );
    },

    /**
     * Stops sessions hearing the call: closes, without asking the browsers, the tracks they pull, as the
     * SFU lists them. A session whose browser has gone (410) pulls nothing. Never fails: what could not
     * be closed is logged.
     */
    deafen: async (sessionIds: readonly string[]): Promise<void> => {
      await Promise.all(
        sessionIds.map(async (sessionId) => {
          try {
            const state = await send(`${app}/sessions/${sessionId}`, 'GET', config.appSecret);
            if (state.status === 410) return;
            if (state.status >= 400) throw new SfuUnreachable(`reading a session answered ${state.status}`);
            const tracks = isRecord(state.body) && Array.isArray(state.body.tracks) ? state.body.tracks : [];
            const mids = tracks.flatMap((track: unknown) =>
              isRecord(track) &&
              track.location === 'remote' &&
              track.status !== 'inactive' &&
              typeof track.mid === 'string'
                ? [track.mid]
                : []
            );
            if (mids.length > 0) await forceClose(sessionId, mids);
          } catch (err) {
            console.error('Closing pulled tracks failed:', err);
          }
        })
      );
    },

    /**
     * The ICE servers for a seat: STUN, and TURN credentials when there is a TURN key, named after the
     * room so that its use can be told apart. When TURN cannot be had, STUN alone.
     */
    iceServers: async (roomKey: string): Promise<IceServer[]> => {
      if (!config.turn) return STUN_SERVERS;
      try {
        const answer = await send(
          `${config.apiUrl}/turn/keys/${config.turn.keyId}/credentials/generate-ice-servers`,
          'POST',
          config.turn.apiToken,
          { ttl: TURN_TTL_SECONDS, customIdentifier: roomKey }
        );
        if (answer.status < 400 && isRecord(answer.body) && Array.isArray(answer.body.iceServers))
          return answer.body.iceServers as IceServer[];
        console.error(`TURN credentials answered ${answer.status}`);
      } catch (err) {
        console.error('TURN credentials failed:', err);
      }
      return STUN_SERVERS;
    },
  };
};

export type Sfu = ReturnType<typeof sfuOf>;
