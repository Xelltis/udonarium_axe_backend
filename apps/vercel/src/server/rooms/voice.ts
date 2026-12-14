import { DEFAULT_TRANSCRIPTION_LANGUAGE } from '../../../contracts/protocol.js';
import type { PeerRole, TranscriptionState } from '../../../contracts/protocol.js';
import type { Seat } from '../../core/rooms/host.js';
import { MAX_SESSIONS_PER_SEAT, UNSEATED_SESSION_KEEP_MS } from '../../core/voice/proxy.js';
import type { PushedTrack, VoiceBook, VoiceSession } from '../../core/voice/proxy.js';
import type { Sfu } from '../../core/voice/sfu.js';
import { dayOf } from '../../core/voice/speech.js';
import type { SpeechBook } from '../../core/voice/speech.js';
import type { Redis } from '../redis.js';
import type { RoomKeys } from './keys.js';
import type { SpeechControl } from './relay.js';

/** A session as kept in Redis: its seat, and when it was made. */
interface KeptSession extends VoiceSession {
  at: number;
}

/**
 * Sets fields of a hash only while the room is there and not being deleted, so that nothing is left
 * behind a room that was deleted meanwhile. KEYS[1] is the room's meta, KEYS[2] the hash; ARGV holds
 * the fields and values.
 */
const SET_IN_ROOM = `
if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('HGET', KEYS[1], 'deleting') == '1' then return 0 end
redis.call('HSET', KEYS[2], unpack(ARGV))
return 1
`;

/**
 * How long a request waits for the seat that asks to reach the copy of the seats (milliseconds). The
 * owner writes a seat there as it sends welcome, with the voice token, so a request that comes at once
 * may be ahead of it.
 */
export const SEAT_COPY_WAIT_MS = 250;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The field a pushed track is kept under. */
const trackField = (sessionId: string, mid: string) => JSON.stringify([sessionId, mid]);

const tracksOf = async (redis: Redis, keys: RoomKeys): Promise<PushedTrack[]> =>
  (await redis.hVals(keys.voiceTracks)).map((value) => JSON.parse(value) as PushedTrack);

/**
 * When a session is made, by Redis's clock, which every instance shares (Unix milliseconds). Finer than
 * a millisecond, so that sessions a seat makes one after the other keep their order.
 */
const now = async (redis: Redis): Promise<number> => {
  const [seconds, microseconds] = await redis.time();
  return Number(seconds) * 1000 + Number(microseconds) / 1000;
};

/**
 * The role of a seat in the room now, read from the copy of the seats the owner writes, held by that
 * person when userId is given. The first seat looked for, which is the one that asks, is waited for
 * once for seatWaitMs when it is not there.
 */
const seatRoles = (redis: Redis, keys: RoomKeys, seatWaitMs: number) => {
  const roleIn = async (peerId: string, userId: string | undefined) => {
    const seats = (await redis.hVals(keys.seats)).map((value) => JSON.parse(value) as Seat);
    const seat = seats.find((each) => each.peerId === peerId);
    return seat && (userId === undefined || seat.userId === userId) ? seat.role : null;
  };
  let first = true;
  return async (peerId: string, userId?: string): Promise<PeerRole | null> => {
    const mayWait = first;
    first = false;
    const role = await roleIn(peerId, userId);
    if (role !== null || !mayWait) return role;
    await sleep(seatWaitMs);
    return roleIn(peerId, userId);
  };
};

/**
 * What a room keeps of its call, in Redis, for one request. Any instance answers the voice routes, so
 * it is written straight to Redis, not through the room's owner. A seat's role is read from the copy of
 * the seats the owner writes, where the seat that asks is waited for once (seatRoles).
 */
export const redisVoiceBook = (redis: Redis, keys: RoomKeys, seatWaitMs = SEAT_COPY_WAIT_MS): VoiceBook => {
  const setInRoom = (hash: string, values: string[]) =>
    redis.eval(SET_IN_ROOM, { keys: [keys.meta, hash], arguments: values });
  return {
    roleOf: seatRoles(redis, keys, seatWaitMs),
    sessionOf: async (sessionId) => {
      const value = await redis.hGet(keys.voiceSessions, sessionId);
      if (!value) return null;
      const { peerId, userId } = JSON.parse(value) as KeptSession;
      return { peerId, userId };
    },
    addSession: async (sessionId, { peerId, userId }) => {
      const at = await now(redis);
      await setInRoom(keys.voiceSessions, [sessionId, JSON.stringify({ peerId, userId, at } satisfies KeptSession)]);
      const [kept, seats] = await Promise.all([redis.hGetAll(keys.voiceSessions), redis.hVals(keys.seats)]);
      const sessions = Object.entries(kept).map(([id, value]) => ({ id, ...(JSON.parse(value) as KeptSession) }));
      const seated = new Set(seats.map((value) => (JSON.parse(value) as Seat).peerId));
      // The seat's oldest are forgotten, with whatever they pushed: a reloaded page has left them. So
      // are those of seats no longer in the room, once they are UNSEATED_SESSION_KEEP_MS old.
      const old = [
        ...sessions
          .filter((session) => session.peerId === peerId)
          .sort((a, b) => b.at - a.at)
          .slice(MAX_SESSIONS_PER_SEAT),
        ...sessions.filter((session) => session.at < at - UNSEATED_SESSION_KEEP_MS && !seated.has(session.peerId)),
      ].map((session) => session.id);
      if (old.length === 0) return [];
      const pushed = (await tracksOf(redis, keys)).filter((track) => old.includes(track.sessionId));
      const forget = redis.multi().hDel(keys.voiceSessions, old);
      if (pushed.length > 0) {
        forget.hDel(
          keys.voiceTracks,
          pushed.map((track) => trackField(track.sessionId, track.mid))
        );
      }
      await forget.exec();
      return pushed;
    },
    pushedBy: async (peerId) => (await tracksOf(redis, keys)).filter((track) => track.peerId === peerId).length,
    addTracks: async (tracks) => {
      await setInRoom(
        keys.voiceTracks,
        tracks.flatMap((track) => [trackField(track.sessionId, track.mid), JSON.stringify(track)])
      );
    },
    dropTracks: async (sessionId, mids) => {
      // HDEL takes at least one field.
      if (mids.length === 0) return;
      await redis.hDel(
        keys.voiceTracks,
        mids.map((mid) => trackField(sessionId, mid))
      );
    },
  };
};

/** How long the count of a room's speech is kept after it was last written (milliseconds). */
export const SPEECH_COUNT_KEEP_MS = 2 * 24 * 60 * 60 * 1000;

/** The room's transcription as the owner keeps it in Redis (r:<key>:transcription). */
export const transcriptionStateOf = (kept: Record<string, string>): TranscriptionState => ({
  on: kept.on === '1',
  tab: kept.tab ?? '',
  language: kept.language ?? DEFAULT_TRANSCRIPTION_LANGUAGE,
});

/**
 * What a room keeps for its transcription's clips, in Redis, for one clip. Any instance takes a clip, so
 * the count of speech is written straight to Redis; what is to be written in the room, and turning the
 * transcription off, go to the room's owner through tell. A seat's role is read as for the voice
 * routes (seatRoles).
 */
export const redisSpeechBook = (
  redis: Redis,
  keys: RoomKeys,
  tell: (control: SpeechControl) => Promise<void>,
  seatWaitMs = SEAT_COPY_WAIT_MS
): SpeechBook => {
  // A count left behind a room deleted meanwhile goes in a while by itself.
  const add = async (field: string, by: number) => {
    const [total] = await redis
      .multi()
      .hIncrBy(keys.speech, field, by)
      .pExpire(keys.speech, SPEECH_COUNT_KEEP_MS)
      .exec();
    return Number(total);
  };
  return {
    roleOf: seatRoles(redis, keys, seatWaitMs),
    state: async () => transcriptionStateOf(await redis.hGetAll(keys.transcription)),
    count: async (ms) => (await add(dayOf(), ms)) - ms,
    failed: () => add('failures', 1),
    heard: async (peerId, text, endedAt) => {
      await redis.hDel(keys.speech, 'failures');
      if (text !== null) await tell({ t: 'said', peerId, text, endedAt });
    },
    stop: (reason) => tell({ t: 'stop', reason }),
  };
};

/**
 * Closes, without asking the browser, the tracks a seat pushed, and forgets them: the seat has left,
 * or become a guest. Never fails; what could not be done is logged.
 */
export const silenceSeat = async (redis: Redis, keys: RoomKeys, sfu: Sfu, peerId: string): Promise<void> => {
  try {
    const tracks = (await tracksOf(redis, keys)).filter((track) => track.peerId === peerId);
    if (tracks.length === 0) return;
    await redis.hDel(
      keys.voiceTracks,
      tracks.map((track) => trackField(track.sessionId, track.mid))
    );
    await sfu.closeTracks(tracks);
  } catch (err) {
    console.error('Closing tracks failed:', err);
  }
};

/**
 * Hangs a seat up: closes what it pushed, as silenceSeat does, and has each of its sessions stop
 * hearing the call. The seat has left, or the room was deleted. Never fails; what could not be done is
 * logged.
 */
export const hangUpSeat = async (redis: Redis, keys: RoomKeys, sfu: Sfu, peerId: string): Promise<void> => {
  const deafen = async () => {
    try {
      const kept = await redis.hGetAll(keys.voiceSessions);
      const sessions = Object.entries(kept).flatMap(([id, value]) => {
        const session = JSON.parse(value) as KeptSession;
        return session.peerId === peerId ? [id] : [];
      });
      if (sessions.length > 0) await sfu.deafen(sessions);
    } catch (err) {
      console.error('Closing pulled tracks failed:', err);
    }
  };
  await Promise.all([silenceSeat(redis, keys, sfu, peerId), deafen()]);
};
