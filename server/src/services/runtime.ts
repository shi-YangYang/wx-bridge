import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { Clock } from '../domain/clock.js';
import { forbidden } from '../domain/errors.js';
import type { LoggerLike } from '../domain/logger.js';
import type {
  Account,
  AdapterContact,
  AdapterHandlers,
  AdapterType,
  InboundMessage,
  RiskSignal,
} from '../domain/types.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import { effectiveLimits } from '../governor/profiles.js';
import type { AccountService, CreateAccountInput, UpdateAccountInput } from './accounts.js';
import type { AgentService } from './agent.js';
import type { CommandService } from './commands.js';
import type { EventBus } from './events.js';
import type { MessageService } from './messages.js';
import type { MediaArchiveService } from './media-archive.js';
import type { OutboxService } from './outbox.js';
import type { RuleService } from './rules.js';
import type { WebhookService } from './webhooks.js';

const nativeApiConfigSchema = z.object({
  /** 旧 HTTP 兼容模式；缺省时由核心托管 stdio Native Worker。 */
  baseUrl: z.string().refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'baseUrl 必须是 http(s) URL').optional(),
  apiKey: z.string().max(500).optional(),
  alias: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/, 'alias 只能包含字母、数字、点、下划线和连字符').optional(),
  cursorFile: z.string().trim().min(1).max(1024).optional(),
  autoStart: z.boolean().optional(),
});

/** 校验并规范化账号的适配器配置。 */
export function normalizeAdapterConfig(adapter: AdapterType, raw: unknown, config: AppConfig): Record<string, unknown> {
  if (adapter === 'mock') {
    if (!config.enableMock) throw forbidden('mock_disabled', '当前环境已禁用模拟适配器');
    return {};
  }
  const parsed = nativeApiConfigSchema.parse(raw ?? {});
  const normalized: Record<string, unknown> = {};
  if (parsed.baseUrl) {
    normalized.baseUrl = parsed.baseUrl.replace(/\/+$/, '');
    if (parsed.apiKey) normalized.apiKey = parsed.apiKey;
  }
  if (parsed.alias) normalized.alias = parsed.alias;
  if (parsed.cursorFile) normalized.cursorFile = parsed.cursorFile;
  if (typeof parsed.autoStart === 'boolean') normalized.autoStart = parsed.autoStart;
  return normalized;
}

/**
 * 账号运行时：协调 AccountService 与 AdapterRegistry。
 * 负责适配器启停、入站消息分发（入库 → 规则 → Webhook）、适配器状态/风控信号接入、暂停与恢复。
 */
export class AccountRuntime {
  private readonly handlers: AdapterHandlers;
  private readonly contactSyncAt = new Map<string, number>();
  private readonly contactSyncing = new Set<string>();
  private readonly contactSyncPending = new Set<string>();

  constructor(
    private readonly accounts: AccountService,
    private readonly adapters: AdapterRegistry,
    private readonly outbox: OutboxService,
    private readonly messages: MessageService,
    private readonly mediaArchive: MediaArchiveService,
    private readonly rules: RuleService,
    private readonly commands: CommandService,
    private readonly agent: AgentService,
    private readonly webhooks: WebhookService,
    private readonly events: EventBus,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly logger: LoggerLike,
  ) {
    this.handlers = {
      onInbound: (accountId, inbound) => this.handleInbound(accountId, inbound),
      onStatus: async (accountId, online, info) => {
        this.accounts.applyAdapterStatus(accountId, online, info);
        if (online) {
          this.outbox.wakeAccount(accountId, this.clock.now());
          void this.refreshContactDirectory(accountId).catch((error) => this.logger.debug({ err: error, accountId }, 'contact directory sync failed'));
        }
      },
      onRisk: async (accountId, signal) => this.handleRisk(accountId, signal),
      onContacts: async (accountId, contacts) => this.handleContacts(accountId, contacts),
      onSocial: async (accountId, event) => {
        const raw = (event && typeof event === 'object' ? event as Record<string, unknown> : { event }) ?? {};
        const kind = typeof raw.kind === 'string' ? raw.kind : '';
        if (kind === 'contact.updated' || kind === 'contacts.labels.updated') {
          void this.refreshContactDirectory(accountId, true).catch((error) => this.logger.debug({ err: error, accountId }, 'contact directory refresh failed'));
        }
        this.events.emit('social', { accountId, ...raw });
      },
    };
  }

  async startAll(): Promise<void> {
    for (const account of this.accounts.list()) {
      if (account.enabled) this.startOne(account);
    }
  }

  private startOne(account: Account): void {
    try {
      const adapter = this.adapters.get(account.adapter);
      const result = adapter.start(account, this.handlers);
      if (result instanceof Promise) {
        void result.catch((error) => this.logger.error({ err: error, accountId: account.id }, 'adapter start failed'));
      }
    } catch (error) {
      this.logger.error({ err: error, accountId: account.id }, 'adapter start failed');
    }
  }

  /** 账号重新扫码登录或登出后重建适配器连接；不会绕过 enabled 状态启动已停用账号。 */
  restartAdapter(id: string): void {
    const account = this.accounts.get(id);
    if (!account.enabled) return;
    this.adapters.stop(id);
    this.startOne(account);
  }

  async createAccount(input: Omit<CreateAccountInput, 'adapterConfig'> & { adapterConfig?: Record<string, unknown> }): Promise<Account> {
    const adapterConfig = normalizeAdapterConfig(input.adapter, input.adapterConfig ?? {}, this.config);
    const account = this.accounts.create({ ...input, adapterConfig });
    this.startOne(account);
    return this.accounts.get(account.id);
  }

  async updateAccount(id: string, patch: UpdateAccountInput): Promise<Account> {
    const existing = this.accounts.get(id);
    let adapterConfig: Record<string, unknown> | undefined;
    if (patch.adapterConfig !== undefined) {
      adapterConfig = normalizeAdapterConfig(existing.adapter, patch.adapterConfig, this.config);
    }
    const updated = this.accounts.update(id, { name: patch.name, adapterConfig, warmupStartedAt: patch.warmupStartedAt });
    if (adapterConfig !== undefined && updated.enabled) {
      // 连接配置变化：断开旧连接后按新配置重连
      await this.adapters.stopAccount(id);
      this.startOne(updated);
    }
    return updated;
  }

  async setEnabled(id: string, enabled: boolean): Promise<Account> {
    const existing = this.accounts.get(id);
    if (existing.enabled === enabled) return existing;
    if (!enabled) await this.adapters.stopAccount(id);
    const updated = this.accounts.setEnabled(id, enabled);
    if (enabled) this.startOne(updated);
    return updated;
  }

  /** 删除账号：先停止适配器与重连，再删除账号（外键级联清理消息/联系人/队列/风控事件）。 */
  async deleteAccount(id: string): Promise<void> {
    this.accounts.get(id);
    await this.adapters.stopAccount(id);
    this.accounts.delete(id);
  }

  pause(id: string): Account {
    return this.accounts.pause(id);
  }

  resume(id: string): Account {
    const existing = this.accounts.get(id);
    if (existing.status !== 'paused' && existing.status !== 'risk_paused') {
      this.logger.debug({ accountId: id, status: existing.status }, 'resume ignored: account not paused');
      return existing;
    }
    const updated = this.accounts.completeResume(id, this.adapters.isConnected(id) && existing.enabled, 'manual');
    this.applyResumeCooldown(existing, updated, this.clock.now());
    this.outbox.wakeAccount(id, this.clock.now());
    // completeResume 返回的是冷却写入前的快照，响应需反映最新 paceUntil。
    return this.accounts.get(id);
  }

  /** 调度器每个 tick 调用：到期的风控暂停自动恢复。 */
  autoResumeDue(): void {
    const now = this.clock.now();
    for (const account of this.accounts.listRiskDue(now)) {
      const online = this.adapters.isConnected(account.id) && account.enabled;
      const updated = this.accounts.completeResume(account.id, online, 'auto');
      this.applyResumeCooldown(account, updated, now);
      this.outbox.wakeAccount(account.id, now);
    }
  }

  /** 风控暂停恢复后先缓起步：至少 15 秒、至多 60 秒再取出下一条队列任务。 */
  private applyResumeCooldown(before: Account, after: Account, now: number): void {
    if (before.status !== 'risk_paused') return;
    const limits = effectiveLimits(after, this.config.timezone);
    const cooldown = Math.min(60_000, Math.max(15_000, limits.global.minGapMs * 3 + limits.global.jitterMs * 2));
    this.accounts.setPaceUntil(after.id, Math.max(after.paceUntil, now + cooldown));
  }

  async handleInbound(accountId: string, inbound: InboundMessage): Promise<void> {
    const account = this.accounts.find(accountId);
    if (!account) return;
    let result;
    try {
      result = this.messages.ingest(accountId, inbound);
    } catch (error) {
      this.logger.warn({ err: error, accountId }, 'failed to ingest inbound message');
      // 上抛给适配器：Worker 模式据此不回 ack，等待 Worker 从旧游标重放，避免丢消息。
      throw error;
    }
    if (result.duplicate) return;
    // 入站媒体第一时间异步归档到项目媒体目录，避免后续微信端撤回/过期导致消息附件消失。
    this.mediaArchive.schedule(account, result.message);
    if (result.message.isSelf) return;
    let commandHandled = false;
    try {
      commandHandled = this.commands.onInbound(account, result.message);
    } catch (error) {
      this.logger.warn({ err: error, accountId }, 'command handling failed');
    }
    // 回复策略：单会话覆盖优先于全局默认；关闭的会话仍接收命令但不自动回复。
    if (!commandHandled && this.agent.isAutoReplyEnabledFor(account.id, result.message.conversationId)) {
      let agentAccepted = false;
      try {
        agentAccepted = this.agent.acceptInbound(account, result.message);
      } catch (error) {
        this.logger.warn({ err: error, accountId }, 'agent handling failed');
      }
      // Agent 未配置时保留规则引擎回退；Agent 可用时所有聊天默认由 Agent 接管
      if (!agentAccepted && !this.agent.isAvailable()) this.rules.onInbound(account, result.message);
    }
    this.webhooks.publish('message.inbound', { accountId, message: result.message });
  }

  private handleRisk(accountId: string, signal: RiskSignal): void {
    if (!this.accounts.find(accountId)) return;
    if (signal.type === 'session_expired') {
      this.accounts.markSessionExpired(accountId, signal.message);
      return;
    }
    this.accounts.reportRisk(accountId, { type: signal.type, message: signal.message, source: 'adapter_signal' });
  }

  private handleContacts(accountId: string, contacts: AdapterContact[]): void {
    for (const contact of contacts) {
      this.messages.upsertContact(accountId, contact);
    }
  }

  /**
   * 从 Native API 社交联系人接口刷新备注目录：按 nextCursor 分页拉全，全部页成功结束后
   * 以完整快照调用 MessageService.syncDirectoryContacts({ complete: true }) 清理本地残留。
   * 去重/节流；联系人变更事件、/api/contacts/sync 由调用方传 force=true 强制刷新。
   */
  async refreshContactDirectory(accountId: string, force = false): Promise<void> {
    const now = this.clock.now();
    if (this.contactSyncing.has(accountId)) {
      this.contactSyncPending.add(accountId);
      return;
    }
    if (!force && now - (this.contactSyncAt.get(accountId) ?? 0) < 30_000) return;
    const account = this.accounts.find(accountId);
    if (!account) return;
    const adapter = this.adapters.get(account.adapter);
    if (typeof adapter.socialRequest !== 'function') return;
    this.contactSyncing.add(accountId);
    try {
      const mapped = new Map<string, { id: string; name: string; remark: string | null; kind: 'group' | 'private' }>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let complete = false;
      let partialCoverage = false;
      // 防御异常 Native API：最多 500 页；游标重复/超页数上限时不算完整快照（不清理本地缓存）；nextCursor 为空即最后一页。
      for (let page = 0; page < 500; page += 1) {
        const response = await adapter.socialRequest(account, {
          path: '/contacts',
          body: { action: 'list', payload: { limit: 200, ...(cursor ? { cursor } : {}) } },
          timeoutMs: 30_000,
        });
        // socialRequest 返回 Native API 信封 { ok, action, result }，联系人数组位于 result.items，分页游标在 nextCursor。
        const result = response.result && typeof response.result === 'object' && !Array.isArray(response.result)
          ? response.result as Record<string, unknown>
          : response;
        const coverage = result.coverage && typeof result.coverage === 'object' && !Array.isArray(result.coverage)
          ? result.coverage as Record<string, unknown>
          : null;
        if (coverage?.partial === true) partialCoverage = true;
        const items = Array.isArray(result.items) ? result.items as Array<Record<string, unknown>> : [];
        for (const item of items) {
          const id = String(item.id ?? '').trim();
          if (!id) continue;
          // NativePage 的 tombstone（已删除资源）不进入目录；完整快照清理会同步移除本地缓存。
          if (item.deleted === true) {
            mapped.delete(id);
            continue;
          }
          mapped.set(id, {
            id,
            name: String(item.nickname || item.displayName || item.name || item.remark || '').trim(),
            remark: typeof item.remark === 'string' ? item.remark : null,
            kind: item.kind === 'group' || id.endsWith('@chatroom') ? 'group' : 'private',
          });
        }
        const rawNext = result.nextCursor ?? result.next_cursor;
        const nextCursor = typeof rawNext === 'string' ? rawNext.trim() : '';
        if (!nextCursor) {
          complete = !partialCoverage;
          break;
        }
        if (seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      if (complete || mapped.size > 0) {
        this.messages.syncDirectoryContacts(accountId, [...mapped.values()], { complete });
      }
      this.contactSyncAt.set(accountId, this.clock.now());
    } finally {
      this.contactSyncing.delete(accountId);
      if (this.contactSyncPending.delete(accountId)) {
        void this.refreshContactDirectory(accountId, true).catch((error) => this.logger.debug({ err: error, accountId }, 'contact directory pending sync failed'));
      }
    }
  }

  async stopAll(): Promise<void> {
    await this.adapters.stopAll();
  }
}
