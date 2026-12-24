import type { AppConfig } from '../config.js';
import type { Clock } from '../domain/clock.js';
import { conflict, notFound, unprocessable } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type {
  Account,
  AdapterAccountInfo,
  AdapterContact,
  AdapterType,
  GovernorLimits,
  GovernorProfile,
  RiskEvent,
  RiskSignalType,
} from '../domain/types.js';
import type { Db } from '../db/index.js';
import { effectiveLimits, getProfileLimits, warmupInfo, type WarmupInfo } from '../governor/profiles.js';
import type { EventBus } from './events.js';
import { mapAccount, mapContact, mapRiskEvent, type Row } from './mappers.js';

export interface CreateAccountInput {
  name: string;
  adapter: AdapterType;
  adapterConfig: Record<string, unknown>;
  profile: GovernorProfile;
  limits: GovernorLimits | null;
  warmupStartedAt?: number | null;
}

export interface UpdateAccountInput {
  name?: string;
  adapterConfig?: Record<string, unknown>;
  warmupStartedAt?: number | null;
}

export interface GovernorSettings {
  profile: GovernorProfile;
  limits?: GovernorLimits;
}

export interface GovernorSnapshot {
  profile: GovernorProfile;
  limits: GovernorLimits;
  warmup: WarmupInfo;
}

export interface RiskReportInput {
  type: RiskSignalType;
  message?: string;
  source: string;
}

/** 账号状态机与风控熔断的唯一归属地。 */
export class AccountService {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly events: EventBus,
  ) {}

  list(): Account[] {
    const rows = this.db.prepare('SELECT * FROM accounts ORDER BY created_at ASC, id ASC').all() as Row[];
    return rows.map(mapAccount);
  }

  find(id: string): Account | null {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Row | undefined;
    return row ? mapAccount(row) : null;
  }

  get(id: string): Account {
    const account = this.find(id);
    if (!account) throw notFound('account_not_found', '账号不存在');
    return account;
  }

  create(input: CreateAccountInput): Account {
    const name = input.name.trim();
    if (!name) throw unprocessable('invalid_account', '账号名称不能为空');
    if (input.profile === 'custom' && !input.limits) {
      throw unprocessable('limits_required', '自定义档案必须提供完整限额');
    }
    const now = this.clock.now();
    const id = newId('acc');
    const warmupStartedAt = input.warmupStartedAt === undefined ? now : input.warmupStartedAt;
    this.db.prepare(`
      INSERT INTO accounts (id, name, adapter, adapter_config, enabled, status, profile, limits_json, warmup_started_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 'offline', ?, ?, ?, ?, ?)
    `).run(
      id,
      name,
      input.adapter,
      JSON.stringify(input.adapterConfig ?? {}),
      input.profile,
      input.profile === 'custom' ? JSON.stringify(input.limits) : null,
      warmupStartedAt,
      now,
      now,
    );
    const account = this.get(id);
    this.events.emit('account', { account: this.publicView(account) });
    return account;
  }

  update(id: string, patch: UpdateAccountInput): Account {
    const existing = this.get(id);
    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!name) throw unprocessable('invalid_account', '账号名称不能为空');
    const adapterConfig = patch.adapterConfig !== undefined ? patch.adapterConfig : existing.adapterConfig;
    const warmupStartedAt = patch.warmupStartedAt !== undefined ? patch.warmupStartedAt : existing.warmupStartedAt;
    this.db.prepare(`
      UPDATE accounts SET name = ?, adapter_config = ?, warmup_started_at = ?, updated_at = ? WHERE id = ?
    `).run(name, JSON.stringify(adapterConfig), warmupStartedAt, this.clock.now(), id);
    const account = this.get(id);
    this.events.emit('account', { account: this.publicView(account) });
    return account;
  }

  setGovernor(id: string, settings: GovernorSettings): Account {
    this.get(id);
    const limitsJson = settings.profile === 'custom' ? JSON.stringify(settings.limits) : null;
    if (settings.profile === 'custom' && !settings.limits) {
      throw unprocessable('limits_required', '自定义档案必须提供完整限额');
    }
    this.db.prepare('UPDATE accounts SET profile = ?, limits_json = ?, updated_at = ? WHERE id = ?')
      .run(settings.profile, limitsJson, this.clock.now(), id);
    const account = this.get(id);
    this.events.emit('account', { account: this.publicView(account) });
    return account;
  }

  setEnabled(id: string, enabled: boolean): Account {
    this.get(id);
    const now = this.clock.now();
    if (enabled) {
      this.db.prepare("UPDATE accounts SET enabled = 1, updated_at = ? WHERE id = ?").run(now, id);
    } else {
      this.db.prepare("UPDATE accounts SET enabled = 0, status = 'offline', updated_at = ? WHERE id = ?").run(now, id);
    }
    const account = this.get(id);
    this.events.emit('account', { account: this.publicView(account) });
    return account;
  }

  /** 适配器连接状态变化 → 账号状态机（不覆盖 paused / risk_paused）。 */
  applyAdapterStatus(id: string, online: boolean, info?: AdapterAccountInfo): Account | null {
    const existing = this.find(id);
    if (!existing) return null;
    const now = this.clock.now();
    const wxid = info?.wxid ?? existing.wxid;
    const nickname = info?.nickname ?? existing.nickname;
    let status = existing.status;
    let riskReason = existing.riskReason;
    if (online) {
      if (existing.enabled && (status === 'offline' || status === 'online')) {
        status = 'online';
        riskReason = riskReason === 'session_expired' ? null : riskReason;
      }
    } else if (status === 'online') {
      status = 'offline';
    }
    const changed = status !== existing.status || wxid !== existing.wxid || nickname !== existing.nickname || riskReason !== existing.riskReason;
    if (!changed) return existing;
    this.db.prepare('UPDATE accounts SET status = ?, wxid = ?, nickname = ?, risk_reason = ?, updated_at = ? WHERE id = ?')
      .run(status, wxid, nickname, riskReason, now, id);
    const account = this.get(id);
    this.events.emit('account', { account: this.publicView(account) });
    return account;
  }

  setPaceUntil(id: string, paceUntil: number): void {
    this.db.prepare('UPDATE accounts SET pace_until = ?, updated_at = ? WHERE id = ?').run(paceUntil, this.clock.now(), id);
  }

  pause(id: string): Account {
    const account = this.get(id);
    if (account.status === 'paused') return account;
    if (account.status === 'risk_paused') {
      throw conflict('account_risk_paused', '账号处于风控暂停中；恢复后再手动暂停');
    }
    const now = this.clock.now();
    this.db.prepare("UPDATE accounts SET status = 'paused', updated_at = ? WHERE id = ?").run(now, id);
    this.recordEvent(id, 'manual_paused', 'info', '手动暂停发送');
    const updated = this.get(id);
    this.events.emit('account', { account: this.publicView(updated) });
    return updated;
  }

  /** 完成恢复：由 AccountRuntime 在确认适配器连接状态后调用。 */
  completeResume(id: string, online: boolean, mode: 'auto' | 'manual'): Account {
    const account = this.get(id);
    const wasRisk = account.status === 'risk_paused';
    const now = this.clock.now();
    const status = online && account.enabled ? 'online' : 'offline';
    this.db.prepare("UPDATE accounts SET status = ?, risk_until = NULL, risk_reason = NULL, updated_at = ? WHERE id = ?")
      .run(status, now, id);
    this.recordEvent(id, mode === 'auto' ? 'auto_resumed' : 'manual_resumed', 'info', wasRisk ? '风控暂停结束，恢复发送' : '手动恢复发送');
    const updated = this.get(id);
    this.events.emit('account', { account: this.publicView(updated) });
    return updated;
  }

  listRiskDue(now: number): Account[] {
    const rows = this.db.prepare("SELECT * FROM accounts WHERE status = 'risk_paused' AND risk_until IS NOT NULL AND risk_until <= ?")
      .all(now) as Row[];
    return rows.map(mapAccount);
  }

  /** 风控信号或发送返回 risk → 熔断暂停（指数升级，7 天无风控重置计数）。 */
  reportRisk(id: string, input: RiskReportInput): Account {
    const account = this.get(id);
    const now = this.clock.now();
    const limits = effectiveLimits(account, this.config.timezone);
    const { baseMs, factor, maxMs, resetAfterMs } = limits.pause;
    let strikes = account.riskStrikes;
    if (account.lastRiskAt !== null && now - account.lastRiskAt > resetAfterMs) strikes = 0;
    strikes += 1;
    const duration = Math.min(Math.round(baseMs * Math.pow(factor, strikes - 1)), maxMs);
    const pauseUntil = now + duration;
    this.db.prepare(`
      UPDATE accounts SET status = 'risk_paused', risk_strikes = ?, risk_reason = ?, risk_until = ?, last_risk_at = ?, updated_at = ?
      WHERE id = ?
    `).run(strikes, input.type, pauseUntil, now, now, id);
    const updated = this.get(id);
    const message = input.message ?? `收到风控信号：${input.type}`;
    this.recordEvent(id, 'risk_triggered', 'critical', message, {
      signalType: input.type,
      source: input.source,
      strikes,
      pauseUntil,
      durationMs: duration,
    });
    this.events.emit('account', { account: this.publicView(updated) });
    this.events.emit('risk', {
      action: 'triggered',
      accountId: id,
      accountName: updated.name,
      signalType: input.type,
      source: input.source,
      strikes,
      pauseUntil,
      durationMs: duration,
      message,
    });
    return updated;
  }

  /** sidecar 报告会话失效：仅置离线并记录事件，等待重新登录后自动恢复在线。 */
  markSessionExpired(id: string, message?: string): Account | null {
    const account = this.find(id);
    if (!account) return null;
    const now = this.clock.now();
    this.db.prepare("UPDATE accounts SET status = 'offline', risk_reason = 'session_expired', updated_at = ? WHERE id = ?").run(now, id);
    const updated = this.get(id);
    this.recordEvent(id, 'session_expired', 'warning', message ?? '微信会话已失效，需要重新登录 sidecar');
    this.events.emit('account', { account: this.publicView(updated) });
    return updated;
  }

  recordEvent(
    accountId: string,
    type: string,
    level: RiskEvent['level'],
    message: string | null,
    meta: Record<string, unknown> = {},
  ): RiskEvent {
    const now = this.clock.now();
    const id = newId('risk');
    this.db.prepare('INSERT INTO risk_events (id, account_id, type, level, message, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, accountId, type, level, message, JSON.stringify(meta), now);
    this.events.emit('risk', { action: 'event', accountId, type, level, message, meta, id, createdAt: now });
    return { id, accountId, type, level, message, meta, createdAt: now };
  }

  listRiskEvents(accountId: string, limit = 50): RiskEvent[] {
    const rows = this.db.prepare('SELECT * FROM risk_events WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(accountId, limit) as Row[];
    return rows.map(mapRiskEvent);
  }

  /** 治理快照：当前生效限额 + 养号进度。 */
  governorSnapshot(account: Account): GovernorSnapshot {
    const limits = effectiveLimits(account, this.config.timezone);
    return {
      profile: account.profile,
      limits,
      warmup: warmupInfo(limits, account.warmupStartedAt, this.clock.now()),
    };
  }

  /** 内置档案的默认限额（供 UI 在切换档案时预览）。 */
  profileDefaults(profile: 'cautious' | 'balanced'): GovernorLimits {
    return getProfileLimits(profile, this.config.timezone);
  }

  contacts(accountId: string): AdapterContact[] {
    const rows = this.db.prepare('SELECT * FROM contacts WHERE account_id = ?').all(accountId) as Row[];
    return rows.map((row) => {
      const contact = mapContact(row);
      return {
        id: contact.id,
        name: contact.name,
        remark: contact.remark ?? undefined,
        kind: contact.kind,
        memberCount: contact.memberCount ?? undefined,
      };
    });
  }

  /** 对外返回的账号视图（SSE/API 使用）；保留 adapterConfig 供管理端编辑。 */
  publicView(account: Account): Account {
    return account;
  }
}
