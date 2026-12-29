import { safeParse, summarize } from 'valibot';

import { adminContactOf, adminOf, adminStorageAlertOf, adminWebhookOf } from '../core/config/admin';
import type { AdminConfig } from '../core/config/admin';
import { keptRoomsOf } from '../core/config/kept';
import type { KeptRoomsConfig } from '../core/config/kept';
import { ConfigError, loginOf } from '../core/config/login';
import { pushKeysOf } from '../core/config/push';
import type { PushKeys } from '../core/config/push';
import { roomStorageLimitOf } from '../core/config/rooms';
import { minutesPerDayOf } from '../core/config/transcription';
import type { TranscriptionConfig } from '../core/config/transcription';
import { voiceOf } from '../core/config/voice';
import type { VoiceConfig } from '../core/config/voice';
import type { LoginConfig } from '../core/config/login';
import { envSchema } from './schema';

export { ConfigError } from '../core/config/login';
export type { LoginConfig } from '../core/config/login';

const HOUR_SECONDS = 60 * 60;

/** Turning speech into text with the Workers AI binding (AI). */
export interface WorkersAiTranscription extends TranscriptionConfig {
  /**
   * Where a model that answers as Whisper does is asked in place of Workers AI. Only for tests, which
   * put a fake model there. Null for Workers AI.
   */
  modelUrl: string | null;
}

export interface AppConfig {
  /** The Origins that rooms, assets and login take requests from. */
  allowedOrigins: string[];
  /** The seconds from the last person leaving a room until the room is deleted. */
  roomRetentionSeconds: number;
  /** The rooms kept for play over days. Null when the room server keeps none. */
  kept: KeptRoomsConfig | null;
  /** The keys notices of those rooms are sent with. Null when none are sent. */
  push: PushKeys | null;
  login: LoginConfig | null;
  /** Who may open the operator's dashboard. Null when there is no dashboard. */
  admin: AdminConfig | null;
  /** The Discord webhook the operator's alerts go to. Null when there are no alerts. */
  adminWebhook: string | null;
  /** The store's size in bytes past which the operator is told. Null when it is not counted. */
  storageAlertBytes: number | null;
  /** The most one room may keep in bytes. Null when there is no such limit. */
  roomStorageLimitBytes: number | null;
  /** Where someone the operator turned away can ask about it. Null when none is given. */
  contactUrl: string | null;
  /** The voice call through Cloudflare Realtime. Null when the room server carries none. */
  voice: VoiceConfig | null;
  /**
   * Transcription of the call, with the Workers AI binding (AI). Null without the call, or unless
   * TRANSCRIPTION_MINUTES_PER_DAY is set above 0, as Workers AI is billed for what it hears.
   */
  transcription: WorkersAiTranscription | null;
}

export const parseConfig = (env: unknown): AppConfig => {
  const result = safeParse(envSchema, env);
  if (!result.success) {
    throw new ConfigError(`Invalid environment configuration:\n${summarize(result.issues)}`);
  }
  const parsed = result.output;
  const voice = voiceOf(parsed);
  const minutesPerDay = minutesPerDayOf(parsed);

  return {
    allowedOrigins: parsed.ACCESS_CONTROL_ALLOW_ORIGIN.split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
    roomRetentionSeconds: parsed.ROOM_RETENTION_HOURS * HOUR_SECONDS,
    kept: keptRoomsOf(parsed),
    push: pushKeysOf(parsed),
    // envSchema has already checked that all three are there.
    login: loginOf(parsed),
    admin: adminOf(parsed),
    adminWebhook: adminWebhookOf(parsed),
    storageAlertBytes: adminStorageAlertOf(parsed),
    roomStorageLimitBytes: roomStorageLimitOf(parsed),
    contactUrl: adminContactOf(parsed),
    voice,
    transcription:
      voice && minutesPerDay > 0 ? { minutesPerDay, modelUrl: parsed.TRANSCRIPTION_MODEL_URL || null } : null,
  };
};
