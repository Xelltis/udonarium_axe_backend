import type { KeptRooms } from '../../../contracts/protocol.js';
import { DAY_SECONDS } from '../../core/config/kept.js';
import type { RoomInit } from '../../core/http/backend.js';
import type { VoiceAllowance } from '../../core/moderation/bans.js';
import { hashPassword } from '../../core/rooms/password.js';
import type { PasswordHash } from '../../core/rooms/password.js';
import type { KeyOf, Redis } from '../redis.js';
import type { Fence } from './fence.js';
import { storeKeysOf } from './store.js';
import type { StoreKeys } from './store.js';

// What is kept in Redis for each room.
//
//   r:<key>:meta   HASH  roomKey, roomId, name, salt, hash (of the password, base64), host, createdAt,
//                        emptiedAt, deleting, keptDays (how many days a room kept for play over days was
//                        made to stay for, missing for any other), pushLate (the turn its GMs were last
//                        told is late, written by the owner), and voiceCall and voiceTranscription: what the operator
//                        lets the room use of the voice call as the room last heard ("0" when
//                        stopped, missing until it hears otherwise). Those two are written by the owner.
//   r:<key>:roles  HASH  user id → role (for each person who has come in logged in).
//   r:<key>:watching SET user ids of those logged in who watch as a guest, keeping their role.
//   r:<key>:barred HASH  user id → JSON of { name, barredAt, mark }, for each person the GMs keep out. The
//                        mark tells their account (roomBarMark), or is null.
//   r:<key>:handheld HASH code → JSON of a code that lets a phone in (ShownCode).
//   r:<key>:push   HASH  token → JSON of an address someone is told of the room at while their page is
//                        closed (PushAddress).
//   r:<key>:seats  HASH  connection id → JSON of the seat (who is in now, so that the server can ask
//                        whether they may store assets).
//   r:<key>:voice:sessions HASH session id → JSON of the seat that made it (peerId, userId, at).
//   r:<key>:voice:tracks   HASH JSON of [session id, mid] → JSON of a track pushed and not closed.
//                        Any instance answers the voice routes, so these two are written straight
//                        to Redis, not by the owner.
//   r:<key>:transcription HASH on ('1' or '0'), tab, language, and spent: the day (UTC) the room used
//                        up its minutes. Written by the owner.
//   r:<key>:speech HASH day (UTC) → milliseconds of speech let in that day, and failures: clips in a row
//                        Whisper failed on. Written straight to Redis by any instance a clip comes to,
//                        and gone two days after the last.
//   r:<key>:lease  STR   The room's owner (instance:epoch). The owner keeps extending it.
//   r:<key>:epoch  STR   A number raised each time the owner changes.
//   rooms:expiry   ZSET  room key → when to delete the room. While people are in, the owner keeps
//                        pushing it later (sweep.ts deletes the rooms).
//   rooms:telling  ZSET  room key → when there is next something to tell those whose page is closed. The
//                        owner tells them while it has the room, and sweep.ts when nobody is in it.

export interface RoomKeys extends StoreKeys, Fence {
  roles: string;
  watching: string;
  barred: string;
  handheld: string;
  push: string;
  seats: string;
  epoch: string;
  voiceSessions: string;
  voiceTracks: string;
  transcription: string;
  speech: string;
}

export const roomKeysOf = (key: KeyOf, roomKey: string): RoomKeys => ({
  ...storeKeysOf(key, roomKey),
  meta: key('r', roomKey, 'meta'),
  roles: key('r', roomKey, 'roles'),
  watching: key('r', roomKey, 'watching'),
  barred: key('r', roomKey, 'barred'),
  handheld: key('r', roomKey, 'handheld'),
  push: key('r', roomKey, 'push'),
  seats: key('r', roomKey, 'seats'),
  lease: key('r', roomKey, 'lease'),
  epoch: key('r', roomKey, 'epoch'),
  voiceSessions: key('r', roomKey, 'voice', 'sessions'),
  voiceTracks: key('r', roomKey, 'voice', 'tracks'),
  transcription: key('r', roomKey, 'transcription'),
  speech: key('r', roomKey, 'speech'),
});

export const expiryKeyOf = (key: KeyOf): string => key('rooms', 'expiry');

export const tellingKeyOf = (key: KeyOf): string => key('rooms', 'telling');

/** What a room needs to make a seat, and what goes along with its log lines. */
export interface RoomMeta {
  roomKey: string;
  name: string;
  password: PasswordHash | null;
  host: string;
  /** What the operator lets the room use of the voice call, as the room last heard. */
  voice: VoiceAllowance;
  /** For a room kept for play over days: how long it was made to stay for. Null for any other. */
  kept: KeptRooms | null;
  /** The turnStart of the turn the room's GMs were last told is late. Empty when none was. */
  pushLate: string;
}

const base64Of = (bytes: ArrayBuffer): string => Buffer.from(bytes).toString('base64');

const bytesOf = (text: string): ArrayBuffer => {
  const bytes = Buffer.from(text, 'base64');
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

/**
 * Makes a room. Its maker becomes GM, and if nobody comes in, it goes away after the retention period:
 * retentionSeconds, or its days for one kept for play over days.
 */
export const createRoom = async (
  redis: Redis,
  key: KeyOf,
  init: RoomInit,
  retentionSeconds: number
): Promise<boolean> => {
  const keys = roomKeysOf(key, init.roomKey);
  const password = init.password ? hashPassword(init.password) : null;
  const now = Date.now();
  await redis
    .multi()
    .hSet(keys.meta, {
      roomKey: init.roomKey,
      roomId: init.roomId,
      name: init.name,
      salt: password ? base64Of(password.salt) : '',
      hash: password ? base64Of(password.hash) : '',
      host: init.host,
      createdAt: String(now),
      emptiedAt: String(now),
      ...(init.kept ? { keptDays: String(init.kept.days) } : {}),
    })
    .hSet(keys.roles, init.creatorUserId, 'gm')
    .zAdd(expiryKeyOf(key), {
      score: now + (init.kept ? init.kept.days * DAY_SECONDS : retentionSeconds) * 1000,
      value: init.roomKey,
    })
    .exec();
  return password !== null;
};

/** The room, or null when it has not been made, is being deleted, or is past its retention period. */
export const readRoomMeta = async (redis: Redis, key: KeyOf, roomKey: string): Promise<RoomMeta | null> => {
  const keys = roomKeysOf(key, roomKey);
  const [meta, wipeAt] = await Promise.all([redis.hGetAll(keys.meta), redis.zScore(expiryKeyOf(key), roomKey)]);
  if (!meta.roomKey || meta.deleting === '1') return null;
  // A room past its retention period counts as gone, even when deleting it is late.
  if (wipeAt !== null && wipeAt <= Date.now()) return null;
  return {
    roomKey,
    name: meta.name,
    password: meta.salt && meta.hash ? { salt: bytesOf(meta.salt), hash: bytesOf(meta.hash) } : null,
    host: meta.host,
    voice: { call: meta.voiceCall !== '0', transcription: meta.voiceTranscription !== '0' },
    kept: meta.keptDays ? { days: Number(meta.keptDays) } : null,
    pushLate: meta.pushLate ?? '',
  };
};
