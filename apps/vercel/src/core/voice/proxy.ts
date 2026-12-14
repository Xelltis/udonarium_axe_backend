import {
  array,
  boolean,
  looseObject,
  maxLength,
  minLength,
  optional,
  picklist,
  pipe,
  safeParse,
  string,
  unknown,
} from 'valibot';
import type { InferOutput } from 'valibot';

import type { IceServersResponse, PeerRole, VoiceRefusal } from '../../../contracts/protocol.js';
import { SfuUnreachable } from './sfu.js';
import type { Sfu, SfuAnswer } from './sfu.js';

// The room's voice routes: what each one checks before the Realtime SFU is asked, and what the room
// keeps of the answer. The room server gives the bookkeeping (VoiceBook) and the SFU.

/** The voice routes, below /v1/rooms/:roomKey/voice. */
export type VoiceRoute = 'sessions/new' | 'tracks/new' | 'renegotiate' | 'tracks/update' | 'tracks/close' | 'ice';

/** A request to a voice route, once its voice token has been checked. */
export interface VoiceCall {
  route: VoiceRoute;
  /** The seat that asks, from its voice token. */
  peerId: string;
  /** The person the seat was given to, from its voice token. */
  userId: string;
  /** The session in the path, for the routes under sessions/:sessionId. */
  sessionId?: string;
  /** The JSON that came, whatever its Content-Type (partytracks sends it as text). */
  body?: unknown;
}

/** What a voice route answers: its status and JSON. */
export type VoiceAnswer = SfuAnswer;

/** A track a seat pushed, which the room keeps until it is closed. */
export interface PushedTrack {
  peerId: string;
  sessionId: string;
  mid: string;
  trackName: string;
  /** When it was pushed (Unix milliseconds). */
  at: number;
}

/** A session the room keeps as a seat's. */
export interface VoiceSession {
  peerId: string;
  /** The person who held the seat when the session was made. */
  userId: string;
}

type Awaitable<T> = T | Promise<T>;

/** What the room keeps of its voice call. Each room server keeps it in its own store. */
export interface VoiceBook {
  /**
   * The role of the seat with that peer id in the room now, held by that person when userId is given.
   * Null when it is not there.
   */
  roleOf(peerId: string, userId?: string): Awaitable<PeerRole | null>;
  /** The seat a session is kept for. Null for one the room does not know. */
  sessionOf(sessionId: string): Awaitable<VoiceSession | null>;
  /**
   * Keeps a new session as the seat's, forgetting its oldest past MAX_SESSIONS_PER_SEAT with the
   * tracks they pushed. Returns those tracks, which are still open at the SFU.
   */
  addSession(sessionId: string, session: VoiceSession): Awaitable<PushedTrack[]>;
  /** How many tracks a seat has pushed and not closed. */
  pushedBy(peerId: string): Awaitable<number>;
  /** Keeps tracks just pushed. */
  addTracks(tracks: PushedTrack[]): Awaitable<void>;
  /** Forgets tracks that were closed. */
  dropTracks(sessionId: string, mids: readonly string[]): Awaitable<void>;
}

/** How many sessions a seat keeps. A page makes one, and one more each time it is reloaded. */
export const MAX_SESSIONS_PER_SEAT = 4;

/**
 * How old, from when it was made, a session of a seat no longer in the room may be and still be kept
 * (milliseconds). A page that comes back while its session is younger goes on with it; older ones are
 * forgotten the next time anyone makes a session.
 */
export const UNSEATED_SESSION_KEEP_MS = 24 * 60 * 60 * 1000;

/** How many tracks a seat may have pushed and not closed: a microphone, and room to spare for changing it. */
export const MAX_PUSHED_TRACKS = 16;

/** How many tracks one request may name, as the SFU takes them. */
export const MAX_TRACKS_PER_REQUEST = 64;

/** The most a voice request may carry (bytes): an SDP and the tracks of one request fit well within it. */
export const MAX_VOICE_BODY_BYTES = 256 * 1024;

/** The refusals of the voice routes, with their status and what is said of them. */
export const VOICE_REFUSALS = {
  'voice-token-required': [401, 'A voice token for this room is required'],
  'voice-unavailable': [503, 'This room server carries no voice call'],
  'room-not-found': [404, 'There is no such room'],
  'not-seated': [403, 'The seat is not in the room'],
  'not-a-player': [403, 'A guest cannot speak in the call'],
  'not-your-session': [403, 'The session is not one of the seat'],
  'track-not-allowed': [403, 'That track cannot be pulled'],
  'transcription-off': [409, 'Transcription is off'],
  'transcription-limit': [429, 'The room has used up its minutes of transcription for the day'],
  'too-many-tracks': [409, 'The seat has pushed too many tracks'],
  'invalid-request': [400, 'The request is not one the SFU takes here'],
  'invalid-audio': [400, 'The body is not a clip of speech the room server takes'],
  'rate-limited': [429, 'Too many requests'],
  'sfu-unreachable': [502, 'The SFU could not be reached'],
  'transcription-failed': [502, 'The speech could not be turned into text'],
  'transcription-unavailable': [503, 'This room server does not transcribe'],
  'invalid-id': [400, 'The room key is not one'],
  'not-found': [404, 'There is no such voice route'],
} as const satisfies Record<string, readonly [number, string]>;

export type VoiceRefusalCode = keyof typeof VOICE_REFUSALS;

/** A refusal, with errorCode as partytracks reads it and error as the room server's other routes give it. */
export const refusal = (code: VoiceRefusalCode): VoiceAnswer => {
  const [status, errorDescription] = VOICE_REFUSALS[code];
  return { status, body: { error: code, errorCode: code, errorDescription } satisfies VoiceRefusal };
};

const trackSchema = looseObject({
  location: picklist(['local', 'remote']),
  mid: optional(string()),
  sessionId: optional(string()),
  trackName: optional(string()),
});

const tracksSchema = looseObject({
  tracks: pipe(array(trackSchema), minLength(1), maxLength(MAX_TRACKS_PER_REQUEST)),
  autoDiscover: optional(boolean()),
  sessionDescription: optional(unknown()),
});

const closeSchema = looseObject({
  tracks: pipe(array(looseObject({ mid: string() })), minLength(1), maxLength(MAX_TRACKS_PER_REQUEST)),
});

type Track = InferOutput<typeof trackSchema>;

/** The tracks in an answer that came through without an error of their own. */
const tracksIn = (body: unknown): { mid: string; trackName: string }[] => {
  const tracks = (body as { tracks?: unknown } | null)?.tracks;
  if (!Array.isArray(tracks)) return [];
  return tracks.flatMap((track: unknown) => {
    const { mid, trackName, errorCode } = (track ?? {}) as Record<string, unknown>;
    return typeof mid === 'string' && typeof trackName === 'string' && !errorCode ? [{ mid, trackName }] : [];
  });
};

/** The tracks an answer from the SFU says it could not do, each with an errorCode of its own. */
const failedMids = (body: unknown): Set<string> => {
  const tracks = (body as { tracks?: unknown } | null)?.tracks;
  if (!Array.isArray(tracks)) return new Set();
  return new Set(
    tracks.flatMap((track: unknown) => {
      const { mid, errorCode } = (track ?? {}) as Record<string, unknown>;
      return typeof mid === 'string' && errorCode ? [mid] : [];
    })
  );
};

/** Whether an answer from the SFU says the whole request went through. */
const wentThrough = (answer: SfuAnswer) =>
  answer.status < 400 && !(answer.body as { errorCode?: unknown } | null)?.errorCode;

/**
 * Answers a request to a voice route: checks it, passes it on to the SFU, and keeps what it made.
 * roomKey names the TURN credentials made for the room.
 */
export const answerVoice = async (
  call: VoiceCall,
  book: VoiceBook,
  sfu: Sfu,
  roomKey: string
): Promise<VoiceAnswer> => {
  // A peer id that someone else has since taken is not the seat the token was given for.
  const role = await book.roleOf(call.peerId, call.userId);
  if (role === null) return refusal('not-seated');
  try {
    if (call.route === 'ice') {
      return { status: 200, body: { iceServers: await sfu.iceServers(roomKey) } satisfies IceServersResponse };
    }
    if (call.route === 'sessions/new') return await newSession(call, book, sfu);

    const sessionId = call.sessionId as string;
    // One made by someone who held the peer id before is not the seat's now.
    const session = await book.sessionOf(sessionId);
    if (session?.peerId !== call.peerId || session.userId !== call.userId) {
      return refusal('not-your-session');
    }
    if (call.route === 'renegotiate') return await sfu.call('PUT', `sessions/${sessionId}/renegotiate`, call.body);
    if (call.route === 'tracks/close') return await closeTracks(call, sessionId, book, sfu);

    const parsed = safeParse(tracksSchema, call.body);
    if (!parsed.success || parsed.output.autoDiscover) return refusal('invalid-request');
    const { tracks } = parsed.output;
    const locations = new Set(tracks.map((track) => track.location));
    if (locations.size > 1) return refusal('invalid-request');
    const local = locations.has('local');
    // An update changes tracks already pushed, so only tracks/new counts towards the seat's limit.
    const added = call.route === 'tracks/new' ? tracks.length : 0;
    const refused = local ? await mayPush(call, role, added, book) : await mayPull(tracks, book);
    if (refused) return refusal(refused);

    if (call.route === 'tracks/update') return await sfu.call('PUT', `sessions/${sessionId}/tracks/update`, call.body);
    const answer = await sfu.call('POST', `sessions/${sessionId}/tracks/new`, call.body);
    if (!local && answer.status < 400 && (await book.roleOf(call.peerId, call.userId)) === null) {
      // The seat left (or was sent away) while the SFU was asked, and was hung up before these were
      // pulled: they are closed, so that it does not go on hearing the call.
      await sfu.closeTracks(tracksIn(answer.body).map(({ mid }) => ({ sessionId, mid })));
      return refusal('not-seated');
    }
    if (local && answer.status < 400) {
      const at = Date.now();
      const pushed = tracksIn(answer.body).map((track) => ({ ...track, peerId: call.peerId, sessionId, at }));
      if (pushed.length > 0) {
        await book.addTracks(pushed);
        // While the SFU was asked, the seat may have left or become a guest (and been silenced before
        // these were kept), or requests that came at once may have taken the seat past its limit. So it
        // is checked again, and what may not stay is closed.
        const now = await book.roleOf(call.peerId, call.userId);
        const late = now === null ? 'not-seated' : await mayPush(call, now, 0, book);
        if (late) {
          await sfu.closeTracks(pushed);
          await book.dropTracks(
            sessionId,
            pushed.map((track) => track.mid)
          );
          return refusal(late);
        }
      }
    }
    return answer;
  } catch (err) {
    if (!(err instanceof SfuUnreachable)) throw err;
    console.error(err.message);
    return refusal('sfu-unreachable');
  }
};

/** sessions/new: a session of the call, for any seat. */
const newSession = async (call: VoiceCall, book: VoiceBook, sfu: Sfu): Promise<VoiceAnswer> => {
  const answer = await sfu.call('POST', 'sessions/new');
  const sessionId = (answer.body as { sessionId?: unknown } | null)?.sessionId;
  if (answer.status < 400 && typeof sessionId === 'string') {
    // A session forgotten is one a reloaded page left, so what it pushed is closed.
    const forgotten = await book.addSession(sessionId, { peerId: call.peerId, userId: call.userId });
    if (forgotten.length > 0) await sfu.closeTracks(forgotten);
  }
  return answer;
};

/**
 * tracks/close: passed on, and the tracks closed are forgotten. One the SFU could not close is kept,
 * to be closed when its seat leaves.
 */
const closeTracks = async (call: VoiceCall, sessionId: string, book: VoiceBook, sfu: Sfu): Promise<VoiceAnswer> => {
  const parsed = safeParse(closeSchema, call.body);
  if (!parsed.success) return refusal('invalid-request');
  const answer = await sfu.call('PUT', `sessions/${sessionId}/tracks/close`, call.body);
  if (wentThrough(answer)) {
    const failed = failedMids(answer.body);
    await book.dropTracks(
      sessionId,
      parsed.output.tracks.map((track) => track.mid).filter((mid) => !failed.has(mid))
    );
  }
  return answer;
};

/** Why a seat may not push those tracks, or null when it may. */
const mayPush = async (
  call: VoiceCall,
  role: PeerRole,
  count: number,
  book: VoiceBook
): Promise<VoiceRefusalCode | null> => {
  if (role === 'guest') return 'not-a-player';
  if ((await book.pushedBy(call.peerId)) + count > MAX_PUSHED_TRACKS) return 'too-many-tracks';
  return null;
};

/**
 * Why a seat may not pull those tracks, or null when it may. Only the sessions of seats in the room
 * now, held by those who made them, are pulled from.
 */
const mayPull = async (tracks: Track[], book: VoiceBook): Promise<VoiceRefusalCode | null> => {
  for (const track of tracks) {
    const from = track.sessionId === undefined ? null : await book.sessionOf(track.sessionId);
    if (!from || (await book.roleOf(from.peerId, from.userId)) === null) return 'track-not-allowed';
  }
  return null;
};
