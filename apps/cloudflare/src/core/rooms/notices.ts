import {
  CHAT_MESSAGE_ALIAS,
  DICE_BOT_SENDER,
  MAX_PUSHES_PER_HOUR,
  MAX_PUSH_ADDRESSES,
  TURN_STATE_ALIAS,
  VOTE_ALIAS,
} from '../../../contracts/protocol.js';
import type {
  ObjectContext,
  PeerRole,
  PushNotice,
  PushNoticeKind,
  PushRequest,
  PushWishes,
} from '../../../contracts/protocol.js';
import type { BanList } from '../moderation/bans.js';
import { isPushEndpoint } from '../push/endpoint.js';
import type { BrowserKeys, PushOutcome } from '../push/web-push.js';
import { callsByName, noticeText, quietUntil, speakerOf } from '../push/wishes.js';
import type { RoomStore, Seat } from './host.js';
import { ROLL_TIME_TOLERANCE_MS } from './limits.js';
import { attributesOf } from './objects.js';
import { viewKind } from './visibility.js';

// Telling people of a room kept for play over days while their page is closed (PushRequest): the
// addresses of their browsers, what of the room concerns whom, and when it may be told.

const HOUR_MS = 60 * 60 * 1000;

/** The longest a turn may be given (hours). Anything longer counts as no limit. */
const MAX_TURN_HOURS = 24 * 365;

/** A notice before it is known which address it goes to. */
type Told = Pick<PushNotice, 'kind' | 'by' | 'words'>;

/** A browser told of the room, as the room keeps it. */
export interface PushAddress {
  /** What the URL that has it told no more ends in. It cannot be guessed. */
  token: string;
  userId: string;
  accountKey: string;
  /** The peer id of the seat it was asked from, for votes: they name whom they ask by it. */
  peerId: string;
  /** The name the person went by when they were last in the room. */
  name: string;
  endpoint: string;
  keys: BrowserKeys;
  wishes: PushWishes;
  /** When it was first asked for (Unix milliseconds). */
  at: number;
  /** The hour its notices are counted in: when it began, and how many were sent since. */
  hour: { start: number; sent: number };
  /** What waits to be told: the latest thing, and how many more there were. Null when nothing does. */
  held: { told: Told; more: number } | null;
}

/** The addresses of the room, and the turn its GMs were last told is late. Read and written synchronously. */
export interface PushBook {
  list(): readonly PushAddress[];
  /** Adds an address, or replaces the one of the same token. */
  put(address: PushAddress): void;
  remove(token: string): void;
  /** The turnStart of the turn that was last told to be late. Empty when none was. */
  late(): string;
  setLate(turnStart: string): void;
}

/** What a room server that sends notices gives a room kept for play over days. */
export interface PushRoom {
  /** The public key browsers subscribe with. */
  key: string;
  roomKey: string;
  roomName: string;
  book: PushBook;
  /** The URL that has the address with that token told no more. */
  stopUrl(token: string): string;
  /** Sends a notice, as JSON. Never fails. */
  send(address: PushAddress, text: string): Promise<PushOutcome>;
}

/** What the notices look at in the room. */
export interface NoticeRoom {
  /** Null in a room nobody is told of while their page is closed. */
  push(): PushRoom | null;
  store(): RoomStore;
  /** Those in the room now. */
  seated(): Seat[];
  /** The role someone who is not in the room would come back in. */
  roleOf(userId: string): PeerRole;
  /** The name on the cursor of someone in the room. Empty when they have none. */
  nameOf(userId: string): string;
  /** The value of the data element at that path under an object. */
  valueOf(owner: string, path: readonly string[]): string | null;
  bans(): BanList | Promise<BanList>;
  defer(work: Promise<unknown>): void;
  /** Something is next to be told at that time (Unix milliseconds), or nothing is (null). */
  tellAt(at: number | null): void;
}

/** The kinds of object the notices are about. */
const TOLD_OF: ReadonlySet<string> = new Set([CHAT_MESSAGE_ALIAS, TURN_STATE_ALIAS, VOTE_ALIAS]);

/** The digest at the end of a phone's peer id taken off, which leaves that of the person's other seat. */
const seatPeerId = (peerId: string): string => peerId.replace(/-\w{7}$/, '-');

/**
 * Whether something happened just now, by the clock of whoever wrote it. Loading a saved room writes its
 * old lines, turn and vote anew, which are no news.
 */
const isNews = (at: unknown): boolean => typeof at === 'number' && Math.abs(Date.now() - at) <= ROLL_TIME_TOLERANCE_MS;

/** Whose turn began and when, out of a turnStart. Null for an empty or unreadable one. */
const turnOf = (turnStart: unknown): { piece: string; at: number } | null => {
  const said = /^(.+)@(\d+)$/s.exec(typeof turnStart === 'string' ? turnStart : '');
  return said && { piece: said[1], at: Number(said[2]) };
};

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export class Notices {
  /** When something is next to be told, as the room server was last told. Undefined until it has been. */
  private next: number | null | undefined;
  /** The notices on their way to the push services. */
  private sending: Promise<unknown> = Promise.resolve();

  constructor(private readonly room: NoticeRoom) {}

  /** Whether a write of that kind may be one to tell of, so that what it replaces is to be looked at. */
  watches(aliasName: string): boolean {
    return TOLD_OF.has(aliasName) && this.addresses.length > 0;
  }

  /** Settles once the notices sent so far have been taken, and the addresses that are no more forgotten. */
  async settled(): Promise<void> {
    await this.sending;
  }

  /** Every address of the room. None where nobody is told of it. */
  private get addresses(): readonly PushAddress[] {
    return this.room.push()?.book.list() ?? [];
  }

  /** The addresses of those not in the room now. */
  private absent(): readonly PushAddress[] {
    const here = new Set(this.room.seated().map(({ userId }) => userId));
    return this.addresses.filter(({ userId }) => !here.has(userId));
  }

  // ---- The addresses ----

  /** Someone in the room has a browser of theirs told of it, or no more. */
  ask(seat: Seat, { endpoint, keys, wishes }: PushRequest): void {
    const push = this.room.push();
    if (!push || !seat.account) return;
    const { book } = push;
    const theirs = () => this.addresses.filter(({ userId }) => userId === seat.userId);
    const known = this.addresses.filter((address) => address.endpoint === endpoint);
    const mine = known.find(({ userId }) => userId === seat.userId);
    if (keys === null) {
      if (mine) this.forget(({ token }) => token === mine.token);
      return;
    }
    if (!isPushEndpoint(endpoint)) return;
    // A browser is one person's at a time: whoever was logged in on it before is told there no more.
    for (const { token } of known) if (token !== mine?.token) book.remove(token);
    book.put({
      token: mine?.token ?? Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
      userId: seat.userId,
      accountKey: seat.accountKey as string,
      peerId: seatPeerId(seat.peerId),
      // A phone has no cursor, so the name may be the one they went by when they were here before.
      name: this.room.nameOf(seat.userId) || (theirs().at(-1)?.name ?? ''),
      endpoint,
      keys,
      wishes: wishes as PushWishes,
      at: mine?.at ?? Date.now(),
      hour: mine?.hour ?? { start: 0, sent: 0 },
      held: null,
    });
    const oldest = theirs().sort((a, b) => a.at - b.at);
    for (const { token } of oldest.slice(0, -MAX_PUSH_ADDRESSES)) book.remove(token);
    this.reschedule();
  }

  /** Has the addresses that match told no more. */
  forget(matches: (address: PushAddress) => boolean): void {
    const push = this.room.push();
    if (!push) return;
    for (const { token } of this.addresses.filter(matches)) push.book.remove(token);
    this.reschedule();
  }

  /** Someone has come in: what waited to be told to them, they now see for themselves. */
  entered(userId: string): void {
    this.rewrite(userId, (address) => (address.held ? { ...address, held: null } : address));
    this.reschedule();
  }

  /** A seat is leaving, its cursor with it: the name on it is remembered, for lines that call them. */
  left(userId: string, name: string): void {
    if (name !== '') this.rewrite(userId, (address) => (address.name === name ? address : { ...address, name }));
  }

  private rewrite(userId: string, change: (address: PushAddress) => PushAddress): void {
    const push = this.room.push();
    if (!push) return;
    for (const address of this.addresses.filter((each) => each.userId === userId)) {
      const changed = change(address);
      if (changed !== address) push.book.put(changed);
    }
  }

  // ---- What there is to tell ----

  /** Something was written: tells those not in the room of what in it concerns them. */
  written(context: ObjectContext, before: ObjectContext | null): void {
    const { aliasName } = context;
    if (aliasName === CHAT_MESSAGE_ALIAS) {
      if (!before) this.lineSaid(context);
    } else if (aliasName === VOTE_ALIAS) {
      this.voteBegan(context, before);
    } else {
      this.turnMoved(context, before);
      this.reschedule();
    }
  }

  /** A line: a whisper to someone, or one that calls them by name. Neither what a tool or a dice bot says. */
  private lineSaid(line: ObjectContext): void {
    const { from, to, tag, timestamp, name } = attributesOf(line);
    if (!isNews(timestamp) || from === DICE_BOT_SENDER || text(tag).split(/\s+/).includes('system')) return;
    const said = text(line.syncData.value);
    for (const [userId, addresses] of this.byPerson()) {
      if (from === userId || !this.sees(line.identifier, userId)) continue;
      const kind = text(to).trim() !== '' ? 'whisper' : 'called';
      if (kind === 'called' && !callsByName(said, this.namesOf(userId, addresses))) continue;
      this.tell(addresses, { kind, by: speakerOf(text(name)), words: said });
    }
  }

  /** The turn has come to a character: tells whoever plays it. */
  private turnMoved(state: ObjectContext, before: ObjectContext | null): void {
    const { turnStart } = state.syncData;
    const turn = turnOf(turnStart);
    if (!turn || turnStart === before?.syncData.turnStart || !isNews(turn.at)) return;
    const piece = this.room.store().lookup(turn.piece)?.view;
    if (piece?.kind !== 'piece' || piece.npc) return;
    const theirs = this.absent().filter(({ userId }) => userId === piece.owner);
    this.tell(theirs, { kind: 'turn', by: this.nameOfPiece(turn.piece) });
  }

  /** A vote or a roll call has begun: tells those it asks. */
  private voteBegan(vote: ObjectContext, before: ObjectContext | null): void {
    const { voteId, isFinish, initTimeStamp, targetPeerId, voteTitle } = vote.syncData;
    if (voteId === before?.syncData.voteId || isFinish === true || !isNews(initTimeStamp)) return;
    const asked: unknown[] = Array.isArray(targetPeerId) ? targetPeerId : [];
    const theirs = this.absent().filter(({ peerId }) => asked.includes(peerId));
    this.tell(theirs, { kind: 'asked', by: text(voteTitle) });
  }

  /** The addresses of those not in the room, for each person. */
  private byPerson(): Map<string, PushAddress[]> {
    const people = new Map<string, PushAddress[]>();
    for (const address of this.absent()) people.set(address.userId, [...(people.get(address.userId) ?? []), address]);
    return people;
  }

  /** Whether someone who is not in the room would see all of an object if they were. */
  private sees(identifier: string, userId: string): boolean {
    const viewer = { userId, role: this.room.roleOf(userId) };
    return viewKind(identifier, viewer, this.room.store().lookup) === 'full';
  }

  /** What a line may call someone by: their own name, and those of the characters they play. */
  private namesOf(userId: string, addresses: readonly PushAddress[]): string[] {
    const store = this.room.store();
    const pieces = store.identifiers().filter((identifier) => {
      const view = store.lookup(identifier)?.view;
      return view?.kind === 'piece' && view.owner === userId && !view.npc;
    });
    return [
      ...addresses.map(({ name }) => name),
      ...pieces.map((piece) => this.room.valueOf(piece, ['common', 'name']) ?? ''),
    ];
  }

  /** The name of a character as a notice gives it: nothing where its name is hidden. */
  private nameOfPiece(identifier: string): string {
    const piece = this.room.store().get(identifier);
    if (!piece || attributesOf(piece).hideName === true) return '';
    return this.room.valueOf(identifier, ['common', 'name']) ?? '';
  }

  // ---- A turn past its hours ----

  /** The turn being taken, and when it is past its hours. Null for one without a limit, or told of already. */
  private lateTurn(push: PushRoom): { turnStart: string; piece: string; at: number } | null {
    const state = this.room.store().get(TURN_STATE_ALIAS);
    if (state?.aliasName !== TURN_STATE_ALIAS) return null;
    const { turnStart, turnHours, currentIdentifier } = state.syncData;
    const turn = turnOf(turnStart);
    if (!turn || turn.piece !== currentIdentifier || turnStart === push.book.late()) return null;
    if (typeof turnHours !== 'number' || !(turnHours > 0 && turnHours <= MAX_TURN_HOURS)) return null;
    return { turnStart: turnStart as string, piece: turn.piece, at: turn.at + turnHours * HOUR_MS };
  }

  /** The addresses of the GMs who are told of a late turn: those who chose to be told of what is asked of them. */
  private lateListeners(push: PushRoom): PushAddress[] {
    return push.book
      .list()
      .filter(({ userId, wishes }) => wishes.kinds.includes('asked') && this.room.roleOf(userId) === 'gm');
  }

  // ---- Telling it ----

  /**
   * Tells what has come due: what was held back for the hour or for the quiet hours, and a turn past its
   * hours, once for each turn. The room server calls it at the time told to tellAt, or a little later.
   */
  tellDue(): void {
    const push = this.room.push();
    if (!push || push.book.list().length === 0) return;
    const now = Date.now();
    const late = this.lateTurn(push);
    if (late && late.at <= now) {
      push.book.setLate(late.turnStart);
      const listeners = new Set(this.lateListeners(push).map(({ token }) => token));
      const absent = this.absent().filter(({ token }) => listeners.has(token));
      this.tell(absent, { kind: 'late', by: this.nameOfPiece(late.piece) });
    }
    for (const address of this.absent()) {
      if (address.held && this.dueAt(address, now) <= now) {
        this.send(push, address, address.held.told, address.held.more, now);
      }
    }
    this.reschedule();
  }

  /** When something is next to be told. Null when nothing is. */
  nextAt(): number | null {
    const push = this.room.push();
    if (!push || push.book.list().length === 0) return null;
    const now = Date.now();
    const held = push.book.list().flatMap((address) => (address.held ? [this.dueAt(address, now)] : []));
    const late = this.lateListeners(push).length > 0 ? this.lateTurn(push) : null;
    const times = late ? [...held, late.at] : held;
    return times.length > 0 ? Math.min(...times) : null;
  }

  private reschedule(): void {
    if (!this.room.push()) return;
    const next = this.nextAt();
    if (next === this.next) return;
    this.next = next;
    this.room.tellAt(next);
  }

  /** The earliest an address may be told something: once its quiet hours are over, and its hour has room. */
  private dueAt({ wishes, hour }: PushAddress, now: number): number {
    const full = hour.sent >= MAX_PUSHES_PER_HOUR && now < hour.start + HOUR_MS;
    return Math.max(now, quietUntil(wishes, now) ?? 0, full ? hour.start + HOUR_MS : 0);
  }

  /** Tells each address that wants to hear of it, or holds it back until it may be told. */
  private tell(addresses: readonly PushAddress[], told: Told): void {
    const push = this.room.push() as PushRoom;
    const now = Date.now();
    const wanted = told.kind === 'late' ? 'asked' : told.kind;
    let held = false;
    for (const address of addresses) {
      if (!address.wishes.kinds.includes(wanted)) continue;
      const { words, ...rest } = told;
      const said: Told = {
        ...rest,
        ...(words !== undefined && address.wishes.words ? { words: noticeText(words) } : {}),
      };
      const more = address.held ? address.held.more + 1 : 0;
      if (this.dueAt(address, now) > now) {
        push.book.put({ ...address, held: { told: said, more } });
        held = true;
      } else this.send(push, address, said, more, now);
    }
    if (held) this.reschedule();
  }

  private send(push: PushRoom, address: PushAddress, { kind, by, words }: Told, more: number, now: number): void {
    const { token, hour, accountKey } = address;
    const within = now < hour.start + HOUR_MS;
    push.book.put({
      ...address,
      hour: within ? { ...hour, sent: hour.sent + 1 } : { start: now, sent: 1 },
      held: null,
    });
    const notice: PushNotice = {
      kind: kind satisfies PushNoticeKind,
      room: push.roomKey,
      roomName: push.roomName,
      ...(by ? { by: noticeText(by) } : {}),
      ...(words ? { words } : {}),
      ...(more > 0 ? { more } : {}),
      stop: push.stopUrl(token),
    };
    // Someone banned since they asked is told no more, nor kept the address of.
    const sent = Promise.resolve(this.room.bans())
      .then((bans) => (bans.accountBan(accountKey) ? 'gone' : push.send(address, JSON.stringify(notice))))
      .then((outcome) => {
        if (outcome === 'gone') this.forget((other) => other.token === token);
      });
    this.sending = Promise.all([this.sending, sent]);
    this.room.defer(sent);
  }
}
