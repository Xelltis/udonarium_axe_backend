import { check, integer, minValue, number, object, optional, pipe, string, transform } from 'valibot';

import {
  adminContactValid,
  adminEntries,
  adminIdsValid,
  adminStorageAlertValid,
  adminWebhookValid,
} from '../core/config/admin';
import { keptEntries, keptRoomsValid } from '../core/config/kept';
import { loginComplete, loginEntries, sessionSecretLongEnough } from '../core/config/login';
import { pushEntries, pushKeysValid } from '../core/config/push';
import { roomStorageEntries, roomStorageValid } from '../core/config/rooms';
import { transcriptionEntries, transcriptionMinutesValid } from '../core/config/transcription';
import { voiceApiUrlValid, voiceEntries, voicePairsComplete } from '../core/config/voice';

export const envSchema = pipe(
  object({
    ACCESS_CONTROL_ALLOW_ORIGIN: string(),
    ROOM_RETENTION_HOURS: pipe(string(), transform(Number), number(), integer(), minValue(1)),
    ...loginEntries,
    ...adminEntries,
    ...roomStorageEntries,
    ...keptEntries,
    ...pushEntries,
    ...voiceEntries,
    ...transcriptionEntries,
    TRANSCRIPTION_MODEL_URL: optional(string()),
  }),
  loginComplete(),
  sessionSecretLongEnough(),
  adminIdsValid(),
  adminWebhookValid(),
  adminStorageAlertValid(),
  roomStorageValid(),
  keptRoomsValid(),
  pushKeysValid(),
  adminContactValid(),
  voicePairsComplete(),
  voiceApiUrlValid(),
  transcriptionMinutesValid(),
  check((env) => {
    if (!env.TRANSCRIPTION_MODEL_URL) return true;
    try {
      return ['http:', 'https:'].includes(new URL(env.TRANSCRIPTION_MODEL_URL).protocol);
    } catch {
      return false;
    }
  }, 'TRANSCRIPTION_MODEL_URL must be an http:// or https:// URL')
);
