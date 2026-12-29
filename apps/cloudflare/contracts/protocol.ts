/**
 * The protocol between a room in the server version (RoomDurableObject in apps/cloudflare) and
 * Udonarium Axe.
 *
 * The server side owns this file, and the client uses a copy of the same content. It is not published
 * to npm. The tests on both sides read the same JSON in fixtures/ and make sure their verdicts do not
 * differ.
 *
 * A WebSocket frame is binary, and holds one of the envelopes below (ClientMessage and ServerMessage)
 * in MessagePack. The whole frame may be gzipped (it is taken as gzip when it starts with 1f 8b).
 * A text frame is used only to check that the connection is alive (`ping` is answered with `pong`).
 */

/**
 * Raised when an envelope changes shape, or when what the server shows or lets be written changes.
 * The server refuses a hello of another version with protocol-mismatch.
 */
export const PROTOCOL_VERSION = 12;

/**
 * The room server's own peer id. It has a shape that cannot clash with a client's id.
 * A client treats this peer as present alongside the other members, and trades catalogs with this
 * peer only.
 */
export const AUTHORITY_PEER_ID = '@authority';

/** The check that the connection is alive. Sent in a text frame, it gets PONG back without waking the server. */
export const PING = 'ping';
export const PONG = 'pong';

/** The longest room name (in characters). Kept the same as the client's input field. */
export const MAX_ROOM_NAME_LENGTH = 255;
/** The longest room password (in characters). */
export const MAX_PASSWORD_LENGTH = 64;
/** How many people can be in one room at once. */
export const MAX_MEMBERS = 32;

/** An event between clients. Except for the ones the server reads, its contents are passed on as they are. */
export interface EventContext {
  eventName: string;
  data: unknown;
  /** The sender's peer id. The server overwrites it with the peer id of the connection it came on. */
  sendFrom: string;
}

/**
 * The role in a room. The server decides it, and the server also overwrites the role on PeerCursor.
 *
 * - gm: whoever made the room, and whoever a GM made gm
 * - pl: whoever came in logged in (unless an invite link or a GM changed it), and a phone let in as a
 *   seat of its own by a GM's code (HandheldRequest)
 * - guest: whoever came in without logging in, as a guest. They can write only their own cursor and
 *   lines in the tabs that guests may also speak in, or that name them among their readers
 */
export const PEER_ROLES = ['gm', 'pl', 'guest'] as const;
export type PeerRole = (typeof PEER_ROLES)[number];

/**
 * How the user id of someone logged in begins. The server makes it by putting a UUID after `acct_`.
 * A guest (a hello without a token) cannot claim a userId that begins with this (it is refused with
 * unauthorized). That is because visibility follows the user id, so claiming the user id of someone
 * else, which shows on their cursor, would let one see that person's hand and whispers.
 */
export const ACCOUNT_USER_ID_PREFIX = 'acct_';

/**
 * The shape of the peer id Axe joins a room with: the digest of the user id (6 characters), the room
 * id (3 characters), the digest of the room name (8 characters), `-`, and the digest of the password
 * (7 characters when there is a password).
 * A peer id of this shape is not accepted unless the leading digest is that of the user id it claims.
 */
export const ROOM_PEER_ID_PATTERN = /^(\w{6})\w{3}\w{8}-(?:\w{7})?$/;

/**
 * The limit on an object's majorVersion. An UPDATE with a version above this is not accepted.
 * A version goes up by 1 with each write, so one that is too big stays the same when 1 is added, and
 * nobody can change the object anymore.
 */
export const MAX_OBJECT_VERSION = 2 ** 50;

/**
 * How far one write may raise majorVersion. Something placed for the first time may go up to this
 * value. Axe adds 1 with each write, so even with writes that did not arrive, it does not reach this
 * step. Letting the version jump far would let someone raise it to the limit and make the object
 * impossible for anyone to change. minorVersion is greater than -1 and less than 1 (Axe gives it a
 * random number at least 0 and less than 1, and the server may give -0.5 to a masked form).
 */
export const MAX_VERSION_STEP = 2 ** 20;

/** The identifier of the parent that holds Axe's chat tabs together. Tabs are placed right under it. */
export const CHAT_TAB_LIST_IDENTIFIER = 'ChatTabList';

/** The length of the user id digest at the start of a peer id (the start of its SHA-256 put through toBase62). */
export const PEER_ID_USER_DIGEST_LENGTH = 6;

const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Turns bytes into the same base62 that Axe uses for peer ids. It writes them as a number in base 62,
 * and turns each leading 0 byte into one `0` (the same as base-x).
 */
export const toBase62 = (bytes: Uint8Array): string => {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let digits = '';
  while (value > 0n) {
    digits = BASE62[Number(value % 62n)] + digits;
    value /= 62n;
  }
  return '0'.repeat(zeros) + digits;
};

/** Someone in the room. */
export interface Member {
  peerId: string;
  userId: string;
  role: PeerRole;
  /** What it was let in as, where it is a phone let in by a code (HandheldRequest). */
  handheld?: HandheldWay;
}

// ---- client to server ----

/** The first thing sent after connecting. Nothing before it is accepted. */
export interface HelloMessage {
  type: 'hello';
  protocolVersion: number;
  /** A peer id of the current shape (made from the digests of the user, the room and the password). */
  peerId: string;
  userId: string;
  /** For joining a room that has a password. */
  password?: string;
  /**
   * The access token when logged in (the one from POST /v1/auth/token).
   * Without it, the sender comes in as a guest (the `guest` role). With it, userId must be the same as
   * the token's userId. Without it, userId must not begin with ACCOUNT_USER_ID_PREFIX.
   */
  accessToken?: string;
  /** The invite that came with an invite link. It sets the role of someone logged in on their first time in. */
  invite?: string;
  /**
   * How long ago the person last used the page (milliseconds), by the pointer, the keys, the wheel or
   * touch. Without it, just now. Axe sends it on every connection, so that a page left alone does not
   * count as used again each time it reconnects. A hello whose idleMs is IDLE_SECONDS or more is
   * refused with idle.
   */
  idleMs?: number;
  /**
   * For a phone let in by a code (HandheldRequest). With it, accessToken and invite are not read, and
   * the room's password is not asked for.
   */
  handheld?: HandheldPass;
}

/**
 * What a phone is let in as.
 *
 * - screen: a second screen of whoever shows the code. It is a seat of the same user id and the same
 *   role, whatever that role comes to be, so it sees and may write what they do. It makes no
 *   PeerCursor, and RoomSummary's members leaves it out (MAX_MEMBERS counts it)
 * - seat: a seat of its own, for someone who has nothing but a phone. It is a player, though not logged
 *   in, and ROLE_REQUEST does not change its role
 */
export const HANDHELD_WAYS = ['screen', 'seat'] as const;
export type HandheldWay = (typeof HANDHELD_WAYS)[number];

/** What a phone says hello with. */
export interface HandheldPass {
  /** The code it read. */
  code: string;
  /**
   * A word the phone made up by itself, 1 to MAX_HANDHELD_PASS_LENGTH characters. The first phone to
   * come by a code has the code for itself: from then on only the same pass is let in by it.
   */
  pass: string;
}

/** Sends a batch of events. With `to`, it reaches only that peer; without it, everyone but the sender. */
export interface SendMessage {
  type: 'send';
  to?: string;
  events: EventContext[];
}

/** Asks the server for its time. Used to measure how far the clocks are apart. */
export interface TimeRequest {
  type: 'time';
}

/** Asks for an invite to be made. Only a GM can make one. */
export interface InviteRequest {
  type: 'invite';
  role: PeerRole;
}

/**
 * Hands over a new access token while staying connected. A seat that came in logged in is closed with
 * unauthorized unless a new one arrives within a minute after its access token runs out. Axe sends
 * this when it changes its token.
 */
export interface AuthMessage {
  type: 'auth';
  accessToken: string;
}

/** Asks to be handed the room's asset token again, before it runs out. The answer comes as asset-token. */
export interface AssetTokenRequest {
  type: 'asset-token';
}

/**
 * Tells the server that the person used the page. Nothing comes back. Axe sends it when the page has
 * been used since it last sent one, at most once every ACTIVE_REPORT_SECONDS. A seat that sends none
 * for IDLE_SECONDS is closed with idle, so that a page left open does not keep the room and its
 * connection going.
 */
export interface ActiveMessage {
  type: 'active';
}

/**
 * Asks when the server last heard from each of the others in the room. The answer comes as seen.
 * Axe asks only while someone is looking at how the connections are doing, as each ask wakes the room.
 */
export interface SeenRequest {
  type: 'seen';
}

/**
 * A GM turns the room's transcription on or off, and chooses where its lines go and in which language
 * they are heard (TranscriptionState). Only a GM may; anyone else is answered with refused. Turning it
 * on takes `tab`, a tab right under the tab list, or the one set before; `language` stays as it was
 * when left out. Everyone in the room is told of the change with TranscriptionMessage, the GM who
 * asked included.
 */
export interface TranscriptionRequest {
  type: 'transcription';
  on: boolean;
  tab?: string;
  language?: string;
}

/**
 * Lets one phone in by a code this seat shows (as a QR code), or lets it go. Nothing comes back.
 *
 * A GM's or player's seat may show a screen code, and a GM's alone a seat code. From any other seat, that
 * of a phone let in by a code included, and past MAX_HANDHELD_CODES for one user id, the code is not kept,
 * so a phone that reads it is refused with handheld-unknown. A code nobody has read is kept for HANDHELD_CODE_SECONDS, and one that has been read
 * for HANDHELD_PASS_SECONDS from the first time. Sending a code again changes nothing about it.
 *
 * With on false, or once the code runs out, the code is good no more and whoever came in by it is closed
 * with handheld-gone. Only a seat of the user id that showed the code may let it go. The codes someone
 * showed, and the one they came in by, also go when a GM has them leave the room (EXPEL_REQUEST).
 *
 * A phone let in by a screen code is let in whether or not whoever showed it is in the room. It says hello
 * with their user id (another is refused with handheld-unknown), and without a token even where that
 * user id begins with ACCOUNT_USER_ID_PREFIX. One let in by a seat code may say hello with any user id of a
 * guest, which nobody but that phone may then claim (unauthorized).
 *
 * The last part of a phone's peer id (the 7 characters at the end of ROOM_PEER_ID_PATTERN, empty for
 * other seats) is a digest of its code, since the rest is the same for every seat of one user id. The
 * server does not check what it is a digest of. A phone that claims the peer id of a seat that did not come
 * in by its code is refused with bad-message.
 */
export interface HandheldRequest {
  type: 'handheld';
  /** HANDHELD_CODE. Axe makes it. */
  code: string;
  way: HandheldWay;
  /** False lets go of the code, and of the phone that came by it. */
  on: boolean;
}

/** The form of a code a phone is let in by. */
export const HANDHELD_CODE = /^[0-9A-Za-z]{16}$/;

/** The longest pass of a phone (in characters). */
export const MAX_HANDHELD_PASS_LENGTH = 128;

/** How many codes one user id may have at once, those read included. */
export const MAX_HANDHELD_CODES = 20;

/** How long a code nobody has read lets a phone in (in seconds). */
export const HANDHELD_CODE_SECONDS = 15 * 60;

/** How long a code that has been read goes on letting its phone in, from the first time (in seconds). */
export const HANDHELD_PASS_SECONDS = 24 * 60 * 60;

/**
 * What someone may be told of while their page is closed.
 *
 * - turn: the turn came to a character of theirs (TURN_STATE_ALIAS), one without isNpc
 * - whisper: a whisper to them
 * - called: a line with their name in it, or that of a character of theirs, of 2 characters or more
 * - asked: a vote or a roll call that asks them began. A GM who chose it is also told of a turn past its
 *   hours (late in PushNotice)
 */
export const PUSH_KINDS = ['turn', 'whisper', 'called', 'asked'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** How someone would be told of things while their page is closed. */
export interface PushWishes {
  kinds: PushKind[];
  /**
   * The hours of their day (0 to 23) nothing is told in, from quietFrom up to quietTo. The same twice for
   * none. What happens in between is told of in one notice once they are over.
   */
  quietFrom: number;
  quietTo: number;
  /** The time zone those hours are of, by its IANA name (Asia/Tokyo). An unknown one counts as UTC. */
  zone: string;
  /** Whether what was said is told too. */
  words: boolean;
}

/**
 * Has the browser at an address told of the room while the person's page is closed, or no more. Only
 * where welcome has push. Nothing comes back.
 *
 * Someone is told only while no seat of theirs is in the room, of what they could see there, and at most
 * MAX_PUSHES_PER_HOUR times an hour: the rest is counted, and told of in one notice in the next hour. One
 * person may have MAX_PUSH_ADDRESSES addresses in a room, and the oldest go past that. An address goes
 * with keys null, with a POST to the notice's stop, when its push service says it is gone, when the person
 * is made to leave the room or banned, and with the room.
 */
export interface PushRequest {
  type: 'push';
  /** Where the browser's push service takes notices for it: https, up to MAX_PUSH_ENDPOINT_LENGTH characters. */
  endpoint: string;
  /** The keys of the browser's subscription, in base64url. Null to be told there no more. */
  keys: { p256dh: string; auth: string } | null;
  /** Left out only with keys null. */
  wishes?: PushWishes;
}

/** The longest address of a push service (in characters). */
export const MAX_PUSH_ENDPOINT_LENGTH = 2048;

/** How many addresses one person may be told at in one room. */
export const MAX_PUSH_ADDRESSES = 5;

/** How many notices one room sends one person in an hour. */
export const MAX_PUSHES_PER_HOUR = 10;

/** The longest words of a line in a notice (in characters). Longer ones are cut. */
export const MAX_PUSH_WORDS_LENGTH = 80;

/** What a notice tells of: one of PUSH_KINDS, or late, a turn past its hours (turnHours), told to GMs alone. */
export type PushNoticeKind = PushKind | 'late';

/**
 * What a browser is sent (Web Push), as the JSON it decrypts. When several things are told of in one
 * notice, it is the latest of them.
 */
export interface PushNotice {
  kind: PushNoticeKind;
  /** The room's key. */
  room: string;
  roomName: string;
  /**
   * Who or what it is of: the speaker of a line, the name of the character whose turn it is, or the title
   * of the vote. Missing where the character's name is hidden.
   */
  by?: string;
  /** What was said, where the wishes have words. */
  words?: string;
  /** How many other things it tells of, where there are any. */
  more?: number;
  /** A POST to this URL, without a body or a token, has this address told of the room no more (204). */
  stop: string;
}

export type ClientMessage =
  | HelloMessage
  | SendMessage
  | TimeRequest
  | InviteRequest
  | AuthMessage
  | AssetTokenRequest
  | ActiveMessage
  | SeenRequest
  | TranscriptionRequest
  | HandheldRequest
  | PushRequest;

// ---- server to client ----

/** The answer to a hello that is let in. The server's catalog comes right after it. */
export interface WelcomeMessage {
  type: 'welcome';
  protocolVersion: number;
  /** The peer id that was accepted. */
  peerId: string;
  /** The server's own peer id. Use this value rather than guessing it from the shape of peer ids. */
  authorityPeerId: string;
  /** This client's role, as the server decided it. Its own PeerCursor's role is set to this. */
  role: PeerRole;
  /**
   * The role the room keeps for someone logged in, which `role` differs from while they watch as a
   * guest: the role they come back to with a ROLE_REQUEST for themselves. Missing for someone not
   * logged in, who has nothing to switch between.
   */
  keptRole?: PeerRole;
  /** Who is in the room now. Neither the one who connected nor the server is included. */
  members: Member[];
  /** The server's time (Unix milliseconds). */
  serverTime: number;
  /**
   * The token for reading and writing this room's assets (/v1/rooms/:roomKey/assets/:sha256).
   * It goes in Authorization: Bearer. Any role may read, and only a GM or a player may put assets.
   */
  assetToken: string;
  /** When assetToken stops working (Unix milliseconds). Ask for it again with asset-token before then. */
  assetTokenExpiresAt: number;
  /**
   * How assets are put. Without it, an asset can be put with a single PUT up to the limit for its kind
   * (2MiB for pictures and 10MiB for sounds, the same sizes Axe can load).
   * A client ignores fields it does not know.
   */
  assetUpload?: AssetUploadPolicy;
  /**
   * The voice call, on a room server that carries one (one with the Realtime SFU's app set). Missing
   * where there is none, or while the operator has stopped it (VoiceMessage): Axe then shows no call.
   */
  voice?: VoiceWelcome;
  /** For a room kept for play over days (CreateRoomRequest's kept): how long it stays. Missing for any other. */
  kept?: KeptRooms;
  /**
   * The key a browser subscribes with to be told of the room while its page is closed (PushRequest). Only
   * for a seat logged in, or a second screen of one, in a room kept for play over days, on a room server
   * given the keys to send notices with.
   */
  push?: PushOffer;
}

/** How long a room kept for play over days stays once the last person has left. Counted afresh each time someone comes in. */
export interface KeptRooms {
  days: number;
}

/** How a browser is subscribed to a room server's notices. */
export interface PushOffer {
  /** The room server's public key (VAPID), in base64url. */
  key: string;
}

/**
 * How assets are put on the room server. A room server with a limit on the body of a single request
 * (the Vercel version) tells it in welcome.
 */
export interface AssetUploadPolicy {
  /** The limit on the bytes a single PUT takes. Anything bigger cannot be put with a PUT. */
  maxPutBytes: number;
  /**
   * Whether something bigger than maxPutBytes can be uploaded straight to the store. If it can, get
   * where to upload it from POST …/uploads, upload it, and report it with POST …/uploads/complete. If
   * it cannot, anything bigger cannot be put.
   */
  directUpload: boolean;
}

/** Someone came into the room. */
export interface JoinMessage {
  type: 'join';
  member: Member;
}

/** Someone left the room (their connection was lost). */
export interface LeaveMessage {
  type: 'leave';
  peerId: string;
}

/**
 * A batch of events. `from` is the sender's peer id, and AUTHORITY_PEER_ID when it is the server
 * itself.
 * The server may also slip its own events into someone else's batch (such as putting in and taking
 * out things whose visibility changed).
 * Tell who an event is from by each event's sendFrom, not by the batch's `from`.
 */
export interface DataMessage {
  type: 'data';
  from: string;
  events: EventContext[];
}

export interface TimeMessage {
  type: 'time';
  serverTime: number;
}

/**
 * An invite. `invite` goes in the invite link. When someone who is not a GM asked, invite and
 * expiresAt are null.
 * An invite decides the role of someone logged in who has not been in this room yet (someone who has
 * keeps their current role).
 */
export interface InviteMessage {
  type: 'invite';
  role: PeerRole;
  invite: string | null;
  /** When the invite stops working (Unix milliseconds). */
  expiresAt: number | null;
}

/**
 * A new asset token for the room. It comes after asking with asset-token, and when the role changes.
 * It takes the place of the current token.
 */
export interface AssetTokenMessage {
  type: 'asset-token';
  assetToken: string;
  /** Unix milliseconds. */
  expiresAt: number;
  /**
   * The role now. A token that comes when the role changes is for the new role, so Axe learns its own
   * role again from this (for example, when it becomes a GM or a player, it uploads the pictures and
   * sounds it has to the room).
   */
  role: PeerRole;
  /** The role the room keeps for someone logged in, as in welcome. */
  keptRole?: PeerRole;
  /**
   * A new key to the voice routes, for the role now, on a room server that carries the voice call. It
   * takes the place of the one from welcome or the last asset-token. Missing while the operator has
   * stopped the call: whether the call is shown goes by welcome and VoiceMessage alone.
   */
  voice?: VoiceToken;
}

/** When the server last heard from someone in the room. */
export interface MemberSeen {
  peerId: string;
  /**
   * When anything last came from them, a ping included (Unix milliseconds, by the server's clock).
   * Each seat pings at least every 25 seconds, so a time older than that tells of a link in trouble.
   */
  heardAt: number;
}

/**
 * The answer to seen: when the server last heard from each of the others in the room, the one who
 * asked and the server left out, as in welcome.
 */
export interface SeenMessage {
  type: 'seen';
  /** The server's time as it answered (Unix milliseconds), so that each heardAt can be told as a while ago. */
  serverTime: number;
  members: MemberSeen[];
}

/**
 * Why a connection is closed. The server sends this, then closes with the same code as the reason.
 * When each one happens is in fixtures/errors.json.
 *
 * - protocol-mismatch: the hello's version differs from the server's
 * - room-not-found: there is no room (it has not been made, or it was deleted after its retention
 *   period)
 * - room-full: the room has reached MAX_MEMBERS people
 * - wrong-password: the password is wrong
 * - hello-required: the first message is not a hello
 * - bad-message: a message that cannot be read was sent
 * - too-many-messages: too much was sent in a short time
 * - replaced: someone made a new connection with the same peer id, so this one is closed. Do not
 *   reconnect
 * - unauthorized: the access token is invalid or expired, or userId differs from the token's. Refresh
 *   the token and reconnect.
 *   Also when, after connecting, no new token (auth) arrives within a minute after the token runs out.
 *   Also when someone claims the user id of someone logged in (one that begins with
 *   ACCOUNT_USER_ID_PREFIX) without a token
 * - banned: the operator of the room server banned the sender or the account, at the hello or
 *   while in the room. Do not reconnect
 * - expelled: a GM had the person leave the room (EXPEL_REQUEST), or, at the hello, keeps them from
 *   coming back (BARRED_MEMBERS). It is of this room alone, unlike banned. Do not reconnect
 * - room-deleted: the room's GM, or the operator of the room server, deleted the room. The room is
 *   gone, so do not reconnect
 * - idle: no active came for IDLE_SECONDS (the page was left alone), or the hello's idleMs was that
 *   long. Do not reconnect on your own; reconnect once the person asks to
 * - handheld-unknown: the code a phone said hello with was not shown by anyone, has run out or was let
 *   go of, or, for a second screen, the userId is not that of whoever showed it. Do not reconnect
 * - handheld-used: another phone came by the code first. Do not reconnect
 * - handheld-gone: the code the phone came in by was let go of, or ran out, while it was in the room, or
 *   the phone came in by it again under another user id. Do not reconnect
 */
export const ERROR_CODES = [
  'protocol-mismatch',
  'room-not-found',
  'room-full',
  'wrong-password',
  'hello-required',
  'bad-message',
  'too-many-messages',
  'replaced',
  'unauthorized',
  'banned',
  'expelled',
  'room-deleted',
  'idle',
  'handheld-unknown',
  'handheld-used',
  'handheld-gone',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorMessage {
  type: 'error';
  code: ErrorCode;
  /** The server's version. On protocol-mismatch, it tells which version to match. */
  protocolVersion: number;
}

export type ServerMessage =
  | WelcomeMessage
  | JoinMessage
  | LeaveMessage
  | DataMessage
  | TimeMessage
  | InviteMessage
  | AssetTokenMessage
  | SeenMessage
  | TranscriptionMessage
  | VoiceMessage
  | ErrorMessage;

/** The WebSocket close code the server closes with. */
export const CLOSE_CODE = 4000;

/**
 * The close code for asking a client to reconnect on another connection (Service Restart). No error
 * is sent. The reason is rotate, for closing every few minutes on a platform that cannot hold a
 * connection for long, or moved, when the instance in charge of the room has changed.
 * The client reconnects at once, without showing the others that it left and came back.
 */
export const COME_BACK_CODE = 1012;
export const COME_BACK_REASONS = ['rotate', 'moved'] as const;

// ---- the voice call ----

/**
 * The key to the room's voice routes (VOICE_PATH), which a room server that carries the voice call
 * hands out. It goes in Authorization: Bearer on every request to them, and names the room, the seat
 * (its peer id and user id) and its role. It runs out VOICE_TOKEN_SECONDS after it was made. A new one
 * comes with every asset-token, whether asked for or sent on a change of role, so Axe swaps it in
 * when it swaps the asset token.
 */
export interface VoiceToken {
  token: string;
  /** When token stops working (Unix milliseconds). */
  expiresAt: number;
}

/** The voice call in welcome. */
export interface VoiceWelcome extends VoiceToken {
  /**
   * The room's transcription. Missing where this room server does not transcribe (it is given no
   * minutes a day for it, or, on the Vercel version, no Workers AI keys), or while the operator has
   * stopped it: Axe then shows no transcription.
   */
  transcription?: TranscriptionState;
}

/**
 * The voice call as it now stands, after the operator allowed or stopped the call or its
 * transcription from the dashboard. It goes to everyone in the room, each with a key of their own,
 * and to a room the news did not reach, when someone next comes in. voice is as in welcome.
 *
 * - Missing: the call is stopped. The room server has closed the tracks of the room's seats and
 *   stopped their sessions hearing the call, so Axe leaves the call and shows none
 * - Without transcription: the transcription is stopped, and turned off where it was on. Axe stops
 *   sending speech and shows no transcription
 * - With both: what was stopped is allowed again, and Axe takes it as it takes welcome's voice (the
 *   transcription comes off)
 *
 * Stopping the call stops its transcription too.
 */
export interface VoiceMessage {
  type: 'voice';
  voice?: VoiceWelcome;
}

/**
 * The room's transcription, which only a GM changes (TranscriptionRequest). While it is on, the Axe of
 * each GM and player in the call sends what its microphone says to SPEECH_PATH, and the room server
 * writes it as lines in `tab`.
 */
export interface TranscriptionState {
  on: boolean;
  /** The tab the lines go in, right under the tab list. Empty until a GM first chooses one. */
  tab: string;
  /** The language the speech is heard in: the ISO 639-1 code Whisper takes (TRANSCRIPTION_LANGUAGE). */
  language: string;
}

/** The language of a room whose GM has not chosen one. */
export const DEFAULT_TRANSCRIPTION_LANGUAGE = 'ja';

/** The form of a language a TranscriptionRequest may name (the codes Whisper takes: ja, en, haw, …). */
export const TRANSCRIPTION_LANGUAGE = /^[a-z]{2,3}$/;

/**
 * Why a TranscriptionRequest was not done. The answer goes to the one who asked alone.
 *
 * - not-game-master: whoever asked is not a GM
 * - invalid: turning it on, the tab is not one right under the tab list, or there is no tab to turn
 *   it on with. Turning it off is not refused for its tab: one that is not right under the tab list
 *   is left as it was. A request with an empty tab, or a language not of the form
 *   TRANSCRIPTION_LANGUAGE, is a bad message (bad-message), as in fixtures/messages.json
 * - unavailable: this room server cannot transcribe, or the operator has stopped the transcription
 * - limit: the room has used up its minutes of transcription for the day (UTC)
 */
export const TRANSCRIPTION_REFUSALS = ['not-game-master', 'invalid', 'unavailable', 'limit'] as const;
export type TranscriptionRefusal = (typeof TRANSCRIPTION_REFUSALS)[number];

/**
 * Why the room server turned transcription off by itself.
 *
 * - limit: the room used up its minutes of transcription for the day (UTC)
 * - tab-gone: the tab the lines go in was deleted, or moved from under the tab list
 * - failed: speech could not be turned into text several times in a row (as when the Workers AI free
 *   allowance for the day has run out on the Free plan)
 */
export const TRANSCRIPTION_STOPS = ['limit', 'tab-gone', 'failed'] as const;
export type TranscriptionStop = (typeof TRANSCRIPTION_STOPS)[number];

/**
 * The room's transcription as it now stands. It goes to everyone in the room when it changes, and to
 * the one who asked alone when a TranscriptionRequest is refused (with refused, the state left as it
 * was).
 */
export interface TranscriptionMessage extends TranscriptionState {
  type: 'transcription';
  /** The peer id of the GM who changed it. Missing when the room server changed it, or refused a change. */
  by?: string;
  /** Why the room server turned it off by itself. */
  stopped?: TranscriptionStop;
  /** Why the change asked for was not done. */
  refused?: TranscriptionRefusal;
}

/**
 * The field in attributes of a line the room server wrote from the voice call: the peer id of the
 * seat that said it. Only the server sets it. It is taken off the lines clients make, and a rewrite
 * of such a line keeps it as it was stored.
 *
 * The line is a chat line in the tab of TranscriptionState, right under the tab list. Its value is
 * what was said, and its attributes are those of a line the seat typed: from (the seat's user id),
 * name and imageIdentifier (the seat's PeerCursor name and picture, or those of the character its
 * voiceSpeakAs names, as they stand when the line is written), senderRole (the seat's role), an empty
 * tag and to, and timestamp, the endedAt its clip was sent with (SPEECH_PATH). Lines go out as their
 * clips are heard, which can differ from the order the speech ended: sort them by timestamp.
 */
export const TRANSCRIPTION_FIELD = 'transcription';

/**
 * The value of a seat's PeerCursor voiceSpeakAs under which its lines are written with its own name
 * (the PeerCursor's name and imageIdentifier). Any other value is the identifier of the character
 * the lines are written under, with the name and picture of its common/name and image/imageIdentifier
 * data elements. A character that is not there, or that the seat cannot fully see, counts as name.
 */
export const SPEAK_AS_NAME = 'name';

/**
 * The room's voice routes, under /v1/rooms/:roomKey/. Give partytracks
 * `<room server>/v1/rooms/<roomKey>/voice` as its prefix, and the voice token in its headers
 * (Authorization: Bearer). They are the Realtime SFU's routes below /apps/<appId>/, which the room
 * server passes on after checking them, with the SFU's answers:
 *
 * - POST sessions/new
 * - POST sessions/:sessionId/tracks/new
 * - PUT sessions/:sessionId/renegotiate
 * - PUT sessions/:sessionId/tracks/update
 * - PUT sessions/:sessionId/tracks/close
 *
 * The session is the seat's from sessions/new on, and every route but sessions/new takes only a
 * session of the seat's own. A guest cannot push (tracks/new with location local), and a pull
 * (location remote) takes only the sessions of seats in the room now. Query strings are not passed
 * on.
 *
 * GET generate-ice-servers answers IceServersResponse. partytracks asks for it without the voice
 * token, so Axe asks for it itself and gives the answer to partytracks as iceServers.
 *
 * While the operator has stopped the call (VoiceMessage), each of them answers 503 voice-unavailable.
 */
export const VOICE_PATH = 'voice';

/**
 * The route a GM's or player's Axe sends its speech to while the room's transcription is on, under
 * /v1/rooms/:roomKey/: POST, with the voice token in Authorization: Bearer, Content-Type audio/wav and
 * one clip as the body. A clip is one stretch of speech from the seat's own microphone, unchanged by
 * any voice effect: a WAV file of PCM (format 1), mono, SPEECH_SAMPLE_RATE Hz, 16-bit little-endian,
 * MIN_SPEECH_CLIP_MS to MAX_SPEECH_CLIP_MS long and at most MAX_SPEECH_BODY_BYTES in all. The room
 * server reads its chunks, so chunks besides fmt and data are passed over. The room's minutes a day are
 * counted from the length of the clip.
 *
 * The query parameter SPEECH_ENDED_AT (optional) says when the speech ended, by the server's clock
 * (Unix milliseconds). The server holds it to no earlier than SPEECH_ENDED_AT_SLACK_MS before the clip
 * came and no later than when it came, and takes when it came where it is missing or not a number. It
 * becomes the timestamp of the line (TRANSCRIPTION_FIELD). The name the line goes under is read from
 * the seat's PeerCursor when it is written.
 *
 * The answer is 204 once the clip is heard, whether a line was written or nothing was said in it. Clips
 * may be sent while others are being heard. A refusal has the body of VoiceRefusal:
 *
 * - 401 voice-token-required: the token is missing, has run out or is another room's
 * - 403 not-seated: the seat the token names is not in the room, held by that person
 * - 403 not-a-player: the seat is a guest's
 * - 409 transcription-off: the room's transcription is off
 * - 429 transcription-limit: the room has used up its minutes for the day (UTC). The server also turns
 *   the transcription off, with stopped limit
 * - 429 rate-limited: too many requests from the sender
 * - 400 invalid-audio: the body is not a clip of the form above, or is too short or too long
 * - 502 transcription-failed: the speech could not be turned into text. After a few in a row, the
 *   server turns the transcription off, with stopped failed
 * - 503 transcription-unavailable: this room server does not transcribe, or the operator has stopped the
 *   transcription (the call stopping stops it too). For a short while after it is stopped, an instance
 *   that has not yet heard answers 409 transcription-off instead
 */
export const SPEECH_PATH = 'voice/speech';

/** The query parameter of SPEECH_PATH that says when the speech ended. */
export const SPEECH_ENDED_AT = 'endedAt';

/** How long before a clip came its speech may say it ended (milliseconds). */
export const SPEECH_ENDED_AT_SLACK_MS = 60_000;

/** The rate of a clip's samples (Hz). */
export const SPEECH_SAMPLE_RATE = 16_000;

/** The shortest clip SPEECH_PATH takes (milliseconds). */
export const MIN_SPEECH_CLIP_MS = 500;

/** The longest clip SPEECH_PATH takes (milliseconds). */
export const MAX_SPEECH_CLIP_MS = 30_000;

/** The largest body SPEECH_PATH takes (bytes): a clip of MAX_SPEECH_CLIP_MS fits well within it. */
export const MAX_SPEECH_BODY_BYTES = 1024 * 1024;

/** An ICE server, as RTCPeerConnection takes it. */
export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/**
 * The answer to GET …/voice/generate-ice-servers: STUN, and TURN where the room server has a TURN
 * key. The TURN credentials last a day.
 */
export interface IceServersResponse {
  iceServers: IceServer[];
}

/**
 * How the voice routes refuse a request: with errorCode and errorDescription, as the Realtime SFU
 * answers and partytracks reads, and with error, as the room server's other routes answer. The codes
 * are those of the room server's API (docs/reference/server-api.md).
 */
export interface VoiceRefusal {
  error: string;
  errorCode: string;
  errorDescription: string;
}

// ---- HTTP ----

/** The body of POST /v1/rooms. */
export interface CreateRoomRequest {
  name: string;
  password?: string;
  /**
   * Has the room kept for play over days (KeptRooms). Refused with 409 kept-rooms-full where the room
   * server keeps as many as it may, in all or for whoever makes the room, and where it keeps none
   * (AuthConfigResponse without keptRooms).
   */
  kept?: true;
}

/** The answer to POST /v1/rooms (201). */
export interface CreateRoomResponse {
  /** The room's key. Used to join with GET /v1/rooms/:roomKey/ws, and in invite links. */
  roomKey: string;
  /** The 3-character id that is shown. */
  roomId: string;
}

/** One row of GET /v1/rooms. */
export interface RoomSummary {
  roomKey: string;
  roomId: string;
  name: string;
  hasPassword: boolean;
  /** How many people are in it now. The second screens of those in it (HandheldWay) are left out. */
  members: number;
  /** True for a room kept for play over days (missing otherwise). */
  kept?: true;
  /**
   * True when whoever got the list with an access token is a GM of this room (missing otherwise).
   * A room that can be deleted with DELETE /v1/rooms/:roomKey.
   */
  deletable?: boolean;
}

export interface RoomListResponse {
  rooms: RoomSummary[];
}

/** The answer to GET /v1/rooms/:roomKey. An old room that is not on the list can also be looked up by its key. */
export interface RoomResponse {
  room: RoomSummary;
}

/**
 * A header that may be sent with PUT /v1/rooms/:roomKey/assets/:sha256. It holds the asset's name (the
 * file name) run through encodeURIComponent. Besides coming back in the list from
 * GET /v1/rooms/:roomKey/assets, it also comes with the answers to HEAD and GET in the same header (a
 * page can read it, through Access-Control-Expose-Headers).
 */
export const ASSET_NAME_HEADER = 'X-Asset-Name';
/** The longest asset name (in characters). A longer one is cut short. */
export const MAX_ASSET_NAME_LENGTH = 255;

/** One asset stored in the room. */
export interface RoomAsset {
  /** The SHA-256 of its contents (lowercase hex). */
  id: string;
  /** The type of its contents (image/png, audio/ogg and so on). */
  type: string;
  size: number;
  /** The name given by whoever put it. Empty when there is none. */
  name: string;
}

/**
 * The answer to GET /v1/rooms/:roomKey/assets: every asset stored in that room. Asked with the room's
 * asset token.
 * Used on joining a room, to fetch pictures and sounds that are in no one's catalog but are still in
 * the room.
 */
export interface RoomAssetListResponse {
  assets: RoomAsset[];
}

/** What a report to the room server's operator is about: a picture or sound in the room, or the room. */
export const REPORT_TARGETS = ['asset', 'room'] as const;
export type ReportTarget = (typeof REPORT_TARGETS)[number];

/** The longest reason a report may give, in characters. */
export const MAX_REPORT_REASON_LENGTH = 500;

/**
 * The body of POST /v1/rooms/:roomKey/reports: a seat of the room (any role) tells the room server's
 * operator of something in it, with the room's asset token. The server keeps who reported along
 * with it, so that false reports can be told apart. 201 with ReportResponse; 400 invalid-request for
 * a body in the wrong form.
 */
export interface ReportRequest {
  target: ReportTarget;
  /** The SHA-256 of the picture or sound (lowercase hex), for target asset. */
  assetId?: string;
  /** Why, in the reporter's words: 1 to MAX_REPORT_REASON_LENGTH characters. */
  reason: string;
}

export interface ReportResponse {
  /** The report's id, to quote when asking about it. */
  id: string;
}

/**
 * The answer to PUT /v1/rooms/:roomKey/assets/:sha256 and POST …/uploads/complete. 201 when it was
 * stored, and 200 when it was already there.
 */
export interface AssetStoredResponse {
  id: string;
  status: 'stored' | 'exists';
}

/**
 * The body of POST /v1/rooms/:roomKey/assets/:sha256/uploads. On a room server whose welcome has an
 * assetUpload with directUpload, it asks where to upload something bigger than maxPutBytes. It is
 * asked with the room's asset token. When the asset is already stored, AssetStoredResponse (200,
 * exists) comes back instead of where to upload.
 */
export interface UploadTicketRequest {
  /** The size in bytes of the contents to upload. */
  size: number;
  /** The asset's name (the file name). A longer one is cut at MAX_ASSET_NAME_LENGTH characters. */
  name?: string;
}

/**
 * Where to upload straight to the store. Send only the contents to this URL, with this method and
 * these headers. Do not add the room's asset token (Authorization). The store checks the size, the
 * expiry and that nothing is overwritten.
 */
export interface DirectUploadTarget {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  /** Uploading no longer works after this time (Unix milliseconds). */
  expiresAt: number;
}

/** The answer to POST …/uploads (201). Upload to `upload`, then send `ticket` to POST …/uploads/complete. */
export interface UploadTicketResponse {
  ticket: string;
  upload: DirectUploadTarget;
}

/**
 * The body of POST /v1/rooms/:roomKey/assets/:sha256/uploads/complete. When told the upload is done,
 * the room server checks the contents and makes them an asset of the room. The answer is
 * AssetStoredResponse.
 */
export interface UploadCompleteRequest {
  ticket: string;
}

/** GET /v1/auth/config: the login providers. When empty, neither login nor rooms can be used on this server. */
export interface AuthConfigResponse {
  providers: 'discord'[];
  /** Where rooms can be kept for play over days: how long they stay. Missing where they cannot. */
  keptRooms?: KeptRooms;
}

/**
 * The body of POST /v1/auth/token.
 *
 * - login_code: hands over the code that came in the URL fragment (#login_code=…) on coming back
 *   from logging in, and the code_verifier that the code_challenge was made from when the login began
 * - refresh_token: before the access token runs out, trades the refresh token for a new pair.
 *   A refresh token that has been used stops working. Using the same one again makes every token in
 *   that family invalid
 */
export type TokenRequest =
  | { grant_type: 'login_code'; code: string; code_verifier: string }
  | { grant_type: 'refresh_token'; refresh_token: string };

/** Someone logged in. */
export interface Account {
  /** The user id that never changes (it begins with ACCOUNT_USER_ID_PREFIX). Use it as the hello's userId. */
  userId: string;
  name: string;
  /** The URL of the avatar picture. Null when there is none. */
  avatarUrl: string | null;
}

/** The answer to POST /v1/auth/token. */
export interface TokenResponse {
  /** Used in the WebSocket hello and in Authorization: Bearer. */
  accessToken: string;
  /** How many seconds the access token works for. */
  expiresIn: number;
  refreshToken: string;
  account: Account;
}

// ---- sync ----

/**
 * The events whose contents the server reads. Other events are passed on without reading their
 * contents.
 *
 * - UPDATE and DELETE are applied to the state the server holds, whoever they are addressed to, and
 *   then sent to everyone but the sender
 * - CATALOG, REQUEST and REQUEST_CATALOG are answered by the server when they are addressed to the
 *   server (or to no one)
 * - FORGET_DELETED also clears the server's tombstones, and is then sent to everyone
 */
export const SyncEvent = {
  UPDATE: 'UPDATE_GAME_OBJECT',
  DELETE: 'DELETE_GAME_OBJECT',
  CATALOG: 'SYNCHRONIZE_GAME_OBJECT',
  REQUEST: 'REQUEST_GAME_OBJECT',
  REQUEST_CATALOG: 'REQUEST_CATALOG',
  FORGET_DELETED: 'FORGET_DELETED_OBJECTS',
} as const;

/**
 * Events used only between a client and the server.
 *
 * - AUTHORITATIVE (from the server): data is an ObjectContext. Replace the object whatever its
 *   version, and also remove its deleted mark. Used to have a client undo a change made without
 *   permission to write it, and to hand the sender something whose contents the server fixed
 * - WITHDRAW (from the server): data is { identifier }. Take the object out locally without leaving a
 *   deleted mark. Used to have clients withdraw something made by someone without permission to
 *   write it
 * - ROLE_REQUEST (to the server): data is { peerId, role }. A GM changes the role of someone in the
 *   room. Anybody logged in may also ask it for themselves, to watch as a guest or to come back from
 *   watching to the role the room keeps for them (keptRole); watching leaves that role as it was, and
 *   lasts until they come back or a GM changes their role, however often they come in again
 * - ROLE_REJECTED (from the server): data is { peerId, role, reason }. The ROLE_REQUEST was refused
 * - ROLL_REQUEST (to the server): data is a RollRequest. The server rolls with BCDice and sends the
 *   result line to everyone
 * - ROLL_REJECTED (from the server): data is { identifier, reason }. The ROLL_REQUEST was not rolled.
 *   identifier is the identifier of the result line that was asked for
 * - EXPEL_REQUEST (to the server): data is { peerId, bar }. A GM has someone leave the room: every
 *   seat of that person is closed with expelled, and the others see them leave as anyone does. With
 *   bar, someone logged in is also kept from coming back, until a GM lets them in again. Someone not
 *   logged in is only closed, as they come back under another user id
 * - EXPEL_REJECTED (from the server): data is { peerId, reason }. The EXPEL_REQUEST was refused. It goes
 *   to the one who asked alone
 * - ADMIT_REQUEST (to the server): data is { userId }. A GM lets someone kept out come back, to the
 *   role the room keeps for them. From anyone else, and for someone not kept out, nothing is done
 * - BARRED_MEMBERS (from the server): data is { members: BarredMember[] }, everyone kept out, always
 *   the whole list, the oldest first. It goes to the GMs' seats alone: right after the catalog on
 *   coming in as a GM, on becoming one, and whenever the list changes. A seat that is no longer a GM's
 *   is sent an empty one
 *
 * When a client sends one of those that only come from the server (AUTHORITATIVE, WITHDRAW,
 * ROLE_REJECTED, ROLL_REJECTED, EXPEL_REJECTED and BARRED_MEMBERS), the server passes it on to nobody.
 */
export const AuthorityEvent = {
  AUTHORITATIVE: 'AUTHORITATIVE_OBJECT',
  WITHDRAW: 'WITHDRAW_GAME_OBJECT',
  ROLE_REQUEST: 'ROLE_REQUEST',
  ROLE_REJECTED: 'ROLE_REJECTED',
  ROLL_REQUEST: 'ROLL_REQUEST',
  ROLL_REJECTED: 'ROLL_REJECTED',
  EXPEL_REQUEST: 'EXPEL_REQUEST',
  EXPEL_REJECTED: 'EXPEL_REJECTED',
  ADMIT_REQUEST: 'ADMIT_REQUEST',
  BARRED_MEMBERS: 'BARRED_MEMBERS',
} as const;

/** The events only the server sends. Those that come from a client are not passed on. */
export const AUTHORITY_ONLY_EVENTS: readonly string[] = [
  AuthorityEvent.AUTHORITATIVE,
  AuthorityEvent.WITHDRAW,
  AuthorityEvent.ROLE_REJECTED,
  AuthorityEvent.ROLL_REJECTED,
  AuthorityEvent.EXPEL_REJECTED,
  AuthorityEvent.BARRED_MEMBERS,
];

/**
 * Events between the seats that the server passes on only from and to the seats that may send and hear
 * them. It keeps none of them, and writes none of them in its log. One that a rule below does not let
 * through reaches nobody, and nothing is said of it.
 *
 * - SAFETY_SIGNAL: { signal }, one of SAFETY_SIGNALS. From a GM or a player, to everyone but the seat
 *   that gave it. Nobody is told who gave it: its sendFrom, and the from of the batch it comes in, are
 *   AUTHORITY_PEER_ID. One user id may give one every SAFETY_SIGNAL_SECONDS
 * - SAFETY_RESUME: {}. From a GM, or from a player while no GM is in the room
 * - SAFETY_LINES_ASKED: {}. From a GM
 * - HANDOUT_BACK: { role, kept }, addressed to one seat. role is the identifier of a HANDOUT_ROLE_ALIAS.
 *   From a GM; from whoever has the role (its seat) to a GM; and from one seat to another of the same
 *   user id
 * - HANDOUT_KEPT: { role, kept }, addressed to one seat. From a GM to a GM
 * - HANDOUT_ASKED: {}, addressed to one seat. From a GM or a player
 * - HANDOUT_CHOSEN: { role }, addressed to one seat. From a player to a GM
 * - STAGE_LEFT: { step, left }. From a GM
 * - STAGE_TALK: { users }, addressed to one seat. From a player to a GM
 * - HANDHELD_HELLO: { code, pass, userId } and HANDHELD_ANSWER: { isLetIn, reason }, addressed to one
 *   seat. From any seat
 *
 * Which seat hears what is in fixtures/events.json (relays).
 */
export const SeatEvent = {
  SAFETY_SIGNAL: 'SAFETY_SIGNAL',
  SAFETY_RESUME: 'SAFETY_RESUME',
  SAFETY_LINES_ASKED: 'SAFETY_LINES_ASKED',
  HANDOUT_BACK: 'HANDOUT_BACK',
  HANDOUT_KEPT: 'HANDOUT_KEPT',
  HANDOUT_ASKED: 'HANDOUT_ASKED',
  HANDOUT_CHOSEN: 'HANDOUT_CHOSEN',
  STAGE_LEFT: 'STAGE_LEFT',
  STAGE_TALK: 'STAGE_TALK',
  HANDHELD_HELLO: 'HANDHELD_HELLO',
  HANDHELD_ANSWER: 'HANDHELD_ANSWER',
} as const;

/** What a SAFETY_SIGNAL asks of the table: to stop, to go more lightly, or to rest. */
export const SAFETY_SIGNALS = ['stop', 'soften', 'rest'] as const;
export type SafetySignal = (typeof SAFETY_SIGNALS)[number];

/** How long one user id waits between one SAFETY_SIGNAL and the next (in seconds). One sent sooner reaches nobody. */
export const SAFETY_SIGNAL_SECONDS = 30;

/**
 * Asks the server to roll dice. Axe prepares the result line (alias 'chat') in the same form as when
 * it rolls by itself, and sends it.
 * With the result of the roll, the server fills in syncData.value (the text) and dicebot, tag and
 * name in attributes, sets `from` in attributes to `System-BCDice`, originFrom to the userId of
 * whoever asked, and serverRoll to true, and sends it out as a new line.
 * Do not place it on the asker's side yet (it comes from the server).
 *
 * The line goes in a tab right under the tab list (CHAT_TAB_LIST_IDENTIFIER). Otherwise it is not
 * rolled (invalid).
 * The version goes up to MAX_VERSION_STEP. When the timestamp in attributes is 10 minutes or more
 * before the server's time, it is moved up to 10 minutes before (a later time is not moved). For the
 * place in the order, majorIndex is set to 0, and minorIndex to at least 0 and less than 1.
 * stamp, attachmentImageIdentifiers, replyTo, quoteOf and fixd are set back to their defaults, and
 * editHistory, disclosedAt, pseudoDeletedAt and afterWhisper* are removed.
 *
 * With alike, one request rolls several lines with the same dice (see RollLine). It is rolled whole
 * or not at all: when any of its lines does not pass the checks, none is rolled, and ROLL_REJECTED
 * comes for each of them with the same reason. Once rolled, a line that is not a command gets
 * ROLL_REJECTED (not-a-command) on its own, and the rest are sent out.
 */
export interface RollRequest {
  message: ObjectContext;
  /** The command to roll, with full-width characters made half-width. It may start with a repeat count (`3 2d6`). */
  command: string;
  /** The game system's id. An unknown one is rolled with DiceBot. */
  gameSystem: string;
  /**
   * The name of whoever spoke. The result's name is `<BCDice：name>` (`<Secret-BCDice：name>` for a
   * secret roll), with a full-width colon.
   */
  speaker: string;
  /**
   * The name of the targeted character, put after the text of the result. It has the form ` [name]`,
   * where the name has no line break, square bracket or `→`, and is at most
   * MAX_ROLL_TARGET_NAME_LENGTH characters. When the form is different, the server does not roll
   * (invalid in ROLL_REJECTED).
   */
  suffix?: string;
  /**
   * The same line filled in for other targets, each rolled with the dice `command` threw, in turn,
   * and said as a result line of its own: for a line aimed at several targets at once, where each
   * target's own numbers make a command of its own. At most MAX_ROLL_ALIKE.
   */
  alike?: RollLine[];
}

/**
 * One more line of a RollRequest, rolled with the dice of the lines before it, as Axe rolls a line
 * aimed at several targets at once by itself.
 *
 * Its message, command and suffix are checked and filled in as those of the request itself, and
 * gameSystem and speaker are the request's. The lines are rolled in turn, from the request's own,
 * and are said in that order. Each roll takes its turn through the dice thrown for the lines before
 * it, from the first: a die of the same sides as the one thrown at that turn shows the same face, a
 * die of other sides is thrown afresh, and a die past the end of those thrown is thrown afresh and
 * kept for the lines after it. Whether a line is secret is judged by its own command.
 */
export interface RollLine {
  message: ObjectContext;
  command: string;
  suffix?: string;
}

/**
 * The most lines a RollRequest's alike holds. A request with more is not rolled (invalid), and
 * ROLL_REJECTED comes for its own line and for the first MAX_ROLL_ALIKE of them.
 */
export const MAX_ROLL_ALIKE = 50;

/** The longest command in a ROLL_REQUEST (in characters). Axe rolls a longer line by itself. */
export const MAX_ROLL_COMMAND_LENGTH = 4000;

/** The longest name that goes in the suffix of a RollRequest (in characters). */
export const MAX_ROLL_TARGET_NAME_LENGTH = 128;

/**
 * The length (in seconds) of the window in which what one connection sends and the dice it asks for
 * are counted. Counting runs for this long from the first thing that arrives after a window ends.
 */
export const RATE_WINDOW_SECONDS = 10;

/**
 * How many rolls one connection may ask for in RATE_WINDOW_SECONDS. Any more are refused with
 * rate-limited. A request counts once, however many lines its alike holds.
 */
export const MAX_ROLLS_PER_WINDOW = 20;

/**
 * How long a seat may go without telling active (in seconds). Past it, the seat is closed with idle.
 * It is long enough for someone who only watches and listens through a long scene.
 */
export const IDLE_SECONDS = 3 * 60 * 60;

/** How often, at most, Axe sends active while the page is being used (in seconds). */
export const ACTIVE_REPORT_SECONDS = 5 * 60;

/**
 * Why a ROLL_REQUEST was not rolled.
 *
 * - invalid: the request has the wrong form (the form of the result line, the tab it goes in, the
 *   version, the form of suffix, two of its lines with the same identifier, or something too big)
 * - not-allowed: a guest tried to roll in a tab where it cannot speak
 * - rate-limited: too many were asked for in a short time (MAX_ROLLS_PER_WINDOW)
 * - busy: too many lines are waiting to be rolled in the room
 * - not-a-command: it could not be rolled as a BCDice command (one that shows nothing even when Axe
 *   rolls it by itself)
 * - failed: something failed on the server while rolling
 */
export const ROLL_REJECT_REASONS = [
  'invalid',
  'not-allowed',
  'rate-limited',
  'busy',
  'not-a-command',
  'failed',
] as const;
export type RollRejectReason = (typeof ROLL_REJECT_REASONS)[number];

/** The sender (from) of a result line that the server rolled. */
export const DICE_BOT_SENDER = 'System-BCDice';

/**
 * The field in attributes that is true only on a result line the server rolled. It is removed from
 * lines a client sends. From it, Axe can show that a result was rolled on the server.
 */
export const SERVER_ROLL_FIELD = 'serverRoll';

/**
 * Why a ROLE_REQUEST was refused.
 *
 * - not-game-master: whoever asked is not a GM, nor asking only to watch or to come back from it
 * - unknown-peer: nobody with that peerId is in the room
 * - not-logged-in: someone not logged in stays a guest
 * - last-game-master: the room would be left with no GM
 */
export const ROLE_REJECT_REASONS = ['not-game-master', 'unknown-peer', 'not-logged-in', 'last-game-master'] as const;
export type RoleRejectReason = (typeof ROLE_REJECT_REASONS)[number];

/**
 * Why an EXPEL_REQUEST was refused.
 *
 * - not-game-master: whoever asked is not a GM
 * - unknown-peer: nobody with that peerId is in the room
 * - game-master: whoever was to leave is a GM, the one who asked included. Someone the room keeps as a
 *   GM counts as one while they watch as a guest
 */
export const EXPEL_REJECT_REASONS = ['not-game-master', 'unknown-peer', 'game-master'] as const;
export type ExpelRejectReason = (typeof EXPEL_REJECT_REASONS)[number];

/** Someone a GM keeps from coming back into the room. */
export interface BarredMember {
  userId: string;
  /**
   * The name on their PeerCursor when they were kept out, cut at MAX_BARRED_NAME_LENGTH characters.
   * Empty when they had none.
   */
  name: string;
  /** When they were kept out (Unix milliseconds). */
  barredAt: number;
}

/** How many people one room keeps out. Past it, those kept out the longest are let in again. */
export const MAX_BARRED_MEMBERS = 200;

/** The longest name kept of someone kept out (in characters). */
export const MAX_BARRED_NAME_LENGTH = 255;

/**
 * What is not sent to those who must not see it, and what is sent masked. The expected results are in
 * fixtures/visibility.json.
 *
 * - Cards: to those who cannot see the face (when it is face down, they have not peeked at it, and it
 *   is not in their own hand; a GM can see it), image/front, common/name and common/text among the
 *   data elements under the card, and everything under detail, are not sent. A card in a character's
 *   hand (location.name is hand: and CHARACTER_HAND_MARK and the character's identifier) is in the
 *   hand of the character's owner: nobody's while the character has no owner or has not come
 * - Concealed things (CONCEALED_PLACE for location.name, or right under a STASH_ALIAS): to anyone but
 *   GMs and whoever owns it or anything it is under (attributes.owner, whatever the role), only the
 *   shell is sent (the view shell: syncData keeps parentIdentifier, majorIndex and minorIndex, value
 *   is empty, and attributes holds only location, with its name and 0 for x and y), and nothing under
 *   it is sent. A shell written back keeps the stored contents, taking only location.name and
 *   parentIdentifier from what is sent. Concealed by their place are characters, notes, dice, coins,
 *   decks, cards on the table, ranges, rulers and effect fields; kept in a stash are blocks, masks,
 *   floor pictures, lights, whiteboards and sounds of the table. A concealed card is shell even face
 *   up, but to the one peeking at it (attributes.owner)
 * - Notes (to those who cannot see them, when disclosureMode is gm or selected): common/title and
 *   common/text are sent with their characters turned into █ (spaces stay as they are), and
 *   everything under detail is not sent
 * - Dice with an owner: to anyone but the owner and GMs, attributes.face is sent empty, and
 *   common/name (the name) among the data elements under the dice is not sent
 * - Whispers (lines whose attributes.to is not empty): sent only to the addressees and the sender
 *   (from or originFrom). Not sent to GMs either
 * - Secret lines (lines with secret in attributes.tag): to anyone but the sender and GMs, value and
 *   MASKED_CHAT_ATTRIBUTES in attributes are sent empty
 * - Tabs: the lines in a tab are not sent to roles that plCanView and guestCanView do not let see it
 *   (SystemTab goes to everyone), but to those its readers names, whatever their role: user ids with a
 *   space between each, in attributes. Whispers and secret lines are kept from them as from anyone. The
 *   tab itself, its readers and its readerNames (the names by user id, as JSON, which the server does
 *   not read) go to everyone. Only a GM changes plCanView, guestCanView and readers
 * - Reactions (chat-reaction): not sent to anyone the line does not reach
 * - Clocks (PROGRESS_CLOCK_ALIAS) with masterOnly true in attributes: not sent to anyone but GMs. Only a
 *   GM sets masterOnly: when anyone else sends it as true, it is put to false and the rest is taken
 *
 * When visibility changes, AUTHORITATIVE_OBJECT is sent to those who can now see a thing, and
 * WITHDRAW_GAME_OBJECT to those who no longer can. Trying to write to something that cannot be seen
 * gets WITHDRAW_GAME_OBJECT back, and writing back something held in masked form returns the masked
 * parts to the stored contents. Something that cannot be seen cannot be deleted.
 * The descendants of something deleted are deleted along with it by the server, even when someone who
 * cannot see them deleted it, and DELETE is sent to those who hold them.
 */
export const MASKED_CHAT_ATTRIBUTES = [
  'dicebot',
  'stamp',
  'attachmentImageIdentifiers',
  'editHistory',
  'vnEmote',
] as const;

/**
 * The kinds of a chat line and of the tab that lines go in. Guests can speak only in tabs with
 * guestCanSpeak and in those whose readers names them.
 */
export const CHAT_MESSAGE_ALIAS = 'chat';
export const CHAT_TAB_ALIAS = 'chat-tab';

/**
 * The kind of one seat's record of the stamps put on one line (messageIdentifier, userId, userName
 * and stamps, ids with a space between each, right under syncData). Only the GM writes or deletes a
 * record of another user id. A guest makes or rewrites one of its own only while the room's
 * _guestReactions is '1', for a line that reaches it, one record for each line, with at most
 * MAX_REACTION_STAMPS stamps of at most MAX_REACTION_STAMP_LENGTH characters each. At other times
 * it may only take stamps off its own record or delete it. A stamp of the room's pictures is
 * 'image:' and the picture's identifier (the SHA-256 in hex of what was uploaded, or the path or the
 * URL of one added so), so the length leaves room for that.
 */
export const CHAT_REACTION_ALIAS = 'chat-reaction';
export const MAX_REACTION_STAMPS = 32;
export const MAX_REACTION_STAMP_LENGTH = 256;

/** The kinds of a character (a piece), of a deck, and of a table's stash. */
export const CHARACTER_ALIAS = 'character';
export const CARD_STACK_ALIAS = 'card-stack';
export const STASH_ALIAS = 'board-stash';

/**
 * The kind of a clock of progress. Of its attributes the server reads masterOnly alone; the rest (name,
 * segments, filled, color, openToPlayers, announces and order) are passed on as they come, so whether
 * players may move it (openToPlayers) is for Axe to keep.
 */
export const PROGRESS_CLOCK_ALIAS = 'progress-clock';

/** The name of the place (location.name) of something the GM has concealed. */
export const CONCEALED_PLACE = 'concealed';

/**
 * What a character's hand starts with after hand:, before the character's identifier. A user id
 * starting with it is refused at hello (bad-message), so that nobody can pass for a character's hand.
 */
export const CHARACTER_HAND_MARK = '@';

/**
 * The room's settings (the Config object) only a GM may change. Those the server reads are on only as
 * '1', and off as anything else or when missing. When anyone else writes Config with a value of these
 * other than the stored one, the stored one is put back and AUTHORITATIVE_OBJECT comes back (in a new
 * Config, they are taken out). Anyone else's delete of Config while one has a value is refused.
 *
 * - _plOwnPiecesOnly: a player may change a character's owner only from themselves, or from nobody to
 *   themselves where isNpc is not true, may not change isNpc, and may delete only a character of
 *   their own or nobody's without isNpc
 * - _guestReactions: guests may make their own CHAT_REACTION_ALIAS records
 * - _boardByMaster, _plMakesNothing, _safetySignal, _yokiLink and _extensions: kept for the GM alone, and
 *   not read otherwise
 */
export const CONFIG_IDENTIFIER = 'Config';
export const CONFIG_ALIAS = 'config';
export const PLAY_LIMIT_ATTRIBUTES = [
  '_plOwnPiecesOnly',
  '_boardByMaster',
  '_plMakesNothing',
  '_guestReactions',
  '_safetySignal',
  '_yokiLink',
  '_extensions',
] as const;

/**
 * The kinds only a GM makes, changes and deletes, and everyone is sent: a role of a scenario, and the
 * steps a session is run through by the clock. Of a role the server reads seat alone, the user id of
 * whoever has it (right under syncData), for HANDOUT_BACK. Its back is no part of it: Axe sends that from
 * seat to seat (SeatEvent), and the server never keeps it.
 */
export const HANDOUT_ROLE_ALIAS = 'handout-role';
export const STAGE_PLAN_ALIAS = 'stage-plan';

/**
 * The kind of one thing the table agreed to leave out or to pass over lightly (words and treatment, right
 * under syncData). GMs and players make them, nobody changes one once it is made, and only a GM deletes
 * one. Nobody is told who made one: the UPDATE of a new one comes from AUTHORITY_PEER_ID, in a batch of its
 * own.
 */
export const SAFETY_LINE_ALIAS = 'safety-line';

/**
 * The kinds of the dates offered for the next session, and of what one person says of them (under the
 * poll). Both are sent to everyone, and their fields are in attributes. A guest writes neither.
 *
 * - A poll's settled, the date settled on, and its starter, the user id of whoever asked, are changed only
 *   by that starter and GMs. From anyone else they are put back, and the rest is taken
 * - An answer is made, changed and deleted only by the person its userId names and GMs, and by any player
 *   while that person is not in the room. A player may so put their own user id in place of that of
 *   someone who is not in the room
 */
export const SCHEDULE_POLL_ALIAS = 'schedule-poll';
export const SCHEDULE_ANSWER_ALIAS = 'schedule-answer';

/**
 * The kinds the server reads to tell someone of their turn, and of a vote or a roll call that asks them,
 * while their page is closed (PushRequest). Anyone but a guest writes them. Their fields are right under
 * syncData.
 *
 * - Of the turn: turnStart, the identifier of the character whose turn began, `@` and when it did (Unix
 *   milliseconds), and turnHours, how many hours a turn is given (0 or missing for no limit)
 * - Of a vote: voteId, which goes up with each one, voteTitle, and targetPeerId, the peer ids of those
 *   asked. Someone is asked by the peer id of the seat they sent PushRequest from, the digest at the end
 *   of a phone's left out
 */
export const TURN_STATE_ALIAS = 'TurnState';
export const VOTE_ALIAS = 'Vote';

/**
 * The kind of object kept only while connected. It is held only while the person with its
 * syncData.peerId is in the room, and removed when that person leaves (DELETE is not sent out; clients
 * clean up by themselves on leave). No tombstone is left either.
 */
export const PEER_CURSOR_ALIAS = 'PeerCursor';

/**
 * The kind of object that says a picture or sound was taken out of the room, and the start of its
 * identifier (asset-removal_<SHA-256>). Every seat hides what it names, so a GM may make, change or
 * delete one, and a player may only mark removed one of an asset the room's ASSET_OWNER_ALIAS record
 * names them for. Putting one back and deleting one stay the GM's. No other kind may take an
 * identifier with that start, nor may anyone but a GM delete one before it is there: either would keep
 * it from being written.
 */
export const ASSET_REMOVAL_ALIAS = 'asset-removal';
export const ASSET_REMOVAL_PREFIX = 'asset-removal_';

/**
 * The kind of object that says who added a picture or sound to the room (the owner attribute, a user id),
 * and the start of its identifier (asset-owner_<SHA-256>). Besides the GM, the one it names may take
 * that asset out of the room. A player may make one naming themselves, or name themselves in one that
 * names nobody; only a GM may change whom one names, or delete one. The identifier is kept for this
 * kind as for ASSET_REMOVAL_ALIAS.
 */
export const ASSET_OWNER_ALIAS = 'asset-owner';
export const ASSET_OWNER_PREFIX = 'asset-owner_';

/**
 * The kind of object that keeps a tag of pictures to the one who locked it (the owner attribute, a
 * user id, while the locked attribute is '1'), and the start of its identifier (image-tag-lock_ and the tag, as
 * encodeURIComponent writes it). Axe leaves the tag's pictures out of the lists of everyone but that
 * person and the GM; the server sends them to all the same. A player may lock a tag nobody holds
 * locked, naming themselves; a locked one may be changed only by the one it names and the GM, and only
 * a GM may delete one. The identifier is kept for this kind as for ASSET_REMOVAL_ALIAS.
 */
export const IMAGE_TAG_LOCK_ALIAS = 'image-tag-lock';
export const IMAGE_TAG_LOCK_PREFIX = 'image-tag-lock_';

/**
 * The data of UPDATE_GAME_OBJECT. Apart from certain fields, the server does not read syncData, and
 * stores and returns it as it is.
 * The SyncVars of an ObjectNode (a card, a chat line, a tab, a data element and so on) go in
 * syncData.attributes, and those of anything else (PeerCursor and so on) go right under syncData.
 */
export interface ObjectContext {
  aliasName: string;
  identifier: string;
  majorVersion: number;
  minorVersion: number;
  syncData: Record<string, unknown>;
}

/** One item in the data of SYNCHRONIZE_GAME_OBJECT. Its version is majorVersion + minorVersion. */
export interface CatalogItem {
  identifier: string;
  version: number;
}

/** The most items that go in one SYNCHRONIZE_GAME_OBJECT. Kept the same as the client. */
export const CATALOG_BATCH = 2048;

/** A synced object's version, compared by majorVersion + minorVersion (minorVersion is at least 0 and less than 1). */
export interface ObjectVersion {
  majorVersion: number;
  minorVersion: number;
}

/**
 * What to do with an UPDATE_GAME_OBJECT that arrives.
 *
 * - accept: newer than the one held (or seen for the first time). Replace it, and send it to the
 *   others
 * - same: the same version as the one held. Do nothing
 * - stale: older than the one held. Send the one held back to the sender
 * - deleted: a deleted object. Send DELETE_GAME_OBJECT back to the sender
 */
export type UpdateVerdict = 'accept' | 'same' | 'stale' | 'deleted';

/**
 * The verdict that lets the last write win (LWW). As in the client's ObjectSynchronizer, it takes the
 * update only when the sum is strictly greater.
 */
export const judgeUpdate = (stored: ObjectVersion | null, incoming: ObjectVersion, deleted: boolean): UpdateVerdict => {
  if (deleted) return 'deleted';
  if (!stored) return 'accept';
  const storedVersion = stored.majorVersion + stored.minorVersion;
  const incomingVersion = incoming.majorVersion + incoming.minorVersion;
  if (incomingVersion > storedVersion) return 'accept';
  return incomingVersion === storedVersion ? 'same' : 'stale';
};
