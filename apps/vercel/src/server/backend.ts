import type { WebSocket } from 'ws';

import { ASSET_OWNER_ALIAS, ASSET_OWNER_PREFIX } from '../../contracts/protocol.js';
import type { PeerRole, RoomSummary } from '../../contracts/protocol.js';
import type { VoiceConfig } from '../core/config/voice.js';
import type { WorkersAiTranscription } from '../config/server.js';
import type { AssetBackend, LimitKind, ServerBackend } from '../core/http/backend.js';
import { failure } from '../core/http/errors.js';
import { noModeration } from '../core/moderation/activity.js';
import { ownerNamedIn } from '../core/rooms/asset-records.js';
import type { Moderation } from '../core/moderation/activity.js';
import { UPLOADER_ROLES, seatedAs } from '../core/rooms/host.js';
import type { Seat } from '../core/rooms/host.js';
import { refusalFrame } from '../core/rooms/refusal.js';
import { answerVoice, refusal } from '../core/voice/proxy.js';
import { sfuOf } from '../core/voice/sfu.js';
import { WHISPER, admitSpeech, speechFailed, speechHeard, whisperInput } from '../core/voice/speech.js';
import { redisAccount } from './accounts.js';
import { clientIpOf } from './limits.js';
import type { RedisLobby } from './lobby.js';
import { binaryOf } from './redis.js';
import type { KeyOf, Redis } from './redis.js';
import { createRoom, expiryKeyOf, readRoomMeta, roomKeysOf } from './rooms/keys.js';
import type { Relay } from './rooms/relay.js';
import type { RoomRuntime } from './rooms/runtime.js';
import { readStoredObject } from './rooms/store.js';
import type { RoomSweeper } from './rooms/sweep.js';
import { redisSpeechBook, redisVoiceBook } from './rooms/voice.js';

/**
 * The requests that switch over to a WebSocket. The Node server puts one here before it hands the
 * upgrade request to the app, and once the room route has made its checks, it takes the WebSocket
 * from here.
 */
export type Upgrades = WeakMap<Request, (onSocket: (ws: WebSocket) => void) => void>;

/** What the room server uses, one of each per instance. */
export interface ServerDeps {
  redis: Redis;
  key: KeyOf;
  lobby: RedisLobby;
  runtime: RoomRuntime;
  /** The relay with the other instances. */
  relay: Relay;
  /** The sweep of the rooms past their time to be deleted. */
  sweeper: RoomSweeper;
  /** The sweep of leftover assets. Looks through one page of Blob and returns how many it deleted. */
  orphans: () => Promise<number>;
  assets: AssetBackend;
  limit: (request: Request, kind: LimitKind) => Promise<boolean>;
  /** The operator's bans and what happened. */
  moderation: Moderation;
  upgrades: Upgrades;
  retentionSeconds: number;
  /** The Realtime SFU app the voice call goes through. Null when the room server carries no call. */
  voice: VoiceConfig | null;
  /** The transcription of the call. Null when the room server does not transcribe. */
  transcription: WorkersAiTranscription | null;
}

/** The Vercel room server. Rooms, the room list and accounts are kept in Redis, and rooms' assets in Blob. */
export const vercelBackend = (deps: ServerDeps): ServerBackend => {
  const { redis, key, lobby, runtime, sweeper } = deps;

  /**
   * A room past its time to be deleted is not listed, even when deleting it is late. A room with no
   * time is already gone (the time is deleted along with the room).
   */
  const live = async <T extends RoomSummary>(rooms: T[]): Promise<T[]> => {
    if (rooms.length === 0) return rooms;
    const now = Date.now();
    const wipeAt = await redis.zmScore(
      expiryKeyOf(key),
      rooms.map((room) => room.roomKey)
    );
    return rooms.filter((_, index) => Number(wipeAt[index]) > now);
  };

  /** What a room keeps for the clips of its transcription, for one clip. */
  const speechBook = (roomKey: string) =>
    redisSpeechBook(redis, roomKeysOf(key, roomKey), (control) => runtime.tellSpeech(roomKey, control));

  /**
   * Whether that account is seated in the room with one of the roles, read from the copy of the
   * seats the owner writes to Redis. Null when the room is not there.
   */
  const seatedInCopy = async (roomKey: string, userId: string, roles: readonly PeerRole[]) => {
    if (!(await readRoomMeta(redis, key, roomKey))) return null;
    const seats = await redis.hVals(roomKeysOf(key, roomKey).seats);
    return seats.some((value) => seatedAs(JSON.parse(value) as Seat, userId, roles));
  };

  /** Whom the room's record in Redis says added the asset, or null when it has none or names nobody. */
  const addedInCopy = async (roomKey: string, assetId: string) => {
    const keys = roomKeysOf(key, roomKey);
    return ownerNamedIn(
      await readStoredObject(binaryOf(redis), keys, `${ASSET_OWNER_PREFIX}${assetId}`, ASSET_OWNER_ALIAS)
    );
  };

  return {
    addressOf: clientIpOf,
    limit: deps.limit,
    lobby: {
      // Along with listing, making and joining rooms, sweeps the rooms past their time to be deleted.
      list: async (userId) => {
        sweeper.soon();
        return live(await lobby.list(userId));
      },
      find: async (roomKey, userId) => {
        const room = await lobby.find(roomKey, userId);
        return room && ((await live([room]))[0] ?? null);
      },
      all: async () => live(await lobby.all()),
      occupied: () => lobby.occupied(),
      keep: (roomKey, accountKey, limits) => lobby.keep(roomKey, accountKey, limits),
    },
    rooms: {
      create: async (init) => {
        sweeper.soon();
        const hasPassword = await createRoom(redis, key, init, deps.retentionSeconds);
        await lobby.register(
          {
            roomKey: init.roomKey,
            roomId: init.roomId,
            name: init.name,
            hasPassword,
            members: 0,
            ...(init.kept ? { kept: true } : {}),
          },
          init.creator
        );
        await lobby.setGameMasters(init.roomKey, [init.creatorUserId]);
      },
      remove: (roomKey, userId) => runtime.deleteRoom(roomKey, userId),
      /**
       * Whether the person about to store an asset still has a role in this room that may store one
       * (GM or player). When this instance has the room open, its seat answers; otherwise the copy
       * of the seats the owner wrote to Redis answers.
       */
      canUpload: async (roomKey, userId) => {
        const open = await runtime.openRoom(roomKey);
        if (open && !open.isReleased) return open.engine.canUpload(userId);
        const seated = await seatedInCopy(roomKey, userId, UPLOADER_ROLES);
        return seated === null ? 'room-not-found' : seated ? 'ok' : 'not-a-player';
      },
      /**
       * Whether someone taking an asset out of this room is its GM now, or a player who added it,
       * answered as for canUpload. Who added it is read from the copy of the room's objects in Redis.
       */
      canDiscard: async (roomKey, userId, assetId) => {
        const open = await runtime.openRoom(roomKey);
        if (open && !open.isReleased) return open.engine.canDiscard(userId, assetId);
        const seated = await seatedInCopy(roomKey, userId, ['gm']);
        if (seated === null) return 'room-not-found';
        if (seated) return 'ok';
        const added =
          (await seatedInCopy(roomKey, userId, UPLOADER_ROLES)) && (await addedInCopy(roomKey, assetId)) === userId;
        return added ? 'ok' : 'not-game-master';
      },
      connect: async (request, roomKey) => {
        const accept = deps.upgrades.get(request);
        if (!accept) return failure(426, 'upgrade-required');
        sweeper.soon();
        accept((ws) => runtime.attach(ws, roomKey, clientIpOf(request)));
        // The connection has switched to a WebSocket, so this response is not used.
        return new Response(null);
      },
      /** Who is in the room, from the copy of the seats the owner writes to Redis. */
      seats: async (roomKey) => {
        if (!(await readRoomMeta(redis, key, roomKey))) return [];
        return (await redis.hVals(roomKeysOf(key, roomKey).seats)).map((value) => JSON.parse(value) as Seat);
      },
      stopPush: (roomKey, token) => runtime.stopPush(roomKey, token),
      expel: (roomKey, ban) => runtime.expel(roomKey, ban),
      allowVoice: (roomKey, voice) => runtime.allowVoice(roomKey, voice),
      /**
       * Answers a voice route on whichever instance the request came to: the seats are read from the
       * copy the owner writes, and the sessions and tracks are kept in Redis.
       */
      voice: async (roomKey, call) => {
        if (!deps.voice) return refusal('voice-unavailable');
        const meta = await readRoomMeta(redis, key, roomKey);
        if (!meta) return refusal('room-not-found');
        // What the operator allows, as the room's owner last heard it (it writes it with the room's meta).
        if (!meta.voice.call) return refusal('voice-unavailable');
        return answerVoice(call, redisVoiceBook(redis, roomKeysOf(key, roomKey)), sfuOf(deps.voice), roomKey);
      },
      /**
       * The clips of speech, on whichever instance they came to: the count is kept in Redis, and what is
       * to be written in the room goes to its owner.
       */
      admitSpeech: async (roomKey, clip, minutesPerDay) => {
        if (!(await readRoomMeta(redis, key, roomKey))) return { refused: 'room-not-found' };
        return admitSpeech(speechBook(roomKey), clip, minutesPerDay);
      },
      speechHeard: (roomKey, heard) => speechHeard(speechBook(roomKey), heard),
      speechFailed: (roomKey) => speechFailed(speechBook(roomKey)),
    },
    /** Whisper on Workers AI, through Cloudflare's REST API, which answers with the model's answer in result. */
    hear: async (wav, language) => {
      const { accountId, apiToken, apiUrl } = deps.transcription as WorkersAiTranscription;
      const response = await fetch(`${apiUrl}/accounts/${encodeURIComponent(accountId)}/ai/run/${WHISPER}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(whisperInput(wav, language)),
      });
      if (!response.ok) throw new Error(`Workers AI answered ${response.status}`);
      return ((await response.json()) as { result?: unknown }).result;
    },
    account: (accountKey) => redisAccount(redis, key, accountKey),
    assets: deps.assets,
    moderation: deps.moderation,
  };
};

/**
 * A room server with no Redis to hold rooms (when login is not set up). There are no rooms, so the
 * room list is empty, and a connection is told that there is no room and is closed.
 */
export const storelessBackend = (upgrades: Upgrades): ServerBackend => {
  const none = (): never => {
    throw new Error('There are no rooms without a store');
  };
  return {
    addressOf: clientIpOf,
    limit: async () => true,
    // The operator's dashboard answers 503 without login, so it asks nothing of these.
    lobby: { list: async () => [], find: async () => null, all: none, occupied: none, keep: none },
    rooms: {
      create: none,
      admitSpeech: none,
      speechHeard: none,
      speechFailed: none,
      remove: async () => 'not-found',
      canUpload: async () => 'room-not-found',
      canDiscard: async () => 'room-not-found',
      seats: none,
      // There are no rooms, so there is nothing to stop.
      stopPush: async () => undefined,
      expel: none,
      allowVoice: none,
      // Without Redis there is no login, so the voice routes answer before they get here.
      voice: none,
      connect: async (request) => {
        const accept = upgrades.get(request);
        if (!accept) return failure(426, 'upgrade-required');
        accept((ws) => {
          ws.send(refusalFrame('room-not-found'));
          ws.close(4000, 'room-not-found');
        });
        return new Response(null);
      },
    },
    hear: none,
    account: none,
    assets: {
      blocked: none,
      exists: none,
      store: none,
      discard: none,
      read: none,
      head: none,
      list: none,
      usage: none,
      afterStore: none,
      inventory: none,
      content: none,
      block: none,
      unblock: none,
      blockedIds: none,
    },
    moderation: noModeration,
  };
};
