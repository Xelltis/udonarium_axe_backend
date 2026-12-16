import {
  ACTIVITY_MS,
  MAX_ACTIVITY,
  MAX_OPERATOR_ACTIVITY,
  OPERATOR_ACTIVITY_MS,
  isOperatorStep,
} from '../core/moderation/activity.js';
import type { Activity, ModerationStore } from '../core/moderation/activity.js';
import type { Passkey } from '../core/admin/webauthn.js';
import { NO_TIGHTEN } from '../core/moderation/bans.js';
import type { Ban, BanKind, Pause, Tighten, TightenWeight, VoiceAllowance } from '../core/moderation/bans.js';
import {
  ANONYMOUS_RANK,
  MAX_REPORTS,
  MAX_REPORTS_PER_REPORTER,
  REPORTER_MS,
  REPORT_MS,
  rankOf,
  reporterOf,
} from '../core/moderation/reports.js';
import type { Report } from '../core/moderation/reports.js';
import type { StorageUsage } from '../core/moderation/storage.js';
import type { KeyOf, Redis } from './redis.js';

// Keeps the operator's bans and what happened in Redis. Does the same as the Cloudflare version's
// ModerationDurableObject.
//
//   mod:bans          HASH    "<kind>:<value>" → JSON of the ban.
//   mod:activity      ZSET    JSON of [a random id, what happened] → when it happened (milliseconds).
//                             The random id keeps two alike in the same millisecond apart. Kept to the
//                             newest MAX_ACTIVITY and to ACTIVITY_MS, and the whole set goes
//                             ACTIVITY_MS after the last write.
//   mod:operator-activity ZSET  The same for the operators' own steps, kept apart: the newest
//                             MAX_OPERATOR_ACTIVITY, for OPERATOR_ACTIVITY_MS.
//   mod:alert:<kind>  STRING  There while that kind of alert may not be sent again (for ALERT_MS).
//   mod:passkeys      HASH    credential id → JSON of an operator's passkey.
//   mod:admin-epoch   STRING  The generation of the operators' sessions (raised to end them all).
//   mod:challenge:<c> STRING  There once a passkey challenge has been answered, until it runs out.
//   mod:ended:<sid>   STRING  There once an operator has logged out of that session, until it would
//                             have run out anyway.
//   mod:pause         HASH    What the operator has stopped for now: rooms, uploads, logins ("1"), and since.
//                             With them, what it lets the rooms use of the voice call: voiceCall and
//                             voiceTranscription ("0" when stopped, missing when allowed), read along
//                             with the rest so that reading the state takes no more commands.
//   mod:storage       STRING  JSON of the store's size as last counted (once a day, by the sweep).
//   mod:tighten       HASH    How tight each rate limit is: upload, read, room, auth (1, 2, 4 or 10), and since.
//   mod:blocked       SET     The assets the operator barred from the dashboard, held with the bans.
//   mod:reports       HASH    report id → JSON of a report from a room's seat. Kept to the newest
//                             MAX_REPORTS and to REPORT_MS.
//   mod:reports:at    ZSET    The report ids by when they were made, so that the oldest go without
//                             reading every report.
//   mod:reporter:<r>  ZSET    The ids of the reports one reporter (reporterOf) made in the last
//                             REPORTER_MS, by when. It goes away REPORTER_MS after the last.
//   mod:rank:<g>      ZSET    The ids of the reports one rank (rankOf) has kept, by when. It goes
//                             away REPORT_MS after the last.
//   mod:reporters     ZSET    The ranks of accounts, highest first: the one that has kept the most
//                             (of those, the one with the oldest). Past MAX_REPORTS, the oldest of the
//                             highest goes, from whichever side holds over half.
//   mod:reporters:anonymous
//                     ZSET    The same, of senders not logged in.
//   mod:anonymous-reports
//                     ZSET    The ids of the reports of senders not logged in that are kept, by when,
//                             so that how many there are stays exact however many come at once.

const fieldOf = (kind: BanKind, value: string) => `${kind}:${value}`;

/** The time a reporter's oldest report is counted from in its place among the reporters (2025-01-01). */
const RANK_EPOCH_MS = Date.UTC(2025, 0, 1);
/** Room in a reporter's score for when its oldest report was made (milliseconds, about 31 years). */
const RANK_SPAN_MS = 1e12;

/**
 * Lets one report go when more than the cap are kept, as one step (see trimReports). It goes from
 * whichever side holds over half (senders not logged in, or accounts; past the cap one always does),
 * so that neither can push out every report of the other: the oldest of the rank highest on that
 * side, which is then put back in its place, or taken off when it has nothing left. A rank at the
 * top with nothing in it (expired, or left by a report let go by its age) is taken off on the way.
 * Answers 1 when it let one go, 0 when the cap holds or there is nothing on that side to take.
 *
 * KEYS: the reports by when, the reports of senders not logged in, the ranks of those, the ranks of
 * accounts, the reports. ARGV: the cap, the start of a rank's key, RANK_EPOCH_MS, RANK_SPAN_MS.
 * The score is passed as a whole number written out in full, which Lua would round to 14 digits.
 */
const TRIM_ONE = `
if redis.call('ZCARD', KEYS[1]) <= tonumber(ARGV[1]) then return 0 end
local side = KEYS[4]
if redis.call('ZCARD', KEYS[2]) > tonumber(ARGV[1]) / 2 then side = KEYS[3] end
while true do
  local top = redis.call('ZREVRANGE', side, 0, 0)
  if #top == 0 then return 0 end
  local rank = top[1]
  local ranked = ARGV[2] .. rank
  local popped = redis.call('ZPOPMIN', ranked)
  if #popped == 0 then
    redis.call('ZREM', side, rank)
  else
    local id = popped[1]
    redis.call('ZREM', KEYS[1], id)
    redis.call('ZREM', KEYS[2], id)
    redis.call('HDEL', KEYS[5], id)
    local oldest = redis.call('ZRANGE', ranked, 0, 0, 'WITHSCORES')
    if #oldest == 0 then
      redis.call('ZREM', side, rank)
    else
      local span = tonumber(ARGV[4])
      local since = math.min(math.max(tonumber(oldest[2]) - tonumber(ARGV[3]), 0), span - 1)
      local score = redis.call('ZCARD', ranked) * span + (span - since)
      redis.call('ZADD', side, string.format('%.0f', score), rank)
    end
    return 1
  end
end
`;

/** The store for the operator in Redis. maxReports is how many reports are kept (fewer in tests). */
export const redisModeration = (redis: Redis, key: KeyOf, maxReports = MAX_REPORTS): ModerationStore => {
  const BANS = key('mod', 'bans');
  const LOG = { key: key('mod', 'activity'), ms: ACTIVITY_MS, max: MAX_ACTIVITY };
  const OPERATOR_LOG = { key: key('mod', 'operator-activity'), ms: OPERATOR_ACTIVITY_MS, max: MAX_OPERATOR_ACTIVITY };
  const PASSKEYS = key('mod', 'passkeys');
  const EPOCH = key('mod', 'admin-epoch');
  const PAUSE = key('mod', 'pause');
  const STORAGE = key('mod', 'storage');
  const TIGHTEN = key('mod', 'tighten');
  const REPORTS = key('mod', 'reports');
  const BLOCKED = key('mod', 'blocked');
  const REPORTS_AT = key('mod', 'reports', 'at');

  /** Every report kept, newest first. Those too old are left out, and let go when the next is kept. */
  const reports = async (): Promise<Report[]> => {
    const oldest = Date.now() - REPORT_MS;
    return Object.values(await redis.hGetAll(REPORTS))
      .map((value) => JSON.parse(value) as Report)
      .filter((report) => report.at >= oldest)
      .sort((a, b) => b.at - a.at || Number(a.id > b.id) - Number(a.id < b.id));
  };

  const ACCOUNT_REPORTERS = key('mod', 'reporters');
  const ANONYMOUS_REPORTERS = key('mod', 'reporters', 'anonymous');
  const ANONYMOUS_REPORTS = key('mod', 'anonymous-reports');
  const reporterKeyOf = (reporter: string) => key('mod', 'reporter', reporter);
  const rankKeyOf = (rank: string) => key('mod', 'rank', rank);

  /**
   * Puts a rank in its place among those of its side (senders not logged in, or accounts): by how
   * many it has kept, then by how old its oldest is. Both fit in one score that a double holds exactly
   * (up to 2^53).
   */
  const rankReporter = async (rank: string): Promise<void> => {
    const side = rank.startsWith(ANONYMOUS_RANK) ? ANONYMOUS_REPORTERS : ACCOUNT_REPORTERS;
    const [oldest] = await redis.zRangeWithScores(rankKeyOf(rank), 0, 0);
    if (!oldest) {
      await redis.zRem(side, rank);
      return;
    }
    const kept = await redis.zCard(rankKeyOf(rank));
    const age = RANK_SPAN_MS - Math.min(Math.max(oldest.score - RANK_EPOCH_MS, 0), RANK_SPAN_MS - 1);
    await redis.zAdd(side, { score: kept * RANK_SPAN_MS + age, value: rank });
  };

  /** Lets reports go, from wherever they are kept. */
  const dropReports = async (ids: string[]): Promise<void> => {
    const values = await redis.hmGet(REPORTS, ids);
    const ranks = new Set<string>();
    for (const [at, value] of values.entries()) {
      // A report already gone (let go at the same moment by another instance) is nobody's.
      if (value === null) continue;
      const rank = rankOf(JSON.parse(value) as Report);
      ranks.add(rank);
      await redis.zRem(rankKeyOf(rank), ids[at] as string);
    }
    await redis.zRem(REPORTS_AT, ids);
    await redis.zRem(ANONYMOUS_REPORTS, ids);
    await redis.hDel(REPORTS, ids);
    for (const rank of ranks) await rankReporter(rank);
  };

  /**
   * Lets go of the reports made before oldest, and past MAX_REPORTS, of the oldest of the rank that
   * has kept the most on whichever side holds over half, so that a flood from many senders pushes out
   * its own reports rather than those of others.
   */
  const trimReports = async (oldest: number): Promise<void> => {
    const old = await redis.zRangeByScore(REPORTS_AT, '-inf', `(${oldest}`);
    if (old.length > 0) await dropReports(old);
    // One report at a time until the cap holds, each in one script (TRIM_ONE): trims at the same
    // moment take turns, so that none takes more than is over the cap, nor goes after the same
    // report as another, and one that finds the cap holding stops.
    const trimOne = async () =>
      (await redis.eval(TRIM_ONE, {
        keys: [REPORTS_AT, ANONYMOUS_REPORTS, ANONYMOUS_REPORTERS, ACCOUNT_REPORTERS, REPORTS],
        arguments: [String(maxReports), rankKeyOf(''), String(RANK_EPOCH_MS), String(RANK_SPAN_MS)],
      })) === 1;
    while (await trimOne());
  };

  /** Every ban in force, newest first. Those past their end are deleted on the way. */
  const bans = async (): Promise<Ban[]> => {
    const now = Date.now();
    const kept = Object.values(await redis.hGetAll(BANS)).map((value) => JSON.parse(value) as Ban);
    const ended = kept.filter((ban) => ban.expiresAt !== null && ban.expiresAt <= now);
    const endedFields = ended.map((ban) => fieldOf(ban.kind, ban.value));
    if (endedFields.length > 0) await redis.hDel(BANS, endedFields);
    return kept
      .filter((ban) => !ended.includes(ban))
      .sort((a, b) => b.createdAt - a.createdAt || Number(a.value > b.value) - Number(a.value < b.value));
  };

  /** What is stopped, and what the rooms may use of the voice call, kept in one hash. */
  const stopped = async (): Promise<{ pause: Pause; voice: VoiceAllowance }> => {
    const kept = await redis.hGetAll(PAUSE);
    return {
      pause: {
        rooms: kept.rooms === '1',
        uploads: kept.uploads === '1',
        logins: kept.logins === '1',
        since: kept.since ? Number(kept.since) : null,
      },
      voice: { call: kept.voiceCall !== '0', transcription: kept.voiceTranscription !== '0' },
    };
  };

  const tighten = async (): Promise<Tighten> => {
    const kept = await redis.hGetAll(TIGHTEN);
    // Nothing kept is the usual limits.
    if (!kept.upload) return NO_TIGHTEN;
    const weight = (kind: 'upload' | 'read' | 'room' | 'auth') => Number(kept[kind]) as TightenWeight;
    return {
      upload: weight('upload'),
      read: weight('read'),
      room: weight('room'),
      auth: weight('auth'),
      since: kept.since ? Number(kept.since) : null,
    };
  };

  return {
    bans,

    async state() {
      const [kept, { pause, voice }, tight, blocked] = await Promise.all([
        bans(),
        stopped(),
        tighten(),
        redis.sMembers(BLOCKED),
      ]);
      return { bans: kept, pause, tighten: tight, blocked, voice };
    },

    async setVoice({ call, transcription }) {
      await redis.hSet(PAUSE, { voiceCall: call ? '1' : '0', voiceTranscription: transcription ? '1' : '0' });
    },

    async setBlocked(id, blocked) {
      if (blocked) await redis.sAdd(BLOCKED, id);
      else await redis.sRem(BLOCKED, id);
    },

    async setTighten({ since, ...weights }) {
      await redis
        .multi()
        .del(TIGHTEN)
        .hSet(TIGHTEN, {
          upload: String(weights.upload),
          read: String(weights.read),
          room: String(weights.room),
          auth: String(weights.auth),
          ...(since === null ? {} : { since: String(since) }),
        })
        .exec();
    },

    async setPause({ rooms, uploads, logins, since }) {
      const flag = (on: boolean) => (on ? '1' : '0');
      // Not the whole hash: what the rooms may use of the voice call is kept in it too.
      await redis
        .multi()
        .hDel(PAUSE, 'since')
        .hSet(PAUSE, {
          rooms: flag(rooms),
          uploads: flag(uploads),
          logins: flag(logins),
          ...(since === null ? {} : { since: String(since) }),
        })
        .exec();
    },

    async putBan(ban) {
      await redis.hSet(BANS, fieldOf(ban.kind, ban.value), JSON.stringify(ban));
    },

    async deleteBan(kind, value) {
      return (await redis.hDel(BANS, fieldOf(kind, value))) > 0;
    },

    async note(entry) {
      const log = isOperatorStep(entry) ? OPERATOR_LOG : LOG;
      await redis
        .multi()
        .zAdd(log.key, { score: entry.at, value: JSON.stringify([crypto.randomUUID(), entry]) })
        .zRemRangeByScore(log.key, '-inf', `(${Date.now() - log.ms}`)
        .zRemRangeByRank(log.key, 0, -(log.max + 1))
        .pExpire(log.key, log.ms)
        .exec();
    },

    /** Whether the instance asking is the one to send that kind of alert now. True at most once in ms. */
    async claimAlert(kind, ms) {
      const taken = await redis.set(key('mod', 'alert', kind), String(Date.now()), {
        condition: 'NX',
        expiration: { type: 'PX', value: ms },
      });
      return taken !== null;
    },

    /** What is kept, the operators' own steps among the rest, newest first. */
    async activity() {
      const read = async (log: typeof LOG) =>
        (
          await redis.zRange(log.key, '+inf', Date.now() - log.ms, {
            BY: 'SCORE',
            REV: true,
            LIMIT: { offset: 0, count: log.max },
          })
        ).map((value) => (JSON.parse(value) as [string, Activity])[1]);
      const [rest, operators] = await Promise.all([read(LOG), read(OPERATOR_LOG)]);
      return [...rest, ...operators].sort((a, b) => b.at - a.at);
    },

    /** The passkeys of one operator, oldest first. An operator has only a few, so all are read. */
    async passkeysOf(discordId) {
      return Object.values(await redis.hGetAll(PASSKEYS))
        .map((value) => JSON.parse(value) as Passkey)
        .filter((passkey) => passkey.discordId === discordId)
        .sort((a, b) => a.createdAt - b.createdAt || Number(a.id > b.id) - Number(a.id < b.id));
    },

    async passkey(id) {
      const value = await redis.hGet(PASSKEYS, id);
      return value === null ? null : (JSON.parse(value) as Passkey);
    },

    async putPasskey(passkey) {
      await redis.hSet(PASSKEYS, passkey.id, JSON.stringify(passkey));
    },

    async deletePasskey(id) {
      return (await redis.hDel(PASSKEYS, id)) > 0;
    },

    async adminEpoch() {
      return Number((await redis.get(EPOCH)) ?? 0);
    },

    async raiseAdminEpoch() {
      return redis.incr(EPOCH);
    },

    async putReport(report) {
      // How many its reporter made of late, as counted before this one. Two at the same moment may
      // both get in; the cap is to keep one sender from crowding out the rest, not an exact count.
      const made = reporterKeyOf(reporterOf(report));
      await redis.zRemRangeByScore(made, '-inf', report.at - REPORTER_MS);
      if ((await redis.zCard(made)) >= MAX_REPORTS_PER_REPORTER) return false;
      await redis.zAdd(made, { score: report.at, value: report.id });
      await redis.pExpire(made, REPORTER_MS);
      const rank = rankOf(report);
      await redis.hSet(REPORTS, report.id, JSON.stringify(report));
      await redis.zAdd(REPORTS_AT, { score: report.at, value: report.id });
      await redis.zAdd(rankKeyOf(rank), { score: report.at, value: report.id });
      await redis.pExpire(rankKeyOf(rank), REPORT_MS);
      if (rank.startsWith(ANONYMOUS_RANK)) await redis.zAdd(ANONYMOUS_REPORTS, { score: report.at, value: report.id });
      await rankReporter(rank);
      await trimReports(Date.now() - REPORT_MS);
      return true;
    },

    reports,

    async setReportStatus(id, status, by, at) {
      const value = await redis.hGet(REPORTS, id);
      if (value === null) return null;
      const report: Report = { ...(JSON.parse(value) as Report), status, handledAt: at, handledBy: by };
      await redis.hSet(REPORTS, id, JSON.stringify(report));
      return report;
    },

    async storageUsage() {
      const value = await redis.get(STORAGE);
      return value === null ? null : (JSON.parse(value) as StorageUsage);
    },

    async putStorageUsage(usage) {
      await redis.set(STORAGE, JSON.stringify(usage));
    },

    /** Takes a passkey challenge once: only the first SET NX gets it. */
    async takeChallenge(challenge, ms) {
      const taken = await redis.set(key('mod', 'challenge', challenge), '1', {
        condition: 'NX',
        expiration: { type: 'PX', value: ms },
      });
      return taken !== null;
    },

    async endSession(sid, ms) {
      await redis.set(key('mod', 'ended', sid), '1', { expiration: { type: 'PX', value: ms } });
    },

    async sessionEnded(sid) {
      return (await redis.exists(key('mod', 'ended', sid))) > 0;
    },
  };
};
