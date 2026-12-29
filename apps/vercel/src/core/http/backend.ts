import type { Account, DirectUploadTarget, KeptRooms, RoomAsset, RoomSummary } from '../../../contracts/protocol.js';
import type { Profile, Secret, Session } from '../auth/secrets.js';
import type { AdminConfig } from '../config/admin.js';
import type { KeptRoomsConfig } from '../config/kept.js';
import type { PushKeys } from '../config/push.js';
import type { LoginConfig } from '../config/login.js';
import type { Moderation } from '../moderation/activity.js';
import type { Ban, VoiceAllowance } from '../moderation/bans.js';
import type { Seat } from '../rooms/host.js';
import type { VoiceAnswer, VoiceCall } from '../voice/proxy.js';
import type { HeardSpeech, SpeechAdmission, SpeechClip } from '../voice/speech.js';
import type { TranscriptionConfig } from '../config/transcription.js';
import type { VoiceConfig } from '../config/voice.js';

/** The settings the room server's routes need. Each room server keeps its own settings on top of these. */
export interface ServerConfig {
  /** The Origins accepted for rooms, assets and login. */
  allowedOrigins: string[];
  login: LoginConfig | null;
  /** Who may open the operator's dashboard. Null when there is no dashboard. */
  admin: AdminConfig | null;
  /** The Discord webhook the operator's alerts go to. Null when there are none. */
  adminWebhook: string | null;
  /** The store's size in bytes past which the operator is told (ADMIN_STORAGE_ALERT_GB). Null when it is not counted. */
  storageAlertBytes: number | null;
  /** The most one room may keep in bytes (ROOM_STORAGE_LIMIT_MB). Null when there is no such limit. */
  roomStorageLimitBytes: number | null;
  /** Where someone the operator turned away can ask about it (ADMIN_CONTACT_URL). Null when none is given. */
  contactUrl: string | null;
  /** The seconds from the last person leaving a room until the room is deleted. */
  roomRetentionSeconds: number;
  /** The rooms kept for play over days (KEPT_ROOM_DAYS). Null when the room server keeps none. */
  kept: KeptRoomsConfig | null;
  /** The keys notices of those rooms are sent with (VAPID_PUBLIC_KEY). Null when none are sent. */
  push: PushKeys | null;
  /** The voice call through Cloudflare Realtime. Null when the room server carries none. */
  voice: VoiceConfig | null;
  /** The transcription of the call. Null when the room server does not transcribe. */
  transcription: TranscriptionConfig | null;
}

/** Who made a room, kept for the operator. */
export interface RoomCreator {
  /** The account (`discord:<ID>`). */
  accountKey: string;
  /** The sender's IP address. */
  address: string;
}

/** What is handed over to make a room. */
export interface RoomInit {
  roomKey: string;
  roomId: string;
  name: string;
  /** Empty for a room without a password. */
  password: string;
  /** The user id of the one who made the room. That person becomes GM. */
  creatorUserId: string;
  /** The host name the request came to. It keeps the log apart from other instances on the same store. */
  host: string;
  /** Who made the room, for the operator's dashboard. */
  creator?: RoomCreator;
  /** For a room kept for play over days: for how long after the last person has left. */
  kept?: KeptRooms;
}

/** How long after a place was taken for a kept room its room may still be on the way to the list (milliseconds). */
export const KEPT_ROOM_MAKING_MS = 60_000;

/** How many rooms the operator's list holds. When there are more, the newest are listed. */
export const MAX_ADMIN_ROOMS = 2000;

/** A room as the operator sees it. */
export interface AdminRoom extends RoomSummary {
  /** When it was made (Unix milliseconds). */
  createdAt: number;
  /** Who made it. Null for a room made before this was kept. */
  creator: RoomCreator | null;
}

/** What each sender may do only so many times. The room server decides the limits. */
export type LimitKind = 'upload' | 'read' | 'room' | 'auth';

/** The account of one person who has logged in. */
export interface AccountPort {
  signIn(profile: Profile, challenge: string): Promise<Secret>;
  redeem(code: Secret, verifier: string): Promise<Session | null>;
  refresh(token: Secret): Promise<Session | null>;
  signOut(token: Secret): Promise<void>;
  account(): Promise<Account | null>;
  erase(userId: string): Promise<boolean>;
}

/** A room asset as the operator sees it in the store. */
export interface StoredRoomAsset {
  roomKey: string;
  id: string;
  type: string;
  size: number;
  name: string;
  /** When it was stored (Unix milliseconds). */
  uploadedAt: number;
}

/** The store for room assets. */
export interface AssetBackend {
  /** Whether whoever runs the server has barred it from being stored. */
  blocked(id: string): Promise<boolean>;
  /** Whether it is already stored in that room. */
  exists(roomKey: string, id: string): Promise<boolean>;
  /**
   * Stores it. body is the contents flowing in from the start, and should be length bytes. When the
   * hash of the contents does not match id, it is not stored and the answer is 'hash-mismatch'.
   */
  store(
    roomKey: string,
    id: string,
    body: ReadableStream<Uint8Array>,
    length: number,
    type: string,
    name: string
  ): Promise<'stored' | 'hash-mismatch'>;
  /** Removes what was stored (when the room was deleted while it was being stored). */
  discard(roomKey: string, id: string): Promise<void>;
  /**
   * The bytes the room's assets take up, for ROOM_STORAGE_LIMIT_MB. Kept as assets are stored and
   * taken out, so that it is answered without listing them (counted by listing only the first time).
   */
  usage(roomKey: string): Promise<number>;
  /**
   * The response to a GET. The token has been checked. Rate limits, conditional requests and Range
   * are handled here.
   */
  read(request: Request, roomKey: string, id: string): Promise<Response>;
  /** The response to a HEAD. The token has been checked. */
  head(request: Request, roomKey: string, id: string): Promise<Response>;
  /** What is stored in that room. */
  list(roomKey: string): Promise<RoomAsset[]>;
  /** Extra work done after something new is stored (such as cleaning up what failed to be deleted). */
  afterStore(): void;
  /**
   * For the operator: one page of every room asset in the store, from cursor on (null for the
   * first), and the cursor of the next page (null after the last).
   */
  inventory(cursor: string | null): Promise<{ assets: StoredRoomAsset[]; cursor: string | null }>;
  /** For the operator to look at: the contents and their type. Null when there is no such asset. */
  content(roomKey: string, id: string): Promise<{ body: ReadableStream<Uint8Array>; type: string } | null>;
  /** Bars it from being stored again, in any room (what is stored already stays). */
  block(id: string): Promise<void>;
  /** Lets it be stored again. */
  unblock(id: string): Promise<void>;
  /** What is barred from being stored. */
  blockedIds(): Promise<string[]>;
  /**
   * The steps for uploading straight to the store. Only a room server with a limit on the body of
   * one request (the Vercel version) has them.
   */
  direct?: DirectUploads;
}

/**
 * The steps for uploading straight to the store. An upload goes first to where uploads wait, and
 * becomes a room asset once checked.
 */
export interface DirectUploads {
  /** The limit on the bytes taken in one PUT. Anything over it is uploaded straight to the store. */
  maxPutBytes: number;
  /** Makes a target that lets up to size bytes be uploaded, once only, to where the upload waits. */
  target(path: string, size: number): Promise<DirectUploadTarget>;
  /** Streams the contents of the waiting upload. Null when there are none (not uploaded yet, or cleaned up). */
  open(path: string): Promise<ReadableStream<Uint8Array> | null>;
  /** Deletes the waiting upload. */
  discard(path: string): Promise<void>;
  /**
   * Takes the word that the upload at path is done, once only while its ticket lasts. False when it
   * has been taken already.
   */
  claim(path: string): Promise<boolean>;
  /** Gives the word back, when nothing was uploaded yet and it may be said again. */
  release(path: string): Promise<void>;
}

/**
 * What the room server hands to the shared routes. It is made for each request and takes only the
 * Request.
 */
export interface ServerBackend {
  /** The sender's IP address, as the platform gives it. `unknown` when it gives none. */
  addressOf(request: Request): string;
  /** Whether it is within the limit counted for each sender. */
  limit(request: Request, kind: LimitKind): Promise<boolean>;
  lobby: {
    /** The room list. Given userId, it adds deletable to the rooms where that person is GM. */
    list(userId?: string): Promise<RoomSummary[]>;
    find(roomKey: string, userId?: string): Promise<RoomSummary | null>;
    /** The rooms for the operator, newest first, up to MAX_ADMIN_ROOMS. */
    all(): Promise<AdminRoom[]>;
    /** The keys of the rooms with someone in them. */
    occupied(): Promise<string[]>;
    /**
     * Takes a place among the rooms kept for play over days, for a room about to be made by that account.
     * False when as many are kept as may be, in all or for that account. A place whose room is not in the
     * list KEPT_ROOM_MAKING_MS later counts no more.
     */
    keep(roomKey: string, accountKey: string, limits: KeptRoomsConfig): Promise<boolean>;
  };
  rooms: {
    create(init: RoomInit): Promise<void>;
    /** Deletes a room. Its GM can delete it; with userId null, the operator, whoever is GM. */
    remove(roomKey: string, userId: string | null): Promise<'deleted' | 'not-found' | 'not-game-master'>;
    canUpload(roomKey: string, userId: string): Promise<'ok' | 'room-not-found' | 'not-a-player'>;
    /**
     * Whether someone taking an asset out of the room is seated in it now as its GM, or as a player
     * the room's record names as the one who added it.
     */
    canDiscard(roomKey: string, userId: string, assetId: string): Promise<'ok' | 'room-not-found' | 'not-game-master'>;
    /** Connects to the room's WebSocket. The Origin and the rate limit have been checked. */
    connect(request: Request, roomKey: string): Promise<Response>;
    /** Who is in the room now, for the operator. None for a room that is not there. */
    seats(roomKey: string): Promise<Seat[]>;
    /** Has the address with that token told of the room no more (PushNotice's stop). Nothing for an unknown one. */
    stopPush(roomKey: string, token: string): Promise<void>;
    /** Closes the connections in the room that the ban covers. */
    expel(roomKey: string, ban: Ban): Promise<void>;
    /** Has the room go by what the operator now lets it use of the voice call (RoomEngine.allowVoice). */
    allowVoice(roomKey: string, voice: VoiceAllowance): Promise<void>;
    /**
     * Answers a request to the room's voice routes, whose voice token has been checked (answerVoice).
     * room-not-found when there is no room.
     */
    voice(roomKey: string, call: VoiceCall): Promise<VoiceAnswer>;
    /**
     * Whether a clip sent to SPEECH_PATH, whose voice token and form have been checked, is to be heard
     * (admitSpeech), with the room's minutes a day. room-not-found when there is no room.
     */
    admitSpeech(roomKey: string, clip: SpeechClip, minutesPerDay: number): Promise<SpeechAdmission>;
    /** What Whisper heard in a clip that was let in (speechHeard). */
    speechHeard(roomKey: string, heard: HeardSpeech): Promise<void>;
    /** Whisper failed on a clip that was let in (speechFailed). */
    speechFailed(roomKey: string): Promise<void>;
  };
  /**
   * Has Whisper hear a clip in the language given, and returns its answer (textOf reads it). Throws
   * when it fails. Asked only of a room server that transcribes.
   */
  hear(wav: Uint8Array, language: string): Promise<unknown>;
  account(accountKey: string): AccountPort;
  assets: AssetBackend;
  moderation: Moderation;
}

/** The Hono type of the shared routes. The room server sets config and backend first. */
export interface ServerEnv {
  Variables: { config: ServerConfig; backend: ServerBackend };
}
