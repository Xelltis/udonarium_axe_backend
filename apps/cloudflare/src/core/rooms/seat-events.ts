import { HANDOUT_ROLE_ALIAS, SAFETY_SIGNALS, SeatEvent } from '../../../contracts/protocol.js';
import type { ObjectContext } from '../../../contracts/protocol.js';
import type { Seat } from './host.js';

// Which seats may send and hear the events the room passes on between seats without keeping them
// (SeatEvent in the contract). None of the rules keeps any state.

type Name = (typeof SeatEvent)[keyof typeof SeatEvent];
/** The events for everyone, or for the one they are addressed to. */
type OpenName = typeof SeatEvent.SAFETY_RESUME | typeof SeatEvent.SAFETY_LINES_ASKED | typeof SeatEvent.STAGE_LEFT;
/** All but the safety signal, which the room sends on under its own name. */
type PassedName = Exclude<Name, typeof SeatEvent.SAFETY_SIGNAL>;

const NAMES: ReadonlySet<string> = new Set(Object.values(SeatEvent));

export const isSeatEvent = (eventName: string): eventName is Name => NAMES.has(eventName);

/** Whether the data of a SAFETY_SIGNAL asks for something there is. */
export const isSafetySignal = (data: unknown): boolean =>
  (SAFETY_SIGNALS as readonly unknown[]).includes((data as { signal?: unknown } | null)?.signal);

/** What the rules look at besides the two seats. */
interface Table {
  /** An object of the room as it is stored. */
  get(identifier: string): ObjectContext | null;
  /** Whether a GM is in the room. */
  hasGameMaster(): boolean;
}

/** Whether the seat has the role of a scenario that the data of a HANDOUT_BACK names. */
const hasRole = (seat: Seat, data: unknown, table: Table): boolean => {
  const named = (data as { role?: unknown } | null)?.role;
  const role = typeof named === 'string' ? table.get(named) : null;
  return role?.aliasName === HANDOUT_ROLE_ALIAS && role.syncData.seat === seat.userId;
};

const plays = (seat: Seat) => seat.role !== 'guest';

/** Which seats may send the events for everyone. */
const OPEN: Record<OpenName, (from: Seat, table: Table) => boolean> = {
  [SeatEvent.SAFETY_RESUME]: (from, table) => from.role === 'gm' || (plays(from) && !table.hasGameMaster()),
  [SeatEvent.SAFETY_LINES_ASKED]: (from) => from.role === 'gm',
  [SeatEvent.STAGE_LEFT]: (from) => from.role === 'gm',
};

/** The events for the one seat they are addressed to, and between which seats they may go. */
const ADDRESSED: Record<
  Exclude<PassedName, OpenName>,
  (from: Seat, to: Seat, data: unknown, table: Table) => boolean
> = {
  [SeatEvent.HANDOUT_BACK]: (from, to, data, table) =>
    from.role === 'gm' || from.userId === to.userId || (to.role === 'gm' && hasRole(from, data, table)),
  [SeatEvent.HANDOUT_KEPT]: (from, to) => from.role === 'gm' && to.role === 'gm',
  [SeatEvent.HANDOUT_ASKED]: (from) => plays(from),
  [SeatEvent.HANDOUT_CHOSEN]: (from, to) => from.role === 'pl' && to.role === 'gm',
  [SeatEvent.STAGE_TALK]: (from, to) => from.role === 'pl' && to.role === 'gm',
  [SeatEvent.HANDHELD_HELLO]: () => true,
  [SeatEvent.HANDHELD_ANSWER]: () => true,
};

const isOpen = (eventName: PassedName): eventName is OpenName => Object.hasOwn(OPEN, eventName);

/**
 * Whether an event goes from that seat to the one it is addressed to, or to everyone where it is
 * addressed to nobody (to undefined).
 */
export const mayPass = (
  eventName: PassedName,
  from: Seat,
  to: Seat | undefined,
  data: unknown,
  table: Table
): boolean =>
  isOpen(eventName) ? OPEN[eventName](from, table) : to !== undefined && ADDRESSED[eventName](from, to, data, table);
