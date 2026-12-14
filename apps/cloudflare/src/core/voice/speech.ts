import {
  MAX_SPEECH_CLIP_MS,
  MIN_SPEECH_CLIP_MS,
  SPEECH_ENDED_AT_SLACK_MS,
  SPEECH_SAMPLE_RATE,
} from '../../../contracts/protocol.js';
import type { PeerRole, TranscriptionState, TranscriptionStop } from '../../../contracts/protocol.js';
import type { VoiceRefusalCode } from './proxy.js';

// The clips of speech that a GM's or player's Axe sends while the room's transcription is on
// (SPEECH_PATH): how a clip is read, what the room checks before Whisper hears it, and what is done
// with what Whisper heard. The room server gives the bookkeeping (SpeechBook).

/** The bytes of a second of a clip: 16-bit mono samples. */
const BYTES_PER_SECOND = SPEECH_SAMPLE_RATE * 2;

/**
 * How long a clip is (milliseconds), or null when it is not one SPEECH_PATH takes: a WAV file of PCM,
 * mono, SPEECH_SAMPLE_RATE Hz, 16-bit, MIN_SPEECH_CLIP_MS to MAX_SPEECH_CLIP_MS long. Chunks other than
 * fmt and data are passed over.
 */
export const speechMsOf = (wav: Uint8Array): number | null => {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
  if (wav.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let pcm = false;
  // Each chunk is an id, its size and its body, padded to an even length.
  for (let at = 12; at + 8 <= wav.byteLength;) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (body + size > wav.byteLength) return null;
    if (id === 'fmt ') {
      pcm =
        size >= 16 &&
        view.getUint16(body, true) === 1 &&
        view.getUint16(body + 2, true) === 1 &&
        view.getUint32(body + 4, true) === SPEECH_SAMPLE_RATE &&
        view.getUint16(body + 14, true) === 16;
      if (!pcm) return null;
    } else if (id === 'data') {
      if (!pcm || size % 2 !== 0) return null;
      // Counted in whole milliseconds, rounded up.
      const ms = Math.ceil((size * 1000) / BYTES_PER_SECOND);
      return ms >= MIN_SPEECH_CLIP_MS && ms <= MAX_SPEECH_CLIP_MS ? ms : null;
    }
    at = body + size + (size % 2);
  }
  return null;
};

/**
 * When the speech in a clip ended (Unix milliseconds): what the clip says (SPEECH_ENDED_AT), held to
 * no earlier than SPEECH_ENDED_AT_SLACK_MS before it came and no later than when it came. When it came,
 * where the clip says nothing or not a number.
 */
export const endedAtOf = (said: string | undefined, cameAt: number): number => {
  const at = said === undefined || said.trim() === '' ? Number.NaN : Number(said);
  if (!Number.isFinite(at)) return cameAt;
  return Math.min(cameAt, Math.max(cameAt - SPEECH_ENDED_AT_SLACK_MS, Math.round(at)));
};

// ---- Whisper ----

/** The Workers AI model that turns speech into text. */
export const WHISPER = '@cf/openai/whisper-large-v3-turbo';

/**
 * A clip whose every segment Whisper thinks this likely to hold no speech is dropped: Whisper makes up
 * words (a sign-off, a thank-you) for noise it is given.
 */
export const NO_SPEECH_PROB = 0.6;

/** What Whisper is asked: to hear a WAV file in the language given, with its own detection of speech on. */
export const whisperInput = (wav: Uint8Array, language: string) => ({
  audio: Buffer.from(wav).toString('base64'),
  task: 'transcribe',
  language,
  vad_filter: true,
  // Each clip stands alone, so nothing earlier can draw Whisper into repeating it.
  condition_on_previous_text: false,
});

/** What Whisper answers, as far as it is read here. */
interface Heard {
  text?: unknown;
  segments?: unknown;
}

/** The text Whisper heard, or null when there is none worth writing. */
export const textOf = (answer: unknown): string | null => {
  const { text, segments } = (answer ?? {}) as Heard;
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (
    Array.isArray(segments) &&
    segments.length > 0 &&
    segments.every(
      (segment: unknown) =>
        (((segment as { no_speech_prob?: unknown })?.no_speech_prob ?? 0) as number) > NO_SPEECH_PROB
    )
  ) {
    return null;
  }
  return text.trim();
};

// ---- The room's side ----

type Awaitable<T> = T | Promise<T>;

/** The day (UTC) a time falls on, as the day's minutes are counted: 2026-12-15. */
export const dayOf = (at: number = Date.now()): string => new Date(at).toISOString().slice(0, 10);

/** What a room keeps for the clips of its transcription. Each room server keeps it in its own store. */
export interface SpeechBook {
  /** The role of the seat in the room now with that peer id, held by that person. Null when it is not there. */
  roleOf(peerId: string, userId: string): Awaitable<PeerRole | null>;
  /** The room's transcription as it stands. */
  state(): Awaitable<TranscriptionState>;
  /** Counts ms more of speech for today (UTC), and returns how much had been counted today before. */
  count(ms: number): Awaitable<number>;
  /** Counts a clip Whisper failed on, and returns how many it has failed on in a row. */
  failed(): Awaitable<number>;
  /**
   * Whisper heard a clip: its failures in a row are over, and what was said, if anything, is written
   * as the seat's line (RoomEngine.transcribed).
   */
  heard(peerId: string, text: string | null, endedAt: number): Awaitable<void>;
  /** Turns the transcription off, and tells everyone why (RoomEngine.stopTranscription). */
  stop(reason: TranscriptionStop): Awaitable<void>;
}

/** How many clips in a row Whisper may fail on before the transcription is turned off. */
export const MAX_SPEECH_FAILURES = 3;

/** A clip that came, once its voice token and its form have been checked. */
export interface SpeechClip {
  /** The seat that sent it, from its voice token. */
  peerId: string;
  /** The person the seat was given to, from its voice token. */
  userId: string;
  /** How long it is (milliseconds). */
  ms: number;
}

/**
 * Whether a clip is to be heard: in the language the room's speech is heard in, last when it uses up
 * the day's minutes. Or why not.
 */
export type SpeechAdmission = { language: string; last: boolean } | { refused: VoiceRefusalCode };

/**
 * Lets a clip be heard when its seat is a GM's or player's in the room now and the transcription is
 * on, counting it towards the day's minutes. The clip that uses them up is still heard, and the
 * transcription is turned off after it (speechHeard); one that comes after that turns it off.
 */
export const admitSpeech = async (
  book: SpeechBook,
  clip: SpeechClip,
  minutesPerDay: number
): Promise<SpeechAdmission> => {
  const role = await book.roleOf(clip.peerId, clip.userId);
  if (role === null) return { refused: 'not-seated' };
  if (role === 'guest') return { refused: 'not-a-player' };
  const state = await book.state();
  if (!state.on) return { refused: 'transcription-off' };
  const limit = minutesPerDay * 60_000;
  const before = await book.count(clip.ms);
  if (before >= limit) {
    await book.stop('limit');
    return { refused: 'transcription-limit' };
  }
  return { language: state.language, last: before + clip.ms >= limit };
};

/** What Whisper heard in a clip that was let in. */
export interface HeardSpeech {
  peerId: string;
  /** What was said. Null when nothing was. */
  text: string | null;
  /** When the speech ended (endedAtOf). */
  endedAt: number;
  /** The clip used up the day's minutes (SpeechAdmission). */
  last: boolean;
}

/** Writes what Whisper heard, and turns the transcription off after the clip that used up the day. */
export const speechHeard = async (book: SpeechBook, { peerId, text, endedAt, last }: HeardSpeech): Promise<void> => {
  await book.heard(peerId, text, endedAt);
  if (last) await book.stop('limit');
};

/** Whisper failed on a clip: after MAX_SPEECH_FAILURES in a row, the transcription is turned off. */
export const speechFailed = async (book: SpeechBook): Promise<void> => {
  if ((await book.failed()) >= MAX_SPEECH_FAILURES) await book.stop('failed');
};
