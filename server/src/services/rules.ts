import type { AppConfig } from '../config.js';
import type { Clock } from '../domain/clock.js';
import { AppError, badRequest, notFound } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import { localHHMM } from '../domain/time.js';
import type {
  Account,
  ConversationType,
  Message,
  Rule,
  RuleMatchType,
  RuleScope,
} from '../domain/types.js';
import type { Db } from '../db/index.js';
import { effectiveLimits } from '../governor/profiles.js';
import type { AccountService } from './accounts.js';
import type { EventBus } from './events.js';
import { mapRule, type Row } from './mappers.js';
import type { OutboxService } from './outbox.js';

export interface RuleInput {
  name: string;
  enabled: boolean;
  priority: number;
  matchType: RuleMatchType;
  pattern: string;
  scope: RuleScope;
  scopeIds: string[];
  replyText: string;
  cooldownSec: number;
  maxPerDay: number;
  oncePerConversation: boolean;
}

export interface RuleTestInput {
  text: string;
  conversationType: ConversationType;
  nickname?: string;
  conversationId?: string;
  /** 试跑所用账号；有多个账号时必须指定，只有一个账号时可省略，无账号时按默认机器人名且不要求 @ */
  accountId?: string;
}

export interface RuleTestResult {
  matched: Rule | null;
  reply: string | null;
  /** 未命中时的说明（例如群聊消息未 @ 机器人） */
  note?: string;
}

const DAY_MS = 86_400_000;

/** 文本匹配（纯函数）。exact/contains/prefix 区分大小写；非法正则视为不匹配。 */
export function matchesText(rule: Pick<Rule, 'matchType' | 'pattern'>, text: string): boolean {
  switch (rule.matchType) {
    case 'any':
      return true;
    case 'exact':
      return text === rule.pattern.trim();
    case 'contains':
      return text.includes(rule.pattern);
    case 'prefix':
      return text.startsWith(rule.pattern);
    case 'regex':
      try {
        return new RegExp(rule.pattern).test(text);
      } catch {
        return false;
      }
    default:
      return false;
  }
}

export function scopeApplies(rule: Pick<Rule, 'scope' | 'scopeIds'>, conversationType: ConversationType, conversationId?: string): boolean {
  if (rule.scope !== 'all' && rule.scope !== conversationType) return false;
  if (rule.scopeIds.length === 0) return true;
  return conversationId !== undefined && rule.scopeIds.includes(conversationId);
}

/** 渲染回复模板中的 {{nickname}} / {{account}} / {{time}} 变量。 */
export function renderReply(template: string, vars: { nickname: string; account: string; time: string }): string {
  return template.replace(/\{\{\s*(nickname|account|time)\s*\}\}/g, (_match, key: 'nickname' | 'account' | 'time') => vars[key]);
}

const MENTION_BOUNDARY = '[\\s\\u2005\\u00a0]';

/**
 * 群聊 @ 提及处理：需要 @ 时若未提及机器人返回 null；否则返回去除 @ 后的正文。
 * 私聊或无需 @ 时直接返回 trim 后的正文。
 *
 * 提及必须是完整昵称：`@昵称` 右侧为文本结尾或空白（含微信插入的 U+2005 / NBSP），
 * 因此机器人昵称「小桥」时，`@小桥流水` 是在 @ 其他成员，不会被当作 @ 机器人。
 * 左侧允许紧邻中文或标点（真实微信提及常紧跟正文，如「请@小桥 看下」），
 * 但拒绝紧邻 ASCII 字母/数字/._%+- 的写法（如 `x@小桥 你好`，避免把邮箱样式误判为提及）。
 * 昵称为空时无法匹配提及，直接不命中。
 */
export function extractTextForMatching(
  content: string,
  conversationType: ConversationType,
  requireMention: boolean,
  botName: string,
): { text: string; mentioned: boolean } | null {
  const trimmed = content.trim();
  if (conversationType !== 'group' || !requireMention) return { text: trimmed, mentioned: true };
  const name = botName.trim();
  if (!name) return null;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mention = new RegExp(`(^|[^A-Za-z0-9._%+\\-])@${escaped}(?=$|${MENTION_BOUNDARY})`, 'gu');
  const replaced = trimmed.replace(mention, '$1');
  if (replaced === trimmed) return null;
  // 微信的提及分隔符 U+2005/NBSP 归一为普通空格，便于规则文本匹配（如「请@小桥\u2005看下」→「请 看下」）
  const stripped = replaced.replace(/[\u2005\u00a0]/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  return { text: stripped, mentioned: true };
}

/** 自动回复规则：CRUD、试跑与入站匹配。回复统一经 OutboxService 入队。 */
export class RuleService {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly events: EventBus,
    private readonly accounts: AccountService,
    private readonly outbox: OutboxService,
    private readonly config: AppConfig,
  ) {}

  list(): Rule[] {
    const rows = this.db.prepare('SELECT * FROM rules ORDER BY priority ASC, created_at ASC, id ASC').all() as Row[];
    return rows.map(mapRule);
  }

  get(id: string): Rule {
    const row = this.db.prepare('SELECT * FROM rules WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw notFound('rule_not_found', '规则不存在');
    return mapRule(row);
  }

  create(input: RuleInput): Rule {
    const now = this.clock.now();
    const id = newId('rule');
    this.db.prepare(`
      INSERT INTO rules (id, name, enabled, priority, match_type, pattern, scope, scope_ids, reply_text,
                         cooldown_sec, max_per_day, once_per_conversation, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.name.trim(),
      input.enabled ? 1 : 0,
      input.priority,
      input.matchType,
      input.matchType === 'any' ? '' : input.pattern,
      input.scope,
      JSON.stringify(input.scopeIds),
      input.replyText,
      input.cooldownSec,
      input.maxPerDay,
      input.oncePerConversation ? 1 : 0,
      now,
      now,
    );
    const rule = this.get(id);
    this.events.emit('rule', { action: 'created', rule });
    return rule;
  }

  /** PUT 语义：整体替换规则内容。 */
  update(id: string, input: RuleInput): Rule {
    this.get(id);
    const now = this.clock.now();
    this.db.prepare(`
      UPDATE rules SET name = ?, enabled = ?, priority = ?, match_type = ?, pattern = ?, scope = ?, scope_ids = ?,
                       reply_text = ?, cooldown_sec = ?, max_per_day = ?, once_per_conversation = ?, updated_at = ?
      WHERE id = ?
    `).run(
      input.name.trim(),
      input.enabled ? 1 : 0,
      input.priority,
      input.matchType,
      input.matchType === 'any' ? '' : input.pattern,
      input.scope,
      JSON.stringify(input.scopeIds),
      input.replyText,
      input.cooldownSec,
      input.maxPerDay,
      input.oncePerConversation ? 1 : 0,
      now,
      id,
    );
    const rule = this.get(id);
    this.events.emit('rule', { action: 'updated', rule });
    return rule;
  }

  remove(id: string): void {
    this.get(id);
    this.db.prepare('DELETE FROM rules WHERE id = ?').run(id);
    this.events.emit('rule', { action: 'removed', ruleId: id });
  }

  /**
   * 试跑：复用线上相同的 @ 提及处理（群聊默认需要 @ 机器人）、模板账号昵称与时区渲染，
   * 并按会话限定范围匹配；不检查冷却/上限，也不产生规则命中或发送。
   */
  test(input: RuleTestInput): RuleTestResult {
    let account: Account | null = null;
    if (input.accountId) {
      account = this.accounts.get(input.accountId);
    } else {
      const existing = this.accounts.list();
      if (existing.length === 1) account = existing[0];
      else if (existing.length > 1) throw badRequest('account_required', '存在多个账号，规则试跑请指定 accountId');
    }
    const limits = account ? effectiveLimits(account, this.config.timezone) : null;
    const botName = account ? account.nickname?.trim() || account.name : 'wx-bridge';
    const timezone = limits?.window.timezone ?? this.config.timezone;
    const requireMention = limits ? limits.group.requireMention : false;

    const extracted = extractTextForMatching(input.text, input.conversationType, requireMention, botName);
    if (!extracted) {
      return {
        matched: null,
        reply: null,
        note: `群聊消息需要 @${botName} 后才会匹配（当前群聊策略要求回复时 @）`,
      };
    }
    const contactNickname =
      account && input.conversationType === 'private' && input.conversationId
        ? this.accounts.contacts(account.id).find((contact) => contact.id === input.conversationId)?.name
        : undefined;
    const nickname = input.nickname?.trim() || contactNickname || '朋友';
    const time = localHHMM(this.clock.now(), timezone);

    for (const rule of this.list()) {
      if (!rule.enabled) continue;
      if (!scopeApplies(rule, input.conversationType, input.conversationId)) continue;
      if (!matchesText(rule, extracted.text)) continue;
      const reply = renderReply(rule.replyText, { nickname, account: botName, time }).trim();
      return { matched: rule, reply: reply || null };
    }
    return { matched: null, reply: null };
  }

  private isThrottled(accountId: string, rule: Rule, conversationId: string, now: number): boolean {
    if (rule.cooldownSec > 0) {
      const row = this.db.prepare(
        'SELECT MAX(hit_at) AS latest FROM rule_hits WHERE account_id = ? AND rule_id = ? AND conversation_id = ?',
      ).get(accountId, rule.id, conversationId) as { latest: number | null } | undefined;
      if (row?.latest != null && now - row.latest < rule.cooldownSec * 1000) return true;
    }
    if (rule.oncePerConversation) {
      // 一次性标记独立存于 rule_once；rule_hits 的 35 天滚动清理不影响它
      const row = this.db.prepare(
        'SELECT 1 AS hit FROM rule_once WHERE account_id = ? AND rule_id = ? AND conversation_id = ? LIMIT 1',
      ).get(accountId, rule.id, conversationId);
      if (row) return true;
    }
    if (rule.maxPerDay > 0) {
      const row = this.db.prepare(
        'SELECT COUNT(*) AS c FROM rule_hits WHERE account_id = ? AND rule_id = ? AND hit_at > ?',
      ).get(accountId, rule.id, now - DAY_MS) as { c: number };
      if (row.c >= rule.maxPerDay) return true;
    }
    return false;
  }

  /**
   * 入站消息触发自动回复：取优先级最高的「可回复」规则（匹配 + 在范围内 + 未触发冷却/上限），
   * 通过 outbox 入队一条回复（带拟人延迟）。账号非 online 时不回复。
   */
  onInbound(account: Account, message: Message): void {
    if (!account.enabled || account.status !== 'online') return;
    if (message.isSelf || message.kind !== 'text') return;

    const limits = effectiveLimits(account, this.config.timezone);
    const botName = account.nickname?.trim() || account.name;
    const extracted = extractTextForMatching(message.content, message.conversationType, limits.group.requireMention, botName);
    if (!extracted) return;
    const now = this.clock.now();

    for (const rule of this.list()) {
      if (!rule.enabled) continue;
      if (!scopeApplies(rule, message.conversationType, message.conversationId)) continue;
      if (!matchesText(rule, extracted.text)) continue;
      if (this.isThrottled(account.id, rule, message.conversationId, now)) continue;

      const nickname = message.senderName
        || this.accounts.contacts(account.id).find((contact) => contact.id === message.senderId)?.name
        || message.senderId;
      const reply = renderReply(rule.replyText, {
        nickname,
        account: botName,
        time: localHHMM(now, limits.window.timezone),
      }).trim();
      if (!reply) continue;

      try {
        this.outbox.enqueue({
          accountId: account.id,
          conversationId: message.conversationId,
          content: reply,
          source: 'rule',
          priority: 10,
          notBefore: now,
          humanDelay: true,
          meta: { ruleId: rule.id, replyToMessageId: message.id },
        });
      } catch (error) {
        if (error instanceof AppError) {
          // 被守卫拦截/账号暂停/内容超长：记录事件，不命中、不抛给入站路径
          this.events.emit('rule', { action: 'enqueue_failed', ruleId: rule.id, code: error.code, message: error.message });
          return;
        }
        throw error;
      }

      this.db.prepare('INSERT INTO rule_hits (account_id, rule_id, conversation_id, hit_at) VALUES (?, ?, ?, ?)')
        .run(account.id, rule.id, message.conversationId, now);
      if (rule.oncePerConversation) {
        this.db.prepare('INSERT OR IGNORE INTO rule_once (account_id, rule_id, conversation_id, created_at) VALUES (?, ?, ?, ?)')
          .run(account.id, rule.id, message.conversationId, now);
      }
      // 全局过期清理：rule_hits 的 35 天滚动窗口跨账号统一清理，不区分 account_id。
      this.db.prepare('DELETE FROM rule_hits WHERE hit_at < ?').run(now - 35 * DAY_MS);
      return;
    }
  }
}
