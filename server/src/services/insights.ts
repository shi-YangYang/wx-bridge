import type { AppConfig } from '../config.js';
import type { Clock } from '../domain/clock.js';
import type { Account, Message, OutboxStatus, RiskEvent } from '../domain/types.js';
import type { Db } from '../db/index.js';
import { buildWindowCounts } from '../governor/policy.js';
import { scaledLimit, warmupInfo, type WarmupInfo } from '../governor/profiles.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { AccountService } from './accounts.js';
import type { MessageService } from './messages.js';
import { mapMessage, mapRiskEvent, type Row } from './mappers.js';
import type { OutboxService } from './outbox.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

function localParts(ts: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const values: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(ts))) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return { year: values.year, month: values.month, day: values.day, hour: values.hour, minute: values.minute, second: values.second };
}

/** 当前配置时区下，所在自然小时的起点（UTC 毫秒）。 */
function startOfLocalHour(ts: number, timeZone: string): number {
  const parts = localParts(ts, timeZone);
  const wallMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, new Date(ts).getUTCMilliseconds());
  const offset = wallMs - ts;
  const hourWall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, 0, 0, 0);
  return hourWall - offset;
}

function localHourLabel(ts: number, timeZone: string): string {
  const parts = localParts(ts, timeZone);
  return `${String(parts.hour).padStart(2, '0')}:00`;
}

export interface UsageSnapshot {
  minute: number;
  hour: number;
  day: number;
  proactiveDay: number;
  caps: { minute: number; hour: number; day: number; proactiveDay: number };
}

export interface SeriesPoint {
  bucket: number;
  start: number;
  label: string;
  inbound: number;
  outbound: number;
}

/** 管理端只读洞察：额度使用快照、24 小时趋势与概览聚合。 */
export class InsightsService {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly accounts: AccountService,
    private readonly outbox: OutboxService,
    private readonly messages: MessageService,
    private readonly adapters: AdapterRegistry,
  ) {}

  usageOf(account: Account): UsageSnapshot {
    const now = this.clock.now();
    const snapshot = this.accounts.governorSnapshot(account);
    const factor = snapshot.warmup.factor;
    const counts = buildWindowCounts(this.outbox.sentRecordsSince(account.id, now - DAY), now, '');
    return {
      minute: counts.globalMinute,
      hour: counts.globalHour,
      day: counts.globalDay,
      proactiveDay: counts.proactiveDay,
      caps: {
        minute: snapshot.limits.global.perMinute,
        hour: scaledLimit(snapshot.limits.global.perHour, factor),
        day: scaledLimit(snapshot.limits.global.perDay, factor),
        proactiveDay: scaledLimit(snapshot.limits.proactive.perDay, factor),
      },
    };
  }

  series24h(accountId: string): SeriesPoint[] {
    const now = this.clock.now();
    // 以账号时区的自然整点为边界：包含当前小时在内共 24 个 00:00–23:00 式的时段，便于直观阅读。
    const start = startOfLocalHour(now, this.config.timezone) - 23 * HOUR;
    const rows = this.db.prepare(`
      SELECT CAST((created_at - ?) / 3600000 AS INTEGER) AS bucket,
             direction,
             SUM(CASE WHEN direction = 'in' AND is_self = 0 THEN 1 ELSE 0 END) AS inbound,
             SUM(CASE WHEN direction = 'out' THEN 1 ELSE 0 END) AS outbound
      FROM messages WHERE account_id = ? AND created_at >= ? AND created_at <= ?
      GROUP BY bucket, direction
    `).all(start, accountId, start, now) as { bucket: number; inbound: number; outbound: number }[];
    const points: SeriesPoint[] = Array.from({ length: 24 }, (_, i) => {
      const ts = start + i * HOUR;
      return { bucket: i, start: ts, label: localHourLabel(ts, this.config.timezone), inbound: 0, outbound: 0 };
    });
    for (const row of rows) {
      const index = Math.min(23, Math.max(0, Number(row.bucket)));
      points[index].inbound += Number(row.inbound ?? 0);
      points[index].outbound += Number(row.outbound ?? 0);
    }
    return points;
  }

  accountOverview(accountId: string) {
    const account = this.accounts.get(accountId);
    const now = this.clock.now();
    const snapshot = this.accounts.governorSnapshot(account) as {
      profile: Account['profile'];
      limits: ReturnType<AccountService['governorSnapshot']>['limits'];
      warmup: WarmupInfo;
    };
    const counts = this.outbox.countByStatus(accountId);
    const messageCounts = this.messages.countSince(accountId, now - DAY);
    const recentRows = this.db.prepare('SELECT * FROM messages WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 8')
      .all(accountId) as Row[];
    const recentMessages: Message[] = recentRows.map(mapMessage);
    const riskRows = this.db.prepare('SELECT * FROM risk_events WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 6')
      .all(accountId) as Row[];
    const recentRiskEvents: RiskEvent[] = riskRows.map(mapRiskEvent);
    const rejected = this.db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
        SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) AS expired,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM outbox WHERE account_id = ? AND created_at > ?
    `).get(accountId, now - DAY) as { blocked: number | null; expired: number | null; failed: number | null };
    return {
      account,
      connected: this.adapters.isConnected(accountId),
      governor: { ...snapshot, usage: this.usageOf(account) },
      stats: {
        pending: counts.pending,
        todaySent: messageCounts.outbound,
        todayInbound: messageCounts.inbound,
        conversations: this.messages.conversationCount(accountId),
        guardBlocked24h: rejected.blocked ?? 0,
        expired24h: rejected.expired ?? 0,
        failed24h: rejected.failed ?? 0,
      },
      statusCounts: counts,
      series: this.series24h(accountId),
      recentMessages,
      recentRiskEvents,
    };
  }

  overview() {
    const now = this.clock.now();
    const accounts = this.accounts.list().map((account) => {
      const counts = this.outbox.countByStatus(account.id);
      const messageCounts = this.messages.countSince(account.id, now - DAY);
      const keys = Object.keys(counts) as OutboxStatus[];
      const pending = keys.reduce((sum, key) => sum + (key === 'pending' || key === 'sending' ? counts[key] : 0), 0);
      return {
        id: account.id,
        name: account.name,
        adapter: account.adapter,
        status: account.status,
        enabled: account.enabled,
        profile: account.profile,
        wxid: account.wxid,
        nickname: account.nickname,
        pending,
        riskStrikes: account.riskStrikes,
        riskUntil: account.riskUntil,
        todaySent: messageCounts.outbound,
        todayInbound: messageCounts.inbound,
        connected: this.adapters.isConnected(account.id),
      };
    });
    const totals = accounts.reduce(
      (acc, item) => {
        acc.accounts += 1;
        if (item.status === 'online' && item.enabled) acc.online += 1;
        if (item.status === 'paused' || item.status === 'risk_paused') acc.paused += 1;
        acc.pending += item.pending;
        acc.todaySent += item.todaySent;
        acc.todayInbound += item.todayInbound;
        return acc;
      },
      { accounts: 0, online: 0, paused: 0, pending: 0, todaySent: 0, todayInbound: 0 },
    );
    return { generatedAt: now, accounts, totals };
  }

  /** 当前 config 时区（供路由/前端展示）。 */
  get timezone(): string {
    return this.config.timezone;
  }
}
