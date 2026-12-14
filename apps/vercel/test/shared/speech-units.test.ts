import { describe, expect, it } from 'vitest';
import { object, pipe, safeParse } from 'valibot';

import {
  DEFAULT_TRANSCRIPTION_LANGUAGE,
  MAX_SPEECH_CLIP_MS,
  MIN_SPEECH_CLIP_MS,
  SPEECH_ENDED_AT_SLACK_MS,
} from '../../contracts/protocol.js';
import type { PeerRole, TranscriptionState, TranscriptionStop } from '../../contracts/protocol.js';
import {
  minutesPerDayOf,
  transcriptionEntries,
  transcriptionMinutesValid,
} from '../../src/core/config/transcription.js';
import {
  MAX_SPEECH_FAILURES,
  admitSpeech,
  dayOf,
  endedAtOf,
  speechFailed,
  speechHeard,
  speechMsOf,
  textOf,
  whisperInput,
} from '../../src/core/voice/speech.js';
import type { SpeechBook } from '../../src/core/voice/speech.js';
import { chunkOf, wavOf } from './voice-helpers.js';

describe('a clip of speech', () => {
  it('is as long as its samples, in whole milliseconds rounded up', () => {
    expect(speechMsOf(wavOf(1000))).toBe(1000);
    expect(speechMsOf(wavOf(MIN_SPEECH_CLIP_MS))).toBe(MIN_SPEECH_CLIP_MS);
    expect(speechMsOf(wavOf(MAX_SPEECH_CLIP_MS))).toBe(MAX_SPEECH_CLIP_MS);
    // One sample past half a second is 500.0625 milliseconds.
    expect(speechMsOf(wavOf(500.0625))).toBe(501);
  });

  it('passes over chunks besides fmt and data, padded to an even length', () => {
    expect(speechMsOf(wavOf(1000, {}, [chunkOf('LIST', 5), chunkOf('fact', 4)]))).toBe(1000);
  });

  it('is not one unless it is a whole WAV file of PCM, mono, 16 kHz, 16-bit', () => {
    const cut = wavOf(1000).subarray(0, 1000);
    const odd = wavOf(1000);
    new DataView(odd.buffer).setUint32(40, 31_999, true);
    const notWave = wavOf(1000);
    notWave.set([0x41, 0x56, 0x49, 0x20], 8);
    const shortFmt = wavOf(1000);
    new DataView(shortFmt.buffer).setUint32(16, 14, true);
    const dataFirst = new Uint8Array([...wavOf(1000).subarray(0, 12), ...chunkOf('data', 32_000)]);
    const noData = wavOf(1000).subarray(0, 36);

    for (const wav of [
      new Uint8Array([0x52, 0x49, 0x46, 0x46]),
      notWave,
      wavOf(1000, { format: 3 }),
      wavOf(1000, { channels: 2 }),
      wavOf(1000, { rate: 48_000 }),
      wavOf(1000, { bits: 8 }),
      shortFmt,
      dataFirst,
      cut,
      odd,
      noData,
    ]) {
      expect(speechMsOf(wav)).toBeNull();
    }
  });

  it(`is not one when shorter than ${MIN_SPEECH_CLIP_MS} ms or longer than ${MAX_SPEECH_CLIP_MS} ms`, () => {
    expect(speechMsOf(wavOf(MIN_SPEECH_CLIP_MS - 1))).toBeNull();
    expect(speechMsOf(wavOf(MAX_SPEECH_CLIP_MS + 1))).toBeNull();
  });

  it('ended when it says, held within the time before it came, or when it came', () => {
    const cameAt = 1_800_000_000_000;

    expect(endedAtOf(String(cameAt - 1500.4), cameAt)).toBe(cameAt - 1500);
    expect(endedAtOf(String(cameAt + 5000), cameAt)).toBe(cameAt);
    expect(endedAtOf(String(cameAt - SPEECH_ENDED_AT_SLACK_MS - 1), cameAt)).toBe(cameAt - SPEECH_ENDED_AT_SLACK_MS);
    for (const said of [undefined, '', ' ', 'soon', 'Infinity']) expect(endedAtOf(said, cameAt)).toBe(cameAt);
  });

  it('falls on its day by UTC', () => {
    expect(dayOf(Date.UTC(2026, 11, 15, 23, 59))).toBe('2026-12-15');
    expect(dayOf(Date.UTC(2026, 11, 16, 0, 0))).toBe('2026-12-16');
    expect(dayOf()).toBe(new Date().toISOString().slice(0, 10));
  });
});

describe('Whisper', () => {
  it('is asked to hear the clip in the room’s language, each clip on its own', () => {
    expect(whisperInput(new Uint8Array([1, 2, 3]), 'en')).toEqual({
      audio: 'AQID',
      task: 'transcribe',
      language: 'en',
      vad_filter: true,
      condition_on_previous_text: false,
    });
  });

  it('is taken at its word, trimmed, unless it heard nothing or thinks every segment held no speech', () => {
    expect(textOf({ text: '  こんにちは ' })).toBe('こんにちは');
    expect(textOf({ text: 'hi', segments: [] })).toBe('hi');
    expect(textOf({ text: 'hi', segments: [{ no_speech_prob: 0.9 }, {}] })).toBe('hi');
    expect(textOf({ text: 'hi', segments: [{ no_speech_prob: 0.1 }, { no_speech_prob: 0.9 }] })).toBe('hi');
    expect(textOf({ text: 'Thank you.', segments: [{ no_speech_prob: 0.9 }, { no_speech_prob: 0.7 }] })).toBeNull();
    for (const answer of [undefined, null, {}, { text: 1 }, { text: '   ' }]) expect(textOf(answer)).toBeNull();
  });
});

/** A room's book for its clips in memory: who is seated, the transcription, and what was done. */
const speechBookOf = (roles: Record<string, PeerRole>, state: Partial<TranscriptionState> = {}) => {
  const done = {
    counted: 0,
    failures: 0,
    heard: [] as [string, string | null, number][],
    stopped: [] as TranscriptionStop[],
  };
  const book: SpeechBook = {
    roleOf: (peerId, userId) => (userId === `user-${peerId}` ? (roles[peerId] ?? null) : null),
    state: () => ({ on: true, tab: 'voice', language: DEFAULT_TRANSCRIPTION_LANGUAGE, ...state }),
    count: (ms) => {
      const before = done.counted;
      done.counted += ms;
      return before;
    },
    failed: () => ++done.failures,
    heard: (peerId, text, endedAt) => {
      done.failures = 0;
      done.heard.push([peerId, text, endedAt]);
    },
    stop: (reason) => void done.stopped.push(reason),
  };
  return { book, done };
};

const clipOf = (peerId: string, ms = 1000) => ({ peerId, userId: `user-${peerId}`, ms });

describe('a clip the room is asked to hear', () => {
  it('is heard for a GM or player in the room now, in the room’s language, and counted', async () => {
    const { book, done } = speechBookOf({ gm: 'gm', pl: 'pl' }, { language: 'en' });

    expect(await admitSpeech(book, clipOf('gm', 1500), 1)).toEqual({ language: 'en', last: false });
    expect(await admitSpeech(book, clipOf('pl', 2500), 1)).toEqual({ language: 'en', last: false });
    expect(done.counted).toBe(4000);
  });

  it('is not heard from a seat not in the room, held by someone else, or a guest’s, nor while it is off', async () => {
    const { book, done } = speechBookOf({ pl: 'pl', guest: 'guest' });
    const off = speechBookOf({ pl: 'pl' }, { on: false });

    expect(await admitSpeech(book, clipOf('nobody'), 1)).toEqual({ refused: 'not-seated' });
    expect(await admitSpeech(book, { ...clipOf('pl'), userId: 'someone-else' }, 1)).toEqual({ refused: 'not-seated' });
    expect(await admitSpeech(book, clipOf('guest'), 1)).toEqual({ refused: 'not-a-player' });
    expect(await admitSpeech(off.book, clipOf('pl'), 1)).toEqual({ refused: 'transcription-off' });
    expect([done.counted, off.done.counted]).toEqual([0, 0]);
  });

  it('that uses up the day is heard and then stops it; one after that stops it at once', async () => {
    const { book, done } = speechBookOf({ pl: 'pl' });

    const first = await admitSpeech(book, clipOf('pl', 30_000), 1);
    const last = await admitSpeech(book, clipOf('pl', 30_000), 1);
    expect(done.stopped).toEqual([]);
    await speechHeard(book, { peerId: 'pl', text: 'まとめると', endedAt: 5, last: true });
    const after = await admitSpeech(book, clipOf('pl', 1000), 1);

    expect([first, last, after]).toEqual([
      { language: DEFAULT_TRANSCRIPTION_LANGUAGE, last: false },
      { language: DEFAULT_TRANSCRIPTION_LANGUAGE, last: true },
      { refused: 'transcription-limit' },
    ]);
    expect(done.heard).toEqual([['pl', 'まとめると', 5]]);
    expect(done.stopped).toEqual(['limit', 'limit']);
  });

  it(`stops it after Whisper fails on ${MAX_SPEECH_FAILURES} in a row`, async () => {
    const { book, done } = speechBookOf({ pl: 'pl' });

    await speechFailed(book);
    await speechFailed(book);
    await speechHeard(book, { peerId: 'pl', text: null, endedAt: 1, last: false });
    for (let i = 1; i < MAX_SPEECH_FAILURES; i++) await speechFailed(book);
    expect(done.stopped).toEqual([]);
    await speechFailed(book);

    expect(done.heard).toEqual([['pl', null, 1]]);
    expect(done.stopped).toEqual(['failed']);
  });
});

describe('the transcription settings', () => {
  const schema = pipe(object(transcriptionEntries), transcriptionMinutesValid());

  it('take only a whole number of minutes, none counting as 0', () => {
    expect(safeParse(schema, {}).success).toBe(true);
    expect(safeParse(schema, { TRANSCRIPTION_MINUTES_PER_DAY: '240' }).success).toBe(true);
    expect(safeParse(schema, { TRANSCRIPTION_MINUTES_PER_DAY: '1.5' }).success).toBe(false);
    expect(minutesPerDayOf({})).toBe(0);
    expect(minutesPerDayOf({ TRANSCRIPTION_MINUTES_PER_DAY: '240' })).toBe(240);
  });
});
