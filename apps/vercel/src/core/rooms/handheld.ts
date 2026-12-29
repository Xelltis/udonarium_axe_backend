import { createHash } from 'node:crypto';

import { HANDHELD_CODE_SECONDS, HANDHELD_PASS_SECONDS, MAX_HANDHELD_CODES } from '../../../contracts/protocol.js';
import type { HandheldPass, HandheldRequest, HandheldWay } from '../../../contracts/protocol.js';
import type { Seat } from './host.js';

// The codes that let a phone in (HandheldRequest). The room keeps them with itself, so that a phone comes
// back by its code though the room server slept or went down meanwhile.

/** A code a seat shows, as the room keeps it. */
export interface ShownCode {
  code: string;
  way: HandheldWay;
  /** The user id of whoever showed it. */
  userId: string;
  /** Their account (`discord:<ID>`): only seats logged in show codes. */
  accountKey: string;
  /** When it runs out (Unix milliseconds). */
  until: number;
  /** The digest of the pass of the phone that has it, or null while nobody has read it. */
  pass: string | null;
  /** For a seat code, the user id its phone was last let in under. Null until then, and for a screen code. */
  heldBy: string | null;
}

/** The codes of the room. Read and written synchronously, as RoleBook is. */
export interface HandheldBook {
  list(): ShownCode[];
  /** Adds a code, or replaces the one of the same code. */
  put(code: ShownCode): void;
  remove(code: string): void;
}

/** The codes still good, with those that have run out taken out of the book. */
export const standingCodes = (book: HandheldBook): ShownCode[] => {
  const now = Date.now();
  return book.list().filter((shown) => {
    if (shown.until > now) return true;
    book.remove(shown.code);
    return false;
  });
};

/**
 * Whether a seat may show a code that is not shown yet: a GM or a player who is no phone, a code for a
 * seat of its own only a GM, and no more than MAX_HANDHELD_CODES for one person.
 */
export const mayShow = (seat: Seat, way: HandheldWay, codes: readonly ShownCode[]): boolean =>
  !seat.handheld &&
  (seat.role === 'gm' || (seat.role === 'pl' && way === 'screen')) &&
  codes.filter((shown) => shown.userId === seat.userId).length < MAX_HANDHELD_CODES;

/** A code as it is kept once shown, before anybody reads it. */
export const shownCode = (seat: Seat, { code, way }: HandheldRequest): ShownCode => ({
  code,
  way,
  userId: seat.userId,
  accountKey: seat.accountKey as string,
  until: Date.now() + HANDHELD_CODE_SECONDS * 1000,
  pass: null,
  heldBy: null,
});

/**
 * The code a phone comes in by, as it is to be kept once the phone is in, or why it is not let in. The
 * first phone to come by a code has it from then on, known by its pass; only a digest of that is kept.
 * isGameMaster tells whether the room keeps someone as a GM: a seat of its own is let in by a GM's code
 * alone, so one shown by someone who has not been one since is no good until it has been read.
 */
export const readCode = (
  codes: readonly ShownCode[],
  { code, pass }: HandheldPass,
  userId: string,
  isGameMaster: (userId: string) => boolean
): ShownCode | 'handheld-unknown' | 'handheld-used' => {
  const shown = codes.find((each) => each.code === code);
  if (!shown || (shown.way === 'screen' && shown.userId !== userId)) return 'handheld-unknown';
  const digest = createHash('sha256').update(pass).digest('base64url');
  if (shown.pass !== null && shown.pass !== digest) return 'handheld-used';
  if (shown.pass === null && shown.way === 'seat' && !isGameMaster(shown.userId)) return 'handheld-unknown';
  return {
    ...shown,
    until: shown.pass === null ? Date.now() + HANDHELD_PASS_SECONDS * 1000 : shown.until,
    pass: digest,
    heldBy: shown.way === 'seat' ? userId : null,
  };
};
