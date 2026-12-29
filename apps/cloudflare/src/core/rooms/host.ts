import type {
  AssetUploadPolicy,
  BarredMember,
  HandheldWay,
  KeptRooms,
  PeerRole,
  TranscriptionState,
} from '../../../contracts/protocol.js';
import type { BanList, VoiceAllowance } from '../moderation/bans.js';
import type { HandheldBook } from './handheld.js';
import type { PushRoom } from './notices.js';
import type { ObjectIndex } from './object-index.js';
import type { PasswordHash } from './password.js';

/** The roles that may store an asset in a room. */
export const UPLOADER_ROLES: readonly PeerRole[] = ['gm', 'pl'];

/**
 * Whether the room knows whose the seat is: someone logged in, or a phone let in by a code. Nobody else
 * may claim its user id.
 */
export const isProven = (seat: Seat): boolean => seat.account || seat.handheld !== undefined;

/** Whether the seat is that person's, seated with one of the roles. */
export const seatedAs = (seat: Seat, userId: string, roles: readonly PeerRole[]): boolean =>
  isProven(seat) && seat.userId === userId && roles.includes(seat.role);

/**
 * What is kept for each connection, none until its hello is let in. The room server decides where it
 * is kept (the Cloudflare version keeps it with the WebSocket, so it outlasts waking from hibernation).
 */
export interface Seat {
  peerId: string;
  userId: string;
  /** The key used to tell the room list how many people are in the room. */
  roomKey: string;
  /** The role the server decided. */
  role: PeerRole;
  /**
   * The role the room keeps for someone logged in, which `role` differs from while they watch as a
   * guest. Missing for someone not logged in.
   */
  keptRole?: PeerRole;
  /**
   * Came in logged in, or as a second screen of someone logged in. The role of anyone else cannot be
   * changed: a guest, or a player let in as a phone of its own.
   */
  account: boolean;
  /** For a phone let in by a code: the code, what it is let in as, and when that ends (Unix milliseconds). */
  handheld?: { code: string; way: HandheldWay; until: number };
  /** The account (`discord:<ID>`) of someone who came in logged in. The operator's bans go by it. */
  accountKey?: string;
  /** The sender's IP address, as the room server was told it when the connection was made. */
  address?: string;
  /** When the seat came in (Unix milliseconds). */
  joinedAt: number;
  /** When the access token of someone who came in logged in runs out (Unix milliseconds). A new token extends it. */
  expiresAt?: number;
  /**
   * When the person last used the page, as the seat told it (Unix milliseconds). active brings it up
   * to now. A seat left at it for IDLE_MS is closed.
   */
  activeAt: number;
  /** The server closed it (refused it, or it was replaced by a new connection with the same peer id). */
  closed?: boolean;
}

/** What is needed about the room to make a seat. */
export interface RoomFacts {
  roomKey: string;
  /** Null for a room without a password. */
  password: PasswordHash | null;
}

/** The events written to the room's log. */
export type RoomEvent = 'join' | 'leave' | 'refuse' | 'flush' | 'roll' | 'delete';

/**
 * The role of each person who has come in logged in. It is read and written synchronously, so that no
 * other message cuts in between checking and writing.
 */
export interface RoleBook {
  /** The role remembered, or null for someone who has never come in. */
  roleOf(userId: string): PeerRole | null;
  /** Remembers the role of someone taking a seat for the first time. */
  add(userId: string, role: PeerRole): void;
  /** Changes a role, and ends any watching, as the change is the GM's say on it. */
  set(userId: string, role: PeerRole): void;
  /** How many GMs there are (counting those not in a seat now). */
  gameMasterCount(): number;
  /**
   * Whether someone has stepped out to watch as a guest. Their role stays as it was, for them to come
   * back to, and counts as ever among the GMs.
   */
  isWatching(userId: string): boolean;
  /** Starts or stops someone watching. */
  setWatching(userId: string, watching: boolean): void;
}

/**
 * Those the room's GMs keep from coming back into it, kept with the room and gone with it. Read and
 * written synchronously, as RoleBook is. How many are kept is for RoomEngine to hold to.
 */
export interface BarredBook {
  has(userId: string): boolean;
  /** Whether someone is kept out under that mark of their account (roomBarMark). */
  hasMark(mark: string): boolean;
  /** Everyone kept out, the oldest first. The marks stay in the book: nobody is told of them. */
  list(): BarredMember[];
  /** Adds someone not kept out yet, as the newest, with the mark of their account where there is one. */
  add(member: BarredMember, mark: string | null): void;
  remove(userId: string): void;
}

/** The voice call of a room server that carries one. */
export interface VoiceRoom {
  /** The room's transcription. Null where this room server cannot transcribe. */
  transcription(): RoomTranscription | null;
  /** The seat has become a guest: the tracks it pushed are closed. It goes on hearing the call. */
  silence(peerId: string): void;
  /**
   * The seat has left (or was sent away), or the room was deleted: the tracks it pushed are closed, and
   * its sessions stop hearing the call.
   */
  hangUp(peerId: string): void;
}

/** The transcription of a room, on a room server that can transcribe. */
export interface RoomTranscription {
  /** The transcription as it stands. */
  state(): TranscriptionState;
  /** Whether the room has used up its minutes of transcription for the day (UTC). */
  spent(): boolean;
  /** Keeps the transcription as changed. */
  set(state: TranscriptionState): void;
}

/** The store for the room's objects. flush returns how many it wrote (used for the log). */
export interface RoomStore extends ObjectIndex {
  flush(): number;
}

/**
 * What the room server hands RoomEngine: connections, seats, the room's row, roles, those kept out, the
 * store, the clock, the room list and the log.
 * C stands for a connection (a WebSocket in the Cloudflare version).
 */
export interface RoomHost<C extends object> {
  /** Every connection taken in, including those before their hello and those closing. */
  connections(): readonly C[];
  seatOf(conn: C): Seat | null;
  setSeat(conn: C, seat: Seat): void;
  /**
   * The sender's IP address, as the room server was told it when the connection was made, which goes
   * on the seat so that the operator's bans can find it. Kept with the connection, where it outlasts
   * the room sleeping before the hello comes.
   */
  addressOf(conn: C): string | undefined;
  /**
   * When a ping on the connection was last answered without the room hearing of it (Unix
   * milliseconds), or null when none has been. The Cloudflare version answers pings without waking
   * the room, and the Vercel version answers the pings of a socket held where the room is.
   */
  pingedAt(conn: C): number | null;
  /** Sends a frame. Does nothing when the connection is closing and cannot send. */
  send(conn: C, frame: Uint8Array): void;
  /** Closes the connection. Does nothing when it is already closed. */
  close(conn: C, code: number, reason: string): void;
  /** The room, or null when it has not been made or is being deleted. */
  room(): RoomFacts | null;
  /** Whether the room is being deleted right now. */
  wiping(): boolean;
  store(): RoomStore;
  readonly roles: RoleBook;
  readonly barred: BarredBook;
  readonly handhelds: HandheldBook;
  /** The key that checks and makes tokens, or null when login is not set up. */
  sessionSecret(): string | null;
  /** How assets are put, told in welcome. Null when a single PUT can put each kind up to its limit. */
  assetUploadPolicy(): AssetUploadPolicy | null;
  /** For a room kept for play over days, how long it stays, told in welcome. Null for any other. */
  kept(): KeptRooms | null;
  /**
   * How people are told of the room while their page is closed: only in one kept for play over days, on a
   * room server given the keys to send notices with. Asked with every line said, so it is held ready.
   */
  push(): PushRoom | null;
  /**
   * When something is next to be told that way (Unix milliseconds), whether or not anyone is in the room
   * then, or null when nothing is. RoomEngine's tellDue is to be called then.
   */
  tellAt(at: number | null): void;
  /** Someone came in. A check comes by nextCheckAt. */
  occupied(nextCheckAt: number): void;
  /**
   * The next check moved, as when a seat's token was renewed. Without it, the check set for the old
   * expiry comes anyway and finds nothing to do.
   */
  recheckAt(at: number): void;
  /** Nobody is left. The retention period counts from here. */
  emptied(): void;
  /** Updates the head count and the GMs in the room list. */
  lobbyChanged(roomKey: string): void;
  /** Settles once the room list has been told of every change so far (lobbyChanged). Never fails. */
  listed(): Promise<void>;
  /**
   * The operator's bans as they stand, which a hello is checked against. A room server that asks its
   * store for them gives a promise, which never fails: when they cannot be read, it gives those read
   * last.
   */
  bans(): BanList | Promise<BanList>;
  record(event: RoomEvent, detail: string, value: number): void;
  /**
   * The voice call, or null when the room server carries none. It is the call whatever the operator
   * allows: RoomEngine goes by voiceAllowance.
   */
  voice(): VoiceRoom | null;
  /**
   * What the operator lets the room use of the voice call, as the room last heard it (with a hello, or
   * from the dashboard). Everything, in a room that has heard nothing.
   */
  voiceAllowance(): VoiceAllowance;
  /** Keeps what the operator lets the room use of the voice call, as just heard. */
  setVoiceAllowance(allowance: VoiceAllowance): void;
  /** Work that goes on until it is done, even after returning. */
  defer(work: Promise<unknown>): void;
}
