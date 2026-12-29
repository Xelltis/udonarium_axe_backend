declare namespace Cloudflare {
  interface Env {
    /** The bucket that keeps each room's pictures and sounds, named by the hex SHA-256 of their contents. */
    ASSETS: R2Bucket;
    /** The rate limit that counts uploads for each sender (each /64 for IPv6). */
    UPLOAD_LIMITER: RateLimit;
    /** The rate limit that counts reads from R2 for each sender. */
    READ_LIMITER: RateLimit;
    /** The Origins that rooms, assets and login take requests from, separated by commas. `*` allows all. */
    ACCESS_CONTROL_ALLOW_ORIGIN: string;
    /** One for each room. Its name is the room key (roomKey). */
    ROOMS: DurableObjectNamespace<import('./rooms/room').RoomDurableObject>;
    /** The room list. One for each Worker. */
    LOBBY: DurableObjectNamespace<import('./rooms/lobby').LobbyDurableObject>;
    /** One for each person who logged in. Its name is `discord:<ID>`. */
    ACCOUNTS: DurableObjectNamespace<import('./auth/account').AccountDurableObject>;
    /** The operator's bans and what happened (logins, rooms made, uploads). One for each Worker. */
    MODERATION: DurableObjectNamespace<import('./moderation/store').ModerationDurableObject>;
    /**
     * The Workers Analytics Engine that records what happens in rooms (joins and leaves, why connections
     * closed, writes, dice).
     */
    METRICS: AnalyticsEngineDataset;
    /** The rate limit that counts, for each sender, how often rooms are made and connected to. */
    ROOM_LIMITER: RateLimit;
    /** The rate limit that counts logins and issued tokens for each sender. */
    AUTH_LIMITER: RateLimit;
    /** The Client ID of the Discord app. With all three login settings set, login and rooms work. */
    DISCORD_CLIENT_ID?: string;
    /** The Client Secret of the Discord app (set as a secret). */
    DISCORD_CLIENT_SECRET?: string;
    /** The key that signs tokens. A random string of 32 characters or more (set as a secret). */
    SESSION_SECRET?: string;
    /**
     * The Discord user ids of those who may open the operator's dashboard (/admin), separated by
     * commas. Without it, there is no dashboard.
     */
    ADMIN_DISCORD_IDS?: string;
    /** Those of them who may register a passkey without one they have. Set only while needed. */
    ADMIN_PASSKEY_RESET?: string;
    /**
     * The Discord webhook the operator's alerts go to (rate limits exceeded, banned senders coming back,
     * logins to the dashboard and attempts turned away). Without it, there are no alerts.
     */
    ADMIN_WEBHOOK_URL?: string;
    /** The time from the last person leaving until the room is deleted. */
    ROOM_RETENTION_HOURS: string;
    /** How many days a room kept for play over days stays once the last person has left. Without it, there are none. */
    KEPT_ROOM_DAYS?: string;
    /** How many rooms are kept for play over days at once. 50 when unset. */
    KEPT_ROOM_LIMIT?: string;
    /** How many of them one account may make. 3 when unset. */
    KEPT_ROOMS_PER_ACCOUNT?: string;
    /**
     * The public key notices of those rooms are sent with, in base64url. With it, VAPID_PRIVATE_KEY and
     * VAPID_SUBJECT set, people are told of a room kept for play over days while their page is closed.
     */
    VAPID_PUBLIC_KEY?: string;
    /** The private key of the pair, in base64url (set as a secret). */
    VAPID_PRIVATE_KEY?: string;
    /** Where a push service can reach whoever runs the Worker: a mailto: or an https: URL. */
    VAPID_SUBJECT?: string;
    /** Workers AI, which turns the call's speech into text. */
    AI: Ai;
    /** The Realtime SFU app's id. With it and REALTIME_SFU_APP_SECRET set, rooms carry a voice call. */
    REALTIME_SFU_APP_ID?: string;
    /** The Realtime SFU app's secret (set as a secret). */
    REALTIME_SFU_APP_SECRET?: string;
    /** The TURN key's id. With it and REALTIME_TURN_KEY_API_TOKEN set, the call has TURN as well as STUN. */
    REALTIME_TURN_KEY_ID?: string;
    /** The TURN key's API token (set as a secret). */
    REALTIME_TURN_KEY_API_TOKEN?: string;
    /** Where the SFU and TURN APIs are. Only for tests, which put a fake SFU there. */
    REALTIME_API_URL?: string;
    /** A model that answers as Whisper does, asked in place of Workers AI. Only for tests. */
    TRANSCRIPTION_MODEL_URL?: string;
    /** How many minutes of speech one room may have transcribed in a day (UTC). Unset or 0: no transcription. */
    TRANSCRIPTION_MINUTES_PER_DAY?: string;
    /** The SkyWay app id. With it and SKYWAY_SECRET set, the Worker issues SkyWay tokens. */
    SKYWAY_APP_ID?: string;
    /** The SkyWay app's secret key (set as a secret). */
    SKYWAY_SECRET?: string;
    /** How many lobby channels the SkyWay room list is split across. 3 when unset. */
    SKYWAY_UDONARIUM_LOBBY_SIZE?: string;
    /** How long an issued SkyWay token works, in seconds (60 to 604800). A day when unset. */
    SKYWAY_TOKEN_TTL_SECONDS?: string;
  }
}

type Env = Cloudflare.Env;
