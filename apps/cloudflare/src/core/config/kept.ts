import { check, optional, string } from 'valibot';

/** How many rooms a room server keeps for play over days at once, unless KEPT_ROOM_LIMIT says otherwise. */
export const DEFAULT_KEPT_ROOM_LIMIT = 50;

/** How many of them one account may make, unless KEPT_ROOMS_PER_ACCOUNT says otherwise. */
export const DEFAULT_KEPT_ROOMS_PER_ACCOUNT = 3;

/** The longest a room is kept once nobody is in it (days). */
export const MAX_KEPT_ROOM_DAYS = 3650;

/** Rooms kept for play over days. Unless KEPT_ROOM_DAYS is set, the room server keeps none. */
export interface KeptRoomsConfig {
  /** The days from the last person leaving until the room is deleted. */
  days: number;
  /** How many the room server keeps at once. */
  limit: number;
  /** How many of them one account may make. */
  perAccount: number;
}

/**
 * The rooms kept for play over days, added to the schema of the environment variables.
 *
 * - KEPT_ROOM_DAYS: how many days such a room stays once the last person has left. Without it, there are
 *   none.
 * - KEPT_ROOM_LIMIT: how many of them there may be at once
 * - KEPT_ROOMS_PER_ACCOUNT: how many of them one account may make
 */
export const keptEntries = {
  KEPT_ROOM_DAYS: optional(string()),
  KEPT_ROOM_LIMIT: optional(string()),
  KEPT_ROOMS_PER_ACCOUNT: optional(string()),
};

interface KeptEnv {
  KEPT_ROOM_DAYS?: string;
  KEPT_ROOM_LIMIT?: string;
  KEPT_ROOMS_PER_ACCOUNT?: string;
}

/** Whether a setting is left out, or a whole number from 1 up to most. */
const countWithin = (value: string | undefined, most = Number.MAX_SAFE_INTEGER): boolean =>
  !value || (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= most);

export const keptRoomsValid = <T extends KeptEnv>() =>
  check<T, string>(
    (env) =>
      countWithin(env.KEPT_ROOM_DAYS, MAX_KEPT_ROOM_DAYS) &&
      countWithin(env.KEPT_ROOM_LIMIT) &&
      countWithin(env.KEPT_ROOMS_PER_ACCOUNT),
    `KEPT_ROOM_DAYS (up to ${MAX_KEPT_ROOM_DAYS}), KEPT_ROOM_LIMIT and KEPT_ROOMS_PER_ACCOUNT must be whole numbers above 0`
  );

/** The rooms kept for play over days, from what has passed keptRoomsValid. Null when unset. */
export const keptRoomsOf = (env: KeptEnv): KeptRoomsConfig | null =>
  env.KEPT_ROOM_DAYS
    ? {
        days: Number(env.KEPT_ROOM_DAYS),
        limit: Number(env.KEPT_ROOM_LIMIT || DEFAULT_KEPT_ROOM_LIMIT),
        perAccount: Number(env.KEPT_ROOMS_PER_ACCOUNT || DEFAULT_KEPT_ROOMS_PER_ACCOUNT),
      }
    : null;

/** The seconds in a day. */
export const DAY_SECONDS = 24 * 60 * 60;
