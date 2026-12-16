import { check, optional, string } from 'valibot';

/**
 * Turning the call's speech into text with Whisper on Workers AI. Each room server adds how it reaches
 * Workers AI.
 */
export interface TranscriptionConfig {
  /** How many minutes of speech one room may have transcribed in a day (UTC). */
  minutesPerDay: number;
}

/**
 * The transcription, added to the schema of the environment variables.
 *
 * - TRANSCRIPTION_MINUTES_PER_DAY: how many minutes of speech one room may have transcribed in a day
 *   (UTC). Unset or 0: no transcription.
 */
export const transcriptionEntries = {
  TRANSCRIPTION_MINUTES_PER_DAY: optional(string()),
};

interface TranscriptionEnv {
  TRANSCRIPTION_MINUTES_PER_DAY?: string;
}

/** The minutes are a whole number. */
export const transcriptionMinutesValid = <T extends TranscriptionEnv>() =>
  check<T, string>(
    (env) => !env.TRANSCRIPTION_MINUTES_PER_DAY || /^\d+$/.test(env.TRANSCRIPTION_MINUTES_PER_DAY),
    'TRANSCRIPTION_MINUTES_PER_DAY must be a whole number of minutes'
  );

/** The minutes from what has passed transcriptionMinutesValid. 0 when unset. */
export const minutesPerDayOf = (env: TranscriptionEnv): number => Number(env.TRANSCRIPTION_MINUTES_PER_DAY ?? 0);
