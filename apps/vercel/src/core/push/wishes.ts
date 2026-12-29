import { MAX_PUSH_WORDS_LENGTH } from '../../../contracts/protocol.js';
import type { PushWishes } from '../../../contracts/protocol.js';

// What the wishes of someone told of a room while their page is closed come to: the hours they want
// quiet, and what a line calls them by.

const HOUR_MS = 60 * 60 * 1000;

/** The hour, minute and second it is in a time zone. An unknown one counts as UTC. */
const clockIn = (zone: string, now: number): [hour: number, minute: number, second: number] => {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(now);
  let clock: string;
  try {
    clock = format(zone);
  } catch {
    clock = format('UTC');
  }
  return clock.split(':').map(Number) as [number, number, number];
};

/**
 * When the quiet hours it is now in end, or null when it is in none. Over a change to or from summer time
 * it can be an hour off: whoever waits for it asks again then.
 */
export const quietUntil = ({ quietFrom, quietTo, zone }: PushWishes, now: number): number | null => {
  if (quietFrom === quietTo) return null;
  const [hour, minute, second] = clockIn(zone, now);
  const since = (hour - quietFrom + 24) % 24;
  const lasts = (quietTo - quietFrom + 24) % 24;
  if (since >= lasts) return null;
  return now - (now % 1000) - (minute * 60 + second) * 1000 + (lasts - since) * HOUR_MS;
};

const KATAKANA = /[\u30a1-\u30f6]/g;

/**
 * A text as names are looked for in it, the same as Axe's foldForSearch: full-width letters and half-width
 * kana in their plain forms, letters in lower case, and katakana as hiragana.
 */
const folded = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(KATAKANA, (kana) => String.fromCharCode(kana.charCodeAt(0) - 0x60));

/** The shortest name looked for in a line: one letter turns up in words that call nobody. */
const LEAST_NAME_LENGTH = 2;

/** Whether a line has one of the names in it. */
export const callsByName = (text: string, names: readonly string[]): boolean => {
  const said = folded(text);
  return names.some((name) => {
    const called = folded(name.trim());
    return [...called].length >= LEAST_NAME_LENGTH && said.includes(called);
  });
};

/** A text as a notice shows it: on one line, and cut short past MAX_PUSH_WORDS_LENGTH. */
export const noticeText = (text: string): string => {
  const letters = [...text.replace(/\s+/g, ' ').trim()];
  return letters.length > MAX_PUSH_WORDS_LENGTH
    ? `${letters.slice(0, MAX_PUSH_WORDS_LENGTH - 1).join('')}…`
    : letters.join('');
};

/** Who speaks, out of the name a line is shown under: a whisper's goes on with ` > ` and those it is to. */
export const speakerOf = (name: string): string => {
  const to = name.indexOf(' > ');
  return to > 0 ? name.slice(0, to) : name;
};
