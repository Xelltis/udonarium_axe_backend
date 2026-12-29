import { DurableObject } from 'cloudflare:workers';

import { DEFAULT_TRANSCRIPTION_LANGUAGE, PING, PONG } from '../../contracts/protocol';
import type { KeptRooms, PeerRole, TranscriptionState } from '../../contracts/protocol';
import { deleteRoomAssets } from '../assets/sweep';
import { parseConfig } from '../config';
import { hashPassword } from '../core/rooms/password';
import { RoomEngine } from '../core/rooms/engine';
import type { HandheldBook, ShownCode } from '../core/rooms/handheld';
import type { PushAddress, PushBook, PushRoom } from '../core/rooms/notices';
import { sendPush, stopUrlOf } from '../core/push/web-push';
import { DAY_SECONDS } from '../core/config/kept';
import type { RoomInit } from '../core/http/backend';
import { banCache, seatBarredBy } from '../core/moderation/bans';
import type { Ban, BanList, VoiceAllowance } from '../core/moderation/bans';
import type {
  BarredBook,
  RoleBook,
  RoomEvent,
  RoomFacts,
  RoomHost,
  RoomStore,
  Seat,
  VoiceRoom,
} from '../core/rooms/host';
import { MAX_SESSIONS_PER_SEAT, UNSEATED_SESSION_KEEP_MS, answerVoice, refusal } from '../core/voice/proxy';
import type { PushedTrack, VoiceAnswer, VoiceBook, VoiceCall } from '../core/voice/proxy';
import { sfuOf } from '../core/voice/sfu';
import { admitSpeech, dayOf, speechFailed, speechHeard } from '../core/voice/speech';
import type { HeardSpeech, SpeechAdmission, SpeechBook, SpeechClip } from '../core/voice/speech';
import type { VoiceConfig } from '../core/config/voice';
import { MODERATION_NAME } from '../moderation/store';
import { LOBBY_NAME } from './lobby';
import { migrate, openStore } from './store';

/** How long to wait before deleting a room again when it could not be deleted all the way (milliseconds). */
export const WIPE_RETRY_MS = 60_000;

interface VoiceStateRow extends Record<string, SqlStorageValue> {
  transcribing: number;
  tab: string;
  language: string;
  /** The day (UTC) speech_ms counts. */
  speech_day: string | null;
  /** How much speech the transcription let in on speech_day (milliseconds). */
  speech_ms: number;
  /** How many clips in a row Whisper failed on. */
  failures: number;
  /** Whether the operator lets the room use the call (1), and its transcription, as the room last heard. */
  call_allowed: number;
  transcription_allowed: number;
}

interface RoomRow extends Record<string, SqlStorageValue> {
  room_key: string;
  host: string;
  room_id: string;
  name: string;
  password_salt: ArrayBuffer | null;
  password_hash: ArrayBuffer | null;
  /** When the last person left. Null while someone is there. */
  emptied_at: number | null;
}

/**
 * One room. It takes the WebSockets of the people in the room, leaves relaying and syncing to
 * RoomEngine, and holds the room's state.
 * When the retention period has passed since the last person left, it deletes the whole room.
 *
 * Memory is lost on going into hibernation, so what is kept for each connection (the seat) goes with
 * the WebSocket, and the state is kept in SQLite. Memory holds only what can be read again (the index)
 * and what does no harm when lost (the counts of sending too much).
 */
export class RoomDurableObject extends DurableObject<Env> implements RoomHost<WebSocket> {
  private storeCache: RoomStore | null = null;
  private lobbyQueue: Promise<void> = Promise.resolve();
  /**
   * The room is being deleted. Deleting waits on the room list and R2, so this mark keeps out what
   * comes in meanwhile. Once the room is deleted its row is gone too, so keeping this in memory is
   * enough.
   */
  private deleting = false;
  /** How long the room was made to be kept for, or null for one that is not. Undefined before it is read. */
  private madeKept: KeptRooms | null | undefined;
  /** How people are told of the room while their page is closed. Undefined before it is worked out. */
  private pushRoom: PushRoom | null | undefined;
  /** Whether the table of those watching is made in this room's storage. */
  private watchingReady = false;
  /** Whether the table of those kept out is made in this room's storage. */
  private barredReady = false;
  /** Whether the table of the codes that let phones in is made in this room's storage. */
  private handheldReady = false;
  /** Whether the tables of the voice call are made in this room's storage. */
  private voiceReady = false;
  /** What the operator lets the room use of the call, as read from voice_state (null before it is read). */
  private allowance: VoiceAllowance | null = null;
  private readonly engine = new RoomEngine<WebSocket>(this);
  /** The operator's bans, read afresh for each hello. */
  private readonly banned = banCache(() => this.env.MODERATION.getByName(MODERATION_NAME).state());

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  /** Makes the room. Called from the Worker's POST /v1/rooms. */
  async create(init: RoomInit): Promise<void> {
    const password = init.password ? hashPassword(init.password) : null;
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS room (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      room_key TEXT NOT NULL,
      room_id TEXT NOT NULL,
      name TEXT NOT NULL,
      password_salt BLOB,
      password_hash BLOB,
      host TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      emptied_at INTEGER
    )`);
    // The role of each person who logged in. Whoever made the room becomes a GM.
    sql.exec(`CREATE TABLE IF NOT EXISTS seats (
      user_id TEXT PRIMARY KEY,
      role TEXT NOT NULL
    )`);
    migrate(sql);
    sql.exec(`INSERT INTO seats (user_id, role) VALUES (?, 'gm')`, init.creatorUserId);
    sql.exec(
      `INSERT INTO room
         (id, room_key, room_id, name, password_salt, password_hash, host, created_at, emptied_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      init.roomKey,
      init.roomId,
      init.name,
      password?.salt ?? null,
      password?.hash ?? null,
      init.host,
      Date.now(),
      Date.now()
    );
    // A table of its own, so that a room made before there were kept ones needs nothing changed.
    if (init.kept) {
      sql.exec('CREATE TABLE kept_room (days INTEGER NOT NULL)');
      sql.exec('INSERT INTO kept_room (days) VALUES (?)', init.kept.days);
    }
    this.madeKept = undefined;
    this.pushRoom = undefined;
    // When nobody comes in, the room goes after the retention period, as when everyone in it has left.
    await this.ctx.storage.setAlarm(Date.now() + this.retentionMs());
    await this.lobby().register(
      {
        roomKey: init.roomKey,
        roomId: init.roomId,
        name: init.name,
        hasPassword: password !== null,
        members: 0,
        ...(init.kept ? { kept: true } : {}),
      },
      init.creator
    );
    await this.lobby().setGameMasters(init.roomKey, [init.creatorUserId]);
  }

  /**
   * Deletes the room. Called from the Worker's DELETE /v1/rooms/:roomKey. Only a GM of the room can
   * delete it, or the operator (userId null) from the dashboard. The people in it are sent
   * room-deleted and then closed, and as when the retention period has passed, the room is taken off
   * the list and everything kept is deleted.
   */
  async deleteRoom(userId: string | null): Promise<'deleted' | 'not-found' | 'not-game-master'> {
    const room = this.roomRow();
    if (!room || this.deleting) return 'not-found';
    if (userId !== null && this.roles.roleOf(userId) !== 'gm') return 'not-game-master';

    this.record('delete', userId === null ? 'operator' : 'gm', this.engine.seats().length);
    this.engine.closeAll();
    await this.wipe(room.room_key);
    return 'deleted';
  }

  /**
   * Whether the person about to store an asset still has a role in this room that can store one (GM
   * or player). Asked from the asset PUT. A token works for 15 minutes, so it refuses when the room has
   * gone in that time, or the person has been made a guest.
   */
  canUpload(userId: string): 'ok' | 'room-not-found' | 'not-a-player' {
    return this.engine.canUpload(userId);
  }

  /**
   * Whether someone taking an asset out of this room is its GM now, or a player who added it. Asked
   * from the asset DELETE.
   */
  canDiscard(userId: string, assetId: string): 'ok' | 'room-not-found' | 'not-game-master' {
    return this.engine.canDiscard(userId, assetId);
  }

  // ---- What the room's assets take up ----
  // Kept as they are stored and taken out, so that the room's limit (ROOM_STORAGE_LIMIT_MB) is
  // checked without listing them in R2. Each asset's size is kept by its id, so that one stored or
  // taken out twice (as by requests at the same moment) counts once. It is counted by listing once,
  // the first time it is asked for, and goes with the rest of the room.

  /** The bytes the room's assets take up, or null while not counted yet (or when the room is gone). */
  assetBytes(): number | null {
    if (!this.roomRow() || !this.assetBytesCounted()) return null;
    return this.ctx.storage.sql.exec<{ bytes: number }>('SELECT bytes FROM asset_bytes').one().bytes;
  }

  /** Counts an asset stored, once the room has been counted, unless it is counted already. */
  keepAsset(id: string, size: number): void {
    if (!this.roomRow() || !this.assetBytesCounted()) return;
    const sql = this.ctx.storage.sql;
    if (sql.exec('INSERT OR IGNORE INTO asset_sizes (id, size) VALUES (?, ?)', id, size).rowsWritten > 0) {
      sql.exec('UPDATE asset_bytes SET bytes = bytes + ?', size);
    }
  }

  /** Takes an asset taken out off the count, when it is counted. */
  dropAsset(id: string): void {
    if (!this.roomRow() || !this.assetBytesCounted()) return;
    const sql = this.ctx.storage.sql;
    const [gone] = sql.exec<{ size: number }>('DELETE FROM asset_sizes WHERE id = ? RETURNING size', id).toArray();
    if (gone) sql.exec('UPDATE asset_bytes SET bytes = bytes - ?', gone.size);
  }

  /**
   * Keeps what listing found, unless the room has been counted meanwhile. Returns what the room
   * stands at. Nothing is kept for a room that is gone.
   */
  countAssetBytes(assets: { id: string; size: number }[]): number {
    const listed = assets.reduce((sum, asset) => sum + asset.size, 0);
    if (!this.roomRow()) return listed;
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS asset_bytes (id INTEGER PRIMARY KEY CHECK (id = 1), bytes INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS asset_sizes (id TEXT PRIMARY KEY, size INTEGER NOT NULL)');
    if (sql.exec('INSERT OR IGNORE INTO asset_bytes (id, bytes) VALUES (1, ?)', listed).rowsWritten > 0) {
      for (const { id, size } of assets)
        sql.exec('INSERT OR IGNORE INTO asset_sizes (id, size) VALUES (?, ?)', id, size);
    }
    return sql.exec<{ bytes: number }>('SELECT bytes FROM asset_bytes').one().bytes;
  }

  private assetBytesCounted(): boolean {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'asset_bytes'").toArray()
        .length > 0
    );
  }

  // ---- The voice call ----

  /** Answers a request to the room's voice routes, whose voice token the Worker has checked. */
  async voiceRequest(call: VoiceCall): Promise<VoiceAnswer> {
    const room = this.roomRow();
    if (!room || this.deleting) return refusal('room-not-found');
    const voice = parseConfig(this.env).voice;
    if (!voice || !this.voiceAllowance().call) return refusal('voice-unavailable');
    return answerVoice(call, this.voiceBook, sfuOf(voice), room.room_key);
  }

  /** Has the room go by what the operator now lets it use of the voice call. */
  allowVoice(allowance: VoiceAllowance): void {
    this.engine.allowVoice(allowance);
  }

  voiceAllowance(): VoiceAllowance {
    if (!this.allowance) {
      const state = this.voiceState();
      this.allowance = { call: state.call_allowed === 1, transcription: state.transcription_allowed === 1 };
    }
    return this.allowance;
  }

  setVoiceAllowance(allowance: VoiceAllowance): void {
    this.voiceTables().exec(
      'UPDATE voice_state SET call_allowed = ?, transcription_allowed = ?',
      allowance.call ? 1 : 0,
      allowance.transcription ? 1 : 0
    );
    this.allowance = allowance;
  }

  /**
   * Whether a clip of a seat's speech is to be heard (admitSpeech), whose voice token and form the
   * Worker has checked.
   */
  async admitSpeech(clip: SpeechClip, minutesPerDay: number): Promise<SpeechAdmission> {
    if (!this.roomRow() || this.deleting) return { refused: 'room-not-found' };
    return admitSpeech(this.speechBook, clip, minutesPerDay);
  }

  /** What Whisper heard in a clip that was let in (speechHeard). Nothing once the room is gone. */
  async speechHeard(heard: HeardSpeech): Promise<void> {
    if (this.roomRow() && !this.deleting) await speechHeard(this.speechBook, heard);
  }

  /** Whisper failed on a clip that was let in (speechFailed). Nothing once the room is gone. */
  async speechFailed(): Promise<void> {
    if (this.roomRow() && !this.deleting) await speechFailed(this.speechBook);
  }

  /** What the room keeps for its transcription's clips, in SQLite. Asked only while the room is there. */
  private readonly speechBook: SpeechBook = {
    roleOf: (peerId, userId) => this.engine.roleOfPeer(peerId, userId),
    state: () => this.transcriptionState(),
    count: (ms) => {
      const day = dayOf();
      const state = this.voiceState();
      const before = state.speech_day === day ? state.speech_ms : 0;
      this.voiceTables().exec('UPDATE voice_state SET speech_day = ?, speech_ms = ?', day, before + ms);
      return before;
    },
    failed: () =>
      this.voiceTables()
        .exec<{ failures: number }>('UPDATE voice_state SET failures = failures + 1 RETURNING failures')
        .one().failures,
    heard: (peerId, text, endedAt) => {
      // Written only after a failure: each clip heard would otherwise write the row again.
      this.voiceTables().exec('UPDATE voice_state SET failures = 0 WHERE failures > 0');
      if (text !== null) this.engine.transcribed(peerId, text, endedAt);
    },
    stop: (reason) => this.engine.stopTranscription(reason),
  };

  /** The room's transcription as it stands. */
  private transcriptionState(): TranscriptionState {
    const state = this.voiceState();
    return { on: state.transcribing === 1, tab: state.tab, language: state.language };
  }

  /** What the room keeps of its call: the sessions and tracks of its seats, in SQLite. */
  private readonly voiceBook: VoiceBook = {
    roleOf: (peerId, userId) => this.engine.roleOfPeer(peerId, userId),
    sessionOf: (sessionId) => {
      if (!this.hasVoiceTables()) return null;
      const row = this.voiceTables()
        .exec<{ peer_id: string; user_id: string }>(
          'SELECT peer_id, user_id FROM voice_sessions WHERE session_id = ?',
          sessionId
        )
        .toArray()[0];
      return row ? { peerId: row.peer_id, userId: row.user_id } : null;
    },
    addSession: (sessionId, { peerId, userId }) => {
      const sql = this.voiceWritable();
      if (!sql) return [];
      sql.exec(
        'INSERT OR REPLACE INTO voice_sessions (session_id, peer_id, user_id, at) VALUES (?, ?, ?, ?)',
        sessionId,
        peerId,
        userId,
        Date.now()
      );
      // The seat's oldest are forgotten, with whatever they pushed: a reloaded page has left them. (Those
      // made in the same millisecond keep the order they were made in.) So are those of seats no longer
      // in the room, once they are UNSEATED_SESSION_KEEP_MS old.
      const seated = new Set(this.engine.seats().map(({ seat }) => seat.peerId));
      const old = [
        ...sql
          .exec<{ session_id: string; peer_id: string }>(
            `SELECT session_id, peer_id FROM voice_sessions WHERE peer_id = ?
             ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?`,
            peerId,
            MAX_SESSIONS_PER_SEAT
          )
          .toArray(),
        ...sql
          .exec<{ session_id: string; peer_id: string }>(
            'SELECT session_id, peer_id FROM voice_sessions WHERE at < ?',
            Date.now() - UNSEATED_SESSION_KEEP_MS
          )
          .toArray()
          .filter((row) => !seated.has(row.peer_id)),
      ];
      return old.flatMap(({ session_id: id }) => {
        const pushed = sql
          .exec<{ peer_id: string; mid: string; track_name: string; at: number }>(
            'SELECT peer_id, mid, track_name, at FROM voice_tracks WHERE session_id = ?',
            id
          )
          .toArray()
          .map((track) => ({
            peerId: track.peer_id,
            sessionId: id,
            mid: track.mid,
            trackName: track.track_name,
            at: track.at,
          }));
        sql.exec('DELETE FROM voice_sessions WHERE session_id = ?', id);
        sql.exec('DELETE FROM voice_tracks WHERE session_id = ?', id);
        return pushed;
      });
    },
    // Asked only of a seat whose session was found, so the tables are there.
    pushedBy: (peerId) =>
      this.voiceTables()
        .exec<{ count: number }>('SELECT COUNT(*) AS count FROM voice_tracks WHERE peer_id = ?', peerId)
        .one().count,
    addTracks: (tracks: PushedTrack[]) => {
      const sql = this.voiceWritable();
      if (!sql) return;
      for (const track of tracks) {
        sql.exec(
          'INSERT OR REPLACE INTO voice_tracks (session_id, mid, peer_id, track_name, at) VALUES (?, ?, ?, ?, ?)',
          track.sessionId,
          track.mid,
          track.peerId,
          track.trackName,
          track.at
        );
      }
    },
    dropTracks: (sessionId, mids) => {
      if (!this.hasVoiceTables()) return;
      const sql = this.voiceTables();
      for (const mid of mids) sql.exec('DELETE FROM voice_tracks WHERE session_id = ? AND mid = ?', sessionId, mid);
    },
  };

  /** The voice call, for RoomEngine. None when the Worker carries no call. */
  voice(): VoiceRoom | null {
    const config = parseConfig(this.env);
    if (!config.voice) return null;
    const voice = config.voice;
    const transcription = config.transcription;
    const silence = (peerId: string) => this.closeTracksOf(voice, peerId);
    return {
      transcription: () =>
        transcription && {
          state: () => this.transcriptionState(),
          spent: () => {
            const state = this.voiceState();
            return state.speech_day === dayOf() && state.speech_ms >= transcription.minutesPerDay * 60_000;
          },
          // A run of failures ends with any change: turned on again, it starts afresh.
          set: (state: TranscriptionState) => {
            this.voiceTables().exec(
              'UPDATE voice_state SET transcribing = ?, tab = ?, language = ?, failures = 0',
              state.on ? 1 : 0,
              state.tab,
              state.language
            );
          },
        },
      silence,
      hangUp: (peerId) => {
        silence(peerId);
        if (!this.hasVoiceTables()) return;
        const sessions = this.voiceTables()
          .exec<{ session_id: string }>('SELECT session_id FROM voice_sessions WHERE peer_id = ?', peerId)
          .toArray()
          .map((row) => row.session_id);
        if (sessions.length > 0) this.ctx.waitUntil(sfuOf(voice).deafen(sessions));
      },
    };
  }

  /** Closes, without asking the browser, the tracks a seat pushed, and forgets them. */
  private closeTracksOf(voice: VoiceConfig, peerId: string): void {
    // A room that has never been in the call has nothing to close, and is given no tables for it.
    if (!this.hasVoiceTables()) return;
    const sql = this.voiceTables();
    const tracks = sql
      .exec<{ sessionId: string; mid: string }>(
        'SELECT session_id AS sessionId, mid FROM voice_tracks WHERE peer_id = ?',
        peerId
      )
      .toArray();
    if (tracks.length === 0) return;
    sql.exec('DELETE FROM voice_tracks WHERE peer_id = ?', peerId);
    this.ctx.waitUntil(sfuOf(voice).closeTracks(tracks));
  }

  /** The room's transcription and its count of speech. As it starts out, before the tables are made. */
  private voiceState(): VoiceStateRow {
    if (!this.hasVoiceTables()) {
      return {
        transcribing: 0,
        tab: '',
        language: DEFAULT_TRANSCRIPTION_LANGUAGE,
        speech_day: null,
        speech_ms: 0,
        failures: 0,
        call_allowed: 1,
        transcription_allowed: 1,
      };
    }
    return this.voiceTables()
      .exec<VoiceStateRow>(
        `SELECT transcribing, tab, language, speech_day, speech_ms, failures, call_allowed, transcription_allowed
         FROM voice_state`
      )
      .one();
  }

  /**
   * Whether the room has the tables of the voice call. They are made the first time the room's call or
   * transcription is written to, so that rooms that never use it are not given them.
   */
  private hasVoiceTables(): boolean {
    if (!this.voiceReady) {
      // The three are made together, voice_state last.
      this.voiceReady =
        this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'voice_state'").toArray()
          .length > 0;
    }
    return this.voiceReady;
  }

  /**
   * The SQL of the room, with the tables of the voice call made. A room made before there was a call
   * has none, so they are made the first time they are asked for.
   */
  private voiceTables(): SqlStorage {
    const sql = this.ctx.storage.sql;
    if (!this.voiceReady) {
      sql.exec(`CREATE TABLE IF NOT EXISTS voice_sessions (
        session_id TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        at INTEGER NOT NULL
      )`);
      sql.exec(`CREATE TABLE IF NOT EXISTS voice_tracks (
        session_id TEXT NOT NULL,
        mid TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        track_name TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (session_id, mid)
      )`);
      sql.exec(`CREATE TABLE IF NOT EXISTS voice_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        transcribing INTEGER NOT NULL,
        tab TEXT NOT NULL,
        language TEXT NOT NULL,
        speech_day TEXT,
        speech_ms INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        call_allowed INTEGER NOT NULL DEFAULT 1,
        transcription_allowed INTEGER NOT NULL DEFAULT 1
      )`);
      sql.exec(
        "INSERT OR IGNORE INTO voice_state (id, transcribing, tab, language) VALUES (1, 0, '', ?)",
        DEFAULT_TRANSCRIPTION_LANGUAGE
      );
      this.voiceReady = true;
    }
    return sql;
  }

  /**
   * The SQL of the room's call to write to. None once the room is gone or being deleted, as it may be by
   * the time the SFU answers, so that nothing is left behind it.
   */
  private voiceWritable(): SqlStorage | null {
    return this.roomRow() && !this.deleting ? this.voiceTables() : null;
  }

  /** Who is in the room now, for the operator's dashboard. */
  seats(): Seat[] {
    return this.engine.seats().map(({ seat }) => seat);
  }

  /** Closes the connections the operator's ban covers. Returns how many it closed. */
  expel(ban: Ban): number {
    return this.engine.expel(seatBarredBy(ban));
  }

  /**
   * Takes a WebSocket connection, which the Worker passes on after checking the Origin, the bans and
   * the rate limit. Even when there is no room or it is full, it connects, sends the reason, and then
   * closes. Its hello is checked against the bans as they stand (bans).
   */
  override async fetch(request: Request): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    // The sender's address goes in the socket's tags, which outlast the room sleeping before the hello.
    const address = request.headers.get('CF-Connecting-IP');
    this.ctx.acceptWebSocket(server, address === null ? [] : [address]);
    this.engine.accept(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.engine.receive(ws, message);
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    this.engine.closed(ws);
    // The other side closed, so this closes back to finish the closing steps. A code that cannot be sent
    // (such as 1005) is answered with 1000.
    try {
      ws.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, reason);
    } catch {
      // Already closed.
    }
  }

  override webSocketError(ws: WebSocket): void {
    this.engine.closed(ws);
  }

  /**
   * The room's alarm. With people in the room, it checks, brings the count in the list up to date, and
   * checks again later. When everyone is gone without their leaving being seen (as when the Worker went
   * down), it starts counting the retention period from then. When the retention period has passed since
   * the last person left, it takes the room off the list and deletes everything kept.
   *
   * In a room kept for play over days it also comes when there is something to tell those whose page is
   * closed, whether or not anyone is in the room.
   */
  override async alarm(): Promise<void> {
    // Deletes again a room that could not be deleted all the way. If it is being deleted right now, the
    // alarm waits for that to end and comes back.
    const deleting = this.deletingRoomKey();
    if (deleting !== null && this.deleting) {
      await this.ctx.storage.setAlarm(Date.now() + WIPE_RETRY_MS);
      return;
    }
    if (deleting !== null) return this.wipe(deleting);
    // Removes the seats whose token has run out. When the last one was removed, the alarm for the
    // retention period has been set, as when someone leaves.
    const seated = this.engine.seats().length;
    this.engine.expireSeats();
    if (seated > 0 && this.engine.seats().length === 0) return;
    const room = this.roomRow();
    if (room) this.engine.notices.tellDue();
    if (room && this.engine.seats().length > 0) {
      this.engine.dropStrayCursors();
      await this.ctx.storage.setAlarm(this.engine.nextCheckAt());
      this.lobbyChanged(room.room_key);
      return;
    }
    if (room && room.emptied_at === null) {
      this.emptied();
      this.lobbyChanged(room.room_key);
      return;
    }
    // The alarm may have come for what there was to tell, or have been set for fewer days than now.
    if (room && this.kept() && (room.emptied_at as number) + this.retentionMs() > Date.now()) {
      await this.ctx.storage.setAlarm(this.emptyAlarmAt(room.emptied_at as number));
      return;
    }
    await this.wipe(room?.room_key ?? null);
  }

  /** When the alarm of a room nobody is in comes: once its retention period is over, or something is to be told. */
  private emptyAlarmAt(emptiedAt: number): number {
    return Math.min(emptiedAt + this.retentionMs(), this.engine.notices.nextAt() ?? Infinity);
  }

  /**
   * Takes the room off the list and deletes all of its assets, everything kept, and the alarm. When an
   * asset is missed, the room is no longer in the list, so the sweep that comes with uploads picks it up.
   */
  private async wipe(roomKey: string | null): Promise<void> {
    this.deleting = true;
    try {
      if (roomKey) {
        // Writes first that the deletion has begun, so that even if it fails partway or the Worker goes
        // down, the room does not go back to one that can be joined. The alarm that comes to delete the
        // rest after a crash is also set before asking anything outside (the old alarm may be the end of
        // the retention period).
        const sql = this.ctx.storage.sql;
        sql.exec('CREATE TABLE IF NOT EXISTS deleting (room_key TEXT NOT NULL)');
        sql.exec('DELETE FROM deleting');
        sql.exec('INSERT INTO deleting (room_key) VALUES (?)', roomKey);
        await this.ctx.storage.setAlarm(Date.now() + WIPE_RETRY_MS);
        await this.lobby().remove(roomKey);
        await deleteRoomAssets(this.env.ASSETS, roomKey).catch((err: unknown) =>
          console.error('Room asset deletion failed:', err)
        );
      }
      this.engine.stopFlushing();
      this.storeCache = null;
      this.watchingReady = false;
      this.barredReady = false;
      this.handheldReady = false;
      this.voiceReady = false;
      this.pushReady = false;
      this.pushAddresses = null;
      this.madeKept = undefined;
      this.pushRoom = undefined;
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
    } catch (err) {
      // It could not be deleted all the way, as when it could not be taken off the list. The alarm comes
      // back to delete it again.
      console.error('Room deletion failed, to be tried again:', err);
      await this.ctx.storage.setAlarm(Date.now() + WIPE_RETRY_MS);
    } finally {
      this.deleting = false;
    }
  }

  /** The key of a room whose deletion began and has not finished. Null when there is none. */
  private deletingRoomKey(): string | null {
    const sql = this.ctx.storage.sql;
    const exists = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deleting'").toArray();
    if (exists.length === 0) return null;
    // Just one row is written when the deletion begins, and the whole table goes when it ends.
    return sql.exec<{ room_key: string }>('SELECT room_key FROM deleting').one().room_key;
  }

  // ---- What RoomEngine is given ----

  connections(): WebSocket[] {
    return this.ctx.getWebSockets();
  }

  seatOf(ws: WebSocket): Seat | null {
    return ws.deserializeAttachment() as Seat | null;
  }

  setSeat(ws: WebSocket, seat: Seat): void {
    ws.serializeAttachment(seat);
  }

  addressOf(ws: WebSocket): string | undefined {
    return this.ctx.getTags(ws)[0];
  }

  pingedAt(ws: WebSocket): number | null {
    return this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null;
  }

  send(ws: WebSocket, frame: Uint8Array): void {
    try {
      ws.send(frame);
    } catch {
      // It is closing. webSocketClose counts it as having left.
    }
  }

  close(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  room(): RoomFacts | null {
    const row = this.roomRow();
    if (!row) return null;
    const { password_salt: salt, password_hash: hash } = row;
    return { roomKey: row.room_key, password: salt && hash ? { salt, hash } : null };
  }

  wiping(): boolean {
    return this.deleting;
  }

  store(): RoomStore {
    this.storeCache ??= openStore(this.ctx.storage);
    return this.storeCache;
  }

  /** The role of each person who logged in. Kept in the seats table. */
  readonly roles: RoleBook = {
    roleOf: (userId) =>
      this.ctx.storage.sql.exec<{ role: PeerRole }>('SELECT role FROM seats WHERE user_id = ?', userId).toArray()[0]
        ?.role ?? null,
    add: (userId, role) => {
      this.ctx.storage.sql.exec('INSERT INTO seats (user_id, role) VALUES (?, ?)', userId, role);
    },
    set: (userId, role) => {
      this.ctx.storage.sql.exec('UPDATE seats SET role = ? WHERE user_id = ?', role, userId);
      this.watchingTable().exec('DELETE FROM watching WHERE user_id = ?', userId);
    },
    gameMasterCount: () =>
      this.ctx.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM seats WHERE role = 'gm'").one().count,
    isWatching: (userId) =>
      this.watchingTable().exec('SELECT 1 FROM watching WHERE user_id = ?', userId).toArray().length > 0,
    setWatching: (userId, watching) => {
      if (watching) this.watchingTable().exec('INSERT OR IGNORE INTO watching (user_id) VALUES (?)', userId);
      else this.watchingTable().exec('DELETE FROM watching WHERE user_id = ?', userId);
    },
  };

  /**
   * The SQL of the room, with the table of those watching as a guest made. A room made before there
   * was watching has none, so it is made the first time it is asked for.
   */
  private watchingTable(): SqlStorage {
    const sql = this.ctx.storage.sql;
    if (!this.watchingReady) {
      sql.exec('CREATE TABLE IF NOT EXISTS watching (user_id TEXT PRIMARY KEY)');
      this.watchingReady = true;
    }
    return sql;
  }

  /** Those a GM keeps out. Kept in the barred table, whose rows are in the order they were added. */
  readonly barred: BarredBook = {
    has: (userId) =>
      this.hasBarredTable() &&
      this.ctx.storage.sql.exec('SELECT 1 FROM barred WHERE user_id = ?', userId).toArray().length > 0,
    hasMark: (mark) =>
      this.hasBarredTable() &&
      this.ctx.storage.sql.exec('SELECT 1 FROM barred WHERE mark = ?', mark).toArray().length > 0,
    list: () =>
      this.hasBarredTable()
        ? this.ctx.storage.sql
            .exec<{ userId: string; name: string; barredAt: number }>(
              'SELECT user_id AS userId, name, barred_at AS barredAt FROM barred ORDER BY id'
            )
            .toArray()
        : [],
    add: ({ userId, name, barredAt }, mark) => {
      const sql = this.ctx.storage.sql;
      if (!this.hasBarredTable()) {
        sql.exec(`CREATE TABLE barred (
          id INTEGER PRIMARY KEY,
          user_id TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          barred_at INTEGER NOT NULL,
          mark TEXT
        )`);
        this.barredReady = true;
      }
      sql.exec('INSERT INTO barred (user_id, name, barred_at, mark) VALUES (?, ?, ?, ?)', userId, name, barredAt, mark);
    },
    // Asked only of someone kept out, so the table is there.
    remove: (userId) => {
      this.ctx.storage.sql.exec('DELETE FROM barred WHERE user_id = ?', userId);
    },
  };

  /**
   * Whether the room has the table of those kept out. It is made the first time someone is, so that the
   * rooms that never keep anyone out are not given it by the hellos that ask.
   */
  private hasBarredTable(): boolean {
    this.barredReady ||=
      this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'barred'").toArray()
        .length > 0;
    return this.barredReady;
  }

  /** The codes that let phones in. Kept in the handheld table, one to a row in JSON. */
  readonly handhelds: HandheldBook = {
    list: () =>
      this.hasHandheldTable()
        ? this.ctx.storage.sql
            .exec<{ shown: string }>('SELECT shown FROM handheld ORDER BY rowid')
            .toArray()
            .map(({ shown }) => JSON.parse(shown) as ShownCode)
        : [],
    put: (shown) => {
      const sql = this.ctx.storage.sql;
      if (!this.hasHandheldTable()) {
        sql.exec('CREATE TABLE handheld (code TEXT PRIMARY KEY, shown TEXT NOT NULL)');
        this.handheldReady = true;
      }
      sql.exec(
        'INSERT INTO handheld (code, shown) VALUES (?, ?) ON CONFLICT (code) DO UPDATE SET shown = excluded.shown',
        shown.code,
        JSON.stringify(shown)
      );
    },
    // Asked only of a code that is kept, so the table is there.
    remove: (code) => {
      this.ctx.storage.sql.exec('DELETE FROM handheld WHERE code = ?', code);
    },
  };

  /** Whether the room has the table of the codes, made the first time a seat shows one, as that of those kept out. */
  private hasHandheldTable(): boolean {
    this.handheldReady ||=
      this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'handheld'").toArray()
        .length > 0;
    return this.handheldReady;
  }

  /**
   * The key that checks tokens. Rooms can be made only on a Worker with login set up, but when login
   * is taken away later, this is null. Meanwhile tokens are neither checked nor made (guests can still
   * come in).
   */
  sessionSecret(): string | null {
    return parseConfig(this.env).login?.sessionSecret ?? null;
  }

  /** One PUT can store up to the limit for each type. */
  assetUploadPolicy(): null {
    return null;
  }

  /**
   * While people are in the room, it is checked on, not deleted. The row is written only when the
   * room was empty, not each time someone more comes in.
   */
  occupied(nextCheckAt: number): void {
    this.ctx.storage.sql.exec('UPDATE room SET emptied_at = NULL WHERE emptied_at IS NOT NULL');
    void this.ctx.storage.setAlarm(nextCheckAt);
  }

  /** The next check moved, as when a token was renewed. */
  recheckAt(at: number): void {
    void this.ctx.storage.setAlarm(at);
  }

  /** Everyone has gone. The retention period is counted from here. */
  emptied(): void {
    const now = Date.now();
    this.ctx.storage.sql.exec('UPDATE room SET emptied_at = ?', now);
    void this.ctx.storage.setAlarm(this.emptyAlarmAt(now));
  }

  /**
   * What is next to be told moved. While someone is in the room, the alarm moves to it. With nobody in
   * it, it only ever moves when the alarm has come (alarm sets it again) or when an address goes, and an
   * alarm that comes for nothing does no harm.
   */
  tellAt(at: number | null): void {
    if (at !== null && this.engine.seats().length > 0) void this.ctx.storage.setAlarm(this.engine.nextCheckAt());
  }

  /** How people are told of the room while their page is closed. Worked out once: it is asked with every line. */
  push(): PushRoom | null {
    if (this.pushRoom === undefined) {
      const room = this.roomRow();
      const keys = parseConfig(this.env).push;
      this.pushRoom =
        room && keys && this.kept()
          ? {
              key: keys.publicKey,
              roomKey: room.room_key,
              roomName: room.name,
              book: this.pushBook,
              stopUrl: (token) => stopUrlOf(room.host, room.room_key, token),
              send: (address, text) =>
                sendPush(address, text, keys, async (endpoint, request) => {
                  // A Worker reaches the public internet alone. A redirect is not followed: it would lead
                  // where the address was not checked.
                  const response = await fetch(endpoint, { ...request, redirect: 'manual' });
                  await response.body?.cancel();
                  return response;
                }),
            }
          : null;
    }
    return this.pushRoom;
  }

  /** The addresses people are told at, held in memory once read. Null before. */
  private pushAddresses: Map<string, PushAddress> | null = null;
  private pushReady = false;

  /**
   * The addresses, kept in the push table with one to a row in JSON, and the turn last told to be late in
   * push_late. Made the first time either is written.
   */
  private readonly pushBook: PushBook = {
    list: () => [...this.heldAddresses().values()],
    put: (address) => {
      this.heldAddresses().set(address.token, address);
      this.pushTables().exec(
        'INSERT INTO push (token, address) VALUES (?, ?) ON CONFLICT (token) DO UPDATE SET address = excluded.address',
        address.token,
        JSON.stringify(address)
      );
    },
    remove: (token) => {
      this.heldAddresses().delete(token);
      this.pushTables().exec('DELETE FROM push WHERE token = ?', token);
    },
    // Asked and told of only once someone is told of the room, so the tables are there.
    late: () => this.ctx.storage.sql.exec<{ turn: string }>('SELECT turn FROM push_late').one().turn,
    setLate: (turn) => {
      this.ctx.storage.sql.exec('UPDATE push_late SET turn = ?', turn);
    },
  };

  private heldAddresses(): Map<string, PushAddress> {
    this.pushAddresses ??= new Map(
      this.hasPushTables()
        ? this.ctx.storage.sql
            .exec<{ token: string; address: string }>('SELECT token, address FROM push ORDER BY rowid')
            .toArray()
            .map(({ token, address }) => [token, JSON.parse(address) as PushAddress])
        : []
    );
    return this.pushAddresses;
  }

  private hasPushTables(): boolean {
    this.pushReady ||=
      this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'push_late'").toArray()
        .length > 0;
    return this.pushReady;
  }

  private pushTables(): SqlStorage {
    const sql = this.ctx.storage.sql;
    if (!this.hasPushTables()) {
      sql.exec('CREATE TABLE push (token TEXT PRIMARY KEY, address TEXT NOT NULL)');
      sql.exec('CREATE TABLE push_late (id INTEGER PRIMARY KEY CHECK (id = 1), turn TEXT NOT NULL)');
      sql.exec("INSERT INTO push_late (id, turn) VALUES (1, '')");
      this.pushReady = true;
    }
    return sql;
  }

  /** Has the address with that token told of the room no more. */
  stopPush(token: string): void {
    this.engine.notices.forget((address) => address.token === token);
  }

  /**
   * Brings the count and the GMs in the list up to date. The updates go out in order, and both are
   * worked out at the time they go out.
   * When the room has been deleted by then, nothing goes out.
   */
  lobbyChanged(roomKey: string): void {
    this.lobbyQueue = this.lobbyQueue
      .then(async () => {
        if (!this.roomRow()) return;
        const gameMasters = this.ctx.storage.sql
          .exec<{ user_id: string }>("SELECT user_id FROM seats WHERE role = 'gm'")
          .toArray()
          .map((row) => row.user_id);
        await this.lobby().setMembers(roomKey, this.engine.headCount());
        await this.lobby().setGameMasters(roomKey, gameMasters);
      })
      .catch((err: unknown) => console.error('Lobby update failed:', err));
    this.ctx.waitUntil(this.lobbyQueue);
  }

  /**
   * Writes one data point to Workers Analytics Engine for something that happened in the room. The index
   * is the room key; the blobs are the Worker's host name, the event and its detail (the role, why the
   * connection closed, the game system); the double is its amount (the number of people, the seconds
   * connected, the number of changes written, the milliseconds a roll took). Nothing is written once
   * the room is gone.
   */
  record(event: RoomEvent, detail: string, value: number): void {
    const room = this.roomRow();
    if (!room) return;
    this.env.METRICS.writeDataPoint({
      indexes: [room.room_key],
      blobs: [room.host, event, detail],
      doubles: [value],
    });
  }

  listed(): Promise<void> {
    return this.lobbyQueue;
  }

  bans(): Promise<BanList> {
    return this.banned.fresh();
  }

  defer(work: Promise<unknown>): void {
    this.ctx.waitUntil(work);
  }

  // ---- The room's row ----

  /** The room's row, or null when it has not been made or is gone. */
  private roomRow(): RoomRow | null {
    const sql = this.ctx.storage.sql;
    const tables = sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('room', 'deleting')")
      .toArray()
      .map((table) => table.name);
    // A room whose deletion has begun counts as gone, even when it is not deleted all the way.
    if (!tables.includes('room') || tables.includes('deleting')) return null;
    return sql
      .exec<RoomRow>('SELECT room_key, room_id, name, password_salt, password_hash, host, emptied_at FROM room')
      .one();
  }

  private retentionMs(): number {
    const kept = this.kept();
    return (kept ? kept.days * DAY_SECONDS : parseConfig(this.env).roomRetentionSeconds) * 1000;
  }

  /**
   * How long the room is kept for play over days, as the settings now have it, or as they had it when it
   * was made once the room server keeps no more such rooms. Null for any other room.
   */
  kept(): KeptRooms | null {
    if (this.madeKept === undefined) {
      const sql = this.ctx.storage.sql;
      const made = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kept_room'").toArray();
      this.madeKept =
        made.length > 0 ? { days: sql.exec<{ days: number }>('SELECT days FROM kept_room').one().days } : null;
    }
    return this.madeKept && { days: parseConfig(this.env).kept?.days ?? this.madeKept.days };
  }

  private lobby() {
    return this.env.LOBBY.getByName(LOBBY_NAME);
  }
}
