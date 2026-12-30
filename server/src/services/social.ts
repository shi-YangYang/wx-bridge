import type { AdapterRegistry } from '../adapters/registry.js';
import { ProtocolCapabilityError } from '../adapters/native-api.js';
import type { Db } from '../db/index.js';
import type { Clock } from '../domain/clock.js';
import { AppError, conflict, notFound, unprocessable } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { LoggerLike } from '../domain/logger.js';
import type { Account } from '../domain/types.js';
import type { AccountService } from './accounts.js';
import type { MessageService } from './messages.js';
import type { EventBus } from './events.js';

export type SocialDomain = 'contacts' | 'contact-labels' | 'friend-requests' | 'moments' | 'groups'
  | 'native/me' | 'native/favorites' | 'native/transfers' | 'native/miniprogram' | 'native/messages'
  | 'native/chats' | 'native/stickers' | 'native/calls' | 'native/media-jobs' | 'native/account-operations';

export const NATIVE_EXTENSION_DOMAINS = ['me', 'favorites', 'transfers', 'miniprogram', 'messages', 'chats', 'stickers', 'calls', 'media-jobs', 'account-operations'] as const;
export type SocialAction = string;

interface ActionRow {
  id: string;
  account_id: string;
  domain: string;
  action: string;
  idempotency_key: string | null;
  status: 'pending' | 'completed' | 'failed' | 'unknown';
  request_json: string;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  target_id: string | null;
  created_at: number;
  updated_at: number;
}

interface RejectionRow {
  account_id: string;
  request_id: string;
  peer_id: string | null;
  expected_version: string | null;
  rejected_at: number;
  remote_applied: number;
}

const READ_ACTIONS: Record<SocialDomain, Set<string>> = {
  contacts: new Set(['list', 'find', 'get', 'remark-image', 'search', 'lookup', 'refresh', 'sync']),
  'contact-labels': new Set(['list', 'refresh']),
  'friend-requests': new Set(['list', 'get']),
  moments: new Set(['list', 'get', 'status', 'article', 'media', 'download', 'notices']),
  groups: new Set(['list', 'find', 'lookup', 'get', 'search', 'refresh', 'sync', 'members-list', 'members-get', 'pins-list', 'qr-code']),
  'native/me': new Set(['get', 'qr', 'avatar-get', 'cover-get']),
  'native/favorites': new Set(['list', 'get', 'tags', 'article', 'media', 'download']),
  'native/transfers': new Set(['list']),
  'native/miniprogram': new Set(['info', 'fetch']),
  'native/messages': new Set(['transcribe', 'article', 'reminders', 'download', 'sync', 'sends-get', 'send-status', 'sends-lookup', 'red-packet-show', 'downloads-get', 'downloads-save', 'voice-get']),
  'native/chats': new Set(['list', 'find']),
  'native/stickers': new Set(['list', 'show', 'download', 'packs-list', 'packs-browse', 'packs-show', 'packs-items', 'packs-download']),
  'native/calls': new Set(['status', 'devices']),
  'native/media-jobs': new Set(['get']),
  'native/account-operations': new Set(['get']),
};

const IDEMPOTENT_ACTION_KEYS = new Set([
  'friend-requests:accept', 'friend-requests:send',
  'moments:comment', 'moments:post',
  'groups:create', 'groups:rename', 'groups:leave', 'groups:announce', 'groups:members-add', 'groups:members-remove',
  'native/me:set', 'native/me:qr-reset', 'native/me:avatar-set', 'native/me:cover-set',
  'native/favorites:add-text', 'native/favorites:add-message', 'native/favorites:add-note', 'native/favorites:edit-note', 'native/favorites:remove', 'native/favorites:star', 'native/favorites:set-tags', 'native/favorites:tags-rename', 'native/favorites:tags-remove',
  'native/messages:translate', 'native/messages:reminder-add', 'native/messages:reminder-remove', 'native/messages:download-detach', 'native/messages:downloads-cancel', 'native/messages:sends-cancel', 'native/messages:red-packet-open', 'native/messages:transfer-accept', 'native/messages:transfer-refuse', 'native/messages:voice-cancel', 'native/messages:voice-retry',
  'native/chats:typing', 'native/chats:fold', 'native/chats:unfold',
  'native/stickers:prepare', 'native/stickers:add', 'native/stickers:remove', 'native/stickers:move', 'native/stickers:sync', 'native/stickers:packs-add', 'native/stickers:packs-remove',
  'native/media-jobs:cancel', 'native/media-jobs:retry', 'native/media-jobs:repair-writeback',
  'native/account-operations:cancel',
]);

const UNCERTAIN_ACTIONS = new Set([
  'friend-requests:accept', 'friend-requests:send', 'friend-requests:reject',
  'moments:comment', 'moments:post', 'moments:delete',
  'groups:create', 'groups:rename', 'groups:leave', 'groups:announce', 'groups:members-add', 'groups:members-remove',
  'native/me:set', 'native/me:qr-reset', 'native/me:avatar-set', 'native/me:cover-set',
  'native/favorites:add-text', 'native/favorites:add-message', 'native/favorites:add-note', 'native/favorites:edit-note', 'native/favorites:remove', 'native/favorites:star', 'native/favorites:set-tags', 'native/favorites:tags-rename', 'native/favorites:tags-remove',
  'native/messages:translate', 'native/messages:reminder-add', 'native/messages:reminder-remove', 'native/messages:download-detach', 'native/messages:downloads-cancel', 'native/messages:sends-cancel', 'native/messages:red-packet-open', 'native/messages:transfer-accept', 'native/messages:transfer-refuse', 'native/messages:voice-cancel', 'native/messages:voice-retry',
  'native/chats:typing', 'native/chats:fold', 'native/chats:unfold',
  'native/stickers:prepare', 'native/stickers:add', 'native/stickers:remove', 'native/stickers:move', 'native/stickers:sync', 'native/stickers:packs-add', 'native/stickers:packs-remove',
  'native/media-jobs:cancel', 'native/media-jobs:retry', 'native/media-jobs:repair-writeback',
  'native/account-operations:cancel',
]);

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function sameStoredRequest(storedJson: string, payload: Record<string, unknown>): boolean {
  try {
    const stored = JSON.parse(storedJson) as unknown;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
    const storedRecord = { ...(stored as Record<string, unknown>) };
    const current = { ...payload };
    delete storedRecord.idempotencyKey;
    delete current.idempotencyKey;
    return stableJson(storedRecord) === stableJson(current);
  } catch {
    return false;
  }
}

function isUncertainCode(code: string): boolean {
  return code === 'timeout' || code === 'transient' || code === 'unknown' || code === 'outcome_unknown'
    || code.endsWith('_uncertain') || code.endsWith('_unknown')
    || code.includes('idempotency_conflict');
}

function statusForCode(code: string): number {
  if (code === 'offline') return 503;
  if (code === 'timeout' || code === 'transient') return 503;
  if (code === 'risk' || code === 'rate_limited') return 429;
  if (code === 'unsupported') return 422;
  if (code === 'article_link_required') return 409;
  if (code === 'not_found' || code.includes('_not_found')) return 404;
  if (code.includes('forbidden') || code.includes('not_own') || code.includes('owner_required') || code.includes('permission')) return 403;
  if (code.includes('stale') || code.includes('not_actionable') || code.includes('conflict') || code.includes('in_progress') || code.includes('expired') || code.includes('pending') || code.includes('uncertain') || code.includes('unknown')) return 409;
  return 422;
}

/**
 * 社交域服务：联系人、好友申请、朋友圈、群组。
 * 读操作直通 Native API；写操作先落 social_actions 审计与幂等记录，再调用 Native API，保留原生内核的“结果未知”状态。
 */
export class SocialService {
  constructor(
    private readonly db: Db,
    private readonly accounts: AccountService,
    private readonly adapters: AdapterRegistry,
    private readonly events: EventBus,
    private readonly clock: Clock,
    private readonly logger: LoggerLike,
    private readonly messages: MessageService,
  ) {}

  private account(accountId: string): Account {
    return this.accounts.get(accountId);
  }

  private actionRow(id: string): ActionRow | undefined {
    return this.db.prepare('SELECT * FROM social_actions WHERE id = ?').get(id) as unknown as ActionRow | undefined;
  }

  getAction(accountId: string, actionId: string): Record<string, unknown> {
    this.account(accountId);
    const row = this.db.prepare('SELECT * FROM social_actions WHERE id = ? AND account_id = ?')
      .get(actionId, accountId) as unknown as ActionRow | undefined;
    if (!row) throw notFound('social_action_not_found', '社交动作不存在');
    return this.presentAction(row);
  }

  listActions(accountId: string, limit = 50): Record<string, unknown>[] {
    this.account(accountId);
    const rows = this.db.prepare('SELECT * FROM social_actions WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(accountId, Math.max(1, Math.min(200, limit))) as unknown as ActionRow[];
    return rows.map((row) => this.presentAction(row));
  }

  private presentAction(row: ActionRow): Record<string, unknown> {
    return {
      id: row.id,
      accountId: row.account_id,
      domain: row.domain,
      action: row.action,
      idempotencyKey: row.idempotency_key,
      status: row.status,
      result: parseJson<Record<string, unknown> | null>(row.result_json, null),
      errorCode: row.error_code,
      errorMessage: row.error_message,
      targetId: row.target_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  capabilities(accountId: string): Record<string, unknown> {
    const account = this.account(accountId);
    const adapter = this.adapters.get(account.adapter);
    const raw = adapter.capabilities?.(account) ?? {};
    return {
      adapter: account.adapter,
      connected: adapter.isConnected?.(account.id) ?? false,
      contacts: raw.contacts === true,
      contactLabels: raw.contactLabels === true,
      friendRequests: raw.friendRequests === true,
      friendRequestRemoteReject: raw.friendRequestRemoteReject === true,
      friendRequestRemoteCancel: raw.friendRequestRemoteCancel === true,
      moments: raw.moments === true,
      groups: raw.groups === true,
      events: Array.isArray(raw.events) ? raw.events : [],
      nativeExtensions: raw.nativeExtensions && typeof raw.nativeExtensions === 'object' ? raw.nativeExtensions : null,
    };
  }

  async perform(
    accountId: string,
    domain: SocialDomain,
    action: string,
    input: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const account = this.account(accountId);
    const payload = { ...input };
    delete payload.accountId;
    delete payload.idempotencyKey;
    const providedKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim().slice(0, 200)
      : null;
    // 只读发送查询需要把幂等键原样传给原生内核；其余动作的幂等键由审计逻辑消费。
    if (domain === 'native/messages' && action === 'sends-lookup' && providedKey) {
      payload.idempotencyKey = providedKey;
    }
    const isRead = READ_ACTIONS[domain]?.has(action) === true;
    if (!isRead) {
      const written = await this.performWrite(account, domain, action, payload, providedKey);
      if (domain === 'contacts' && (action === 'set' || action === 'remove')) {
        try {
          await this.refreshContactsCache(account);
        } catch (error) {
          // 写操作已经完成，目录刷新失败不能把它误报为写入失败；标记缓存仍旧后返回。
          this.logger.warn({ err: error, accountId: account.id }, 'contacts cache refresh failed after write');
          return { ...written, cacheRefreshFailed: true };
        }
      }
      return written;
    }
    try {
      const rawResult = await this.call(account, domain, action, payload);
      if (domain === 'contacts' && action === 'sync') {
        // 原生 sync 只返回操作状态，不含目录；完成后分页拉全并做权威快照替换。
        await this.refreshContactsCache(account);
      } else if (domain === 'contacts' && (action === 'list' || action === 'find' || action === 'get' || action === 'refresh')) {
        this.cacheContactsResult(account.id, rawResult);
      }
      const result = this.applyRemarks(account.id, domain, action, rawResult);
      return domain === 'friend-requests' && action === 'list'
        ? this.filterRejectedRequests(account.id, result)
        : result;
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /** 把 Native API 联系人列表写入本地目录缓存（保留原始昵称与备注两列）。 */
  private cacheContactsResult(accountId: string, result: Record<string, unknown>): void {
    const raw = Array.isArray(result.items) ? result.items as Array<Record<string, unknown>> : (result.id ? [result] : []);
    const contacts = raw.map((item) => {
      if (item.deleted === true) return null;
      const id = String(item.id ?? '').trim();
      return {
        id,
        name: String(item.nickname || item.displayName || item.name || item.remark || '').trim(),
        remark: typeof item.remark === 'string' ? item.remark : null,
        kind: item.kind === 'group' || id.endsWith('@chatroom') ? 'group' : 'private',
      };
    }).filter((item): item is { id: string; name: string; remark: string | null; kind: 'group' | 'private' } => Boolean(item?.id));
    if (contacts.length > 0) this.messages.syncDirectoryContacts(accountId, contacts);
  }

  private async refreshContactsCache(account: Account): Promise<void> {
    const mapped = new Map<string, {
      id: string; name: string; remark: string | null; kind: 'group' | 'private';
    }>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let complete = false;
    let partialCoverage = false;
    // 与运行时目录同步一致：全部页成功才做权威清理；重复游标或超过 500 页视为不完整，仅 upsert。
    for (let page = 0; page < 500; page += 1) {
      const result = await this.call(account, 'contacts', 'list', {
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      const coverage = result.coverage && typeof result.coverage === 'object' && !Array.isArray(result.coverage)
        ? result.coverage as Record<string, unknown>
        : null;
      if (coverage?.partial === true) partialCoverage = true;
      const items = Array.isArray(result.items) ? result.items as Array<Record<string, unknown>> : [];
      for (const item of items) {
        const id = String(item.id ?? '').trim();
        if (!id) continue;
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
      this.messages.syncDirectoryContacts(account.id, [...mapped.values()], { complete });
    }
  }

  /**
   * 备注名优先：朋友圈作者/评论/点赞/互动消息与群成员、好友申请等返回体，
   * 只要存在联系人备注就用备注覆盖真实昵称；没有备注时保留原始显示名。
   */
  private applyRemarks(accountId: string, domain: SocialDomain, action: string, result: Record<string, unknown>): Record<string, unknown> {
    if (!['moments', 'groups', 'friend-requests'].includes(domain)) return result;
    const remarks = this.messages.remarkDirectory(accountId);
    if (remarks.size === 0) return result;
    const pick = (id: unknown, fallback: unknown): string => {
      const key = id === undefined || id === null ? '' : String(id);
      const remark = key ? remarks.get(key) : undefined;
      if (remark) return remark;
      return typeof fallback === 'string' && fallback.trim() ? fallback : key;
    };
    const mapPost = (raw: unknown): unknown => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
      const post = { ...(raw as Record<string, unknown>) };
      if (post.author !== undefined && post.author !== null) post.authorName = pick(post.author, post.authorName);
      if (Array.isArray(post.likes)) {
        post.likes = post.likes.map((rawLike) => {
          if (!rawLike || typeof rawLike !== 'object') return rawLike;
          const like = rawLike as Record<string, unknown>;
          return { ...like, name: pick(like.user ?? like.wxid ?? like.author, like.name ?? like.nickname) };
        });
      }
      if (Array.isArray(post.comments)) {
        post.comments = post.comments.map((rawComment) => {
          if (!rawComment || typeof rawComment !== 'object') return rawComment;
          const comment = { ...(rawComment as Record<string, unknown>) };
          comment.name = pick(comment.user ?? comment.author ?? comment.fromUsername, comment.name ?? comment.authorName ?? comment.fromNickname);
          if (comment.replyTo !== undefined && comment.replyTo !== null) comment.replyToName = pick(comment.replyTo, comment.replyToName);
          return comment;
        });
      }
      return post;
    };
    if (domain === 'moments') {
      if (action === 'list' && Array.isArray(result.items)) return { ...result, items: result.items.map(mapPost) };
      if (action === 'get') {
        if (result.moment) return { ...result, moment: mapPost(result.moment) };
        if (result.id) return mapPost(result) as Record<string, unknown>;
        return result;
      }
      if (action === 'notices' && Array.isArray(result.items)) {
        return {
          ...result,
          items: result.items.map((rawNotice) => {
            if (!rawNotice || typeof rawNotice !== 'object') return rawNotice;
            const notice = { ...(rawNotice as Record<string, unknown>) };
            const who = notice.user ?? notice.author ?? notice.fromUsername ?? notice.wxid;
            if (who !== undefined && who !== null) {
              const remark = remarks.get(String(who));
              if (remark) {
                notice.name = remark;
                notice.authorName = remark;
                notice.fromNickname = remark;
              }
            }
            return notice;
          }),
        };
      }
      return result;
    }
    if (domain === 'groups' && (action === 'members-list' || action === 'members-get')) {
      const mapMember = (raw: unknown): unknown => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
        const member = raw as Record<string, unknown>;
        const uid = String(member.username ?? member.id ?? member.wxid ?? member.user ?? '');
        const remark = uid ? remarks.get(uid) : undefined;
        return remark ? { ...member, displayName: remark, name: remark } : member;
      };
      if (Array.isArray(result.items)) return { ...result, items: result.items.map(mapMember) };
      if (result.member && typeof result.member === 'object') return { ...result, member: mapMember(result.member) };
      return mapMember(result) as Record<string, unknown>;
    }
    if (domain === 'friend-requests' && action === 'list' && Array.isArray(result.items)) {
      return {
        ...result,
        items: result.items.map((rawItem) => {
          if (!rawItem || typeof rawItem !== 'object') return rawItem;
          const item = rawItem as Record<string, unknown>;
          const id = item.peerId ?? item.id;
          const remark = id !== undefined && id !== null ? remarks.get(String(id)) : undefined;
          return remark ? { ...item, displayName: remark } : item;
        }),
      };
    }
    return result;
  }

  private async performWrite(
    account: Account,
    domain: SocialDomain,
    action: string,
    payload: Record<string, unknown>,
    providedKey: string | null,
  ): Promise<Record<string, unknown>> {
    if (domain === 'friend-requests' && (action === 'reject' || action === 'cancel' || action === 'ignore')) {
      return this.rejectRequest(account, action, payload, providedKey);
    }
    const now = this.clock.now();
    const actionId = newId('soc');
    const supportsIdem = IDEMPOTENT_ACTION_KEYS.has(`${domain}:${action}`);
    const idempotencyKey = providedKey ?? (supportsIdem ? actionId : null);
    const targetId = this.targetId(domain, action, payload);
    if (providedKey) {
      const existing = this.db.prepare('SELECT * FROM social_actions WHERE account_id = ? AND idempotency_key = ?')
        .get(account.id, providedKey) as unknown as ActionRow | undefined;
      if (existing) {
        if (existing.domain !== domain || existing.action !== action
          || (existing.target_id ?? null) !== targetId || !sameStoredRequest(existing.request_json, payload)) {
          throw conflict('idempotency_conflict', '同一幂等键已用于不同的操作、目标或请求内容', {
            actionId: existing.id, status: existing.status,
          });
        }
        if (existing.status === 'completed') {
          return { ...(parseJson<Record<string, unknown>>(existing.result_json, {})), actionId: existing.id, replayed: true };
        }
        if (existing.status === 'unknown') {
          throw new AppError(409, existing.error_code || 'outcome_unknown', '上次操作结果未知，请先核对原生内核状态后再决定是否重试', {
            actionId: existing.id, status: 'unknown',
          });
        }
        if (existing.status === 'pending') {
          throw conflict('action_in_progress', '同一幂等键的操作仍在处理中', { actionId: existing.id });
        }
        throw new AppError(409, existing.error_code || 'action_failed', existing.error_message || '同一幂等键的上次操作失败', {
          actionId: existing.id, status: 'failed',
        });
      }
    }
    const callPayload = supportsIdem ? { ...payload, idempotencyKey } : payload;
    this.db.prepare(`
      INSERT INTO social_actions (id, account_id, domain, action, idempotency_key, status, request_json, target_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `).run(
      actionId, account.id, domain, action, idempotencyKey,
      JSON.stringify(callPayload).slice(0, 200_000),
      targetId, now, now,
    );
    try {
      const result = await this.call(account, domain, action, callPayload);
      const completedAt = this.clock.now();
      this.db.prepare("UPDATE social_actions SET status = 'completed', result_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(result).slice(0, 500_000), completedAt, actionId);
      this.events.emit('social', { accountId: account.id, domain, action, actionId, status: 'completed' });
      return { ...result, actionId };
    } catch (error) {
      const code = error instanceof ProtocolCapabilityError ? error.code : 'invalid';
      const message = error instanceof Error ? error.message : String(error);
      const uncertain = UNCERTAIN_ACTIONS.has(`${domain}:${action}`) && isUncertainCode(code);
      const status = uncertain ? 'unknown' : 'failed';
      this.db.prepare('UPDATE social_actions SET status = ?, error_code = ?, error_message = ?, updated_at = ? WHERE id = ?')
        .run(status, code, message.slice(0, 1000), this.clock.now(), actionId);
      this.events.emit('social', { accountId: account.id, domain, action, actionId, status });
      throw new AppError(statusForCode(code), code, message, { actionId, status, outcomeUnknown: uncertain });
    }
  }

  private async rejectRequest(
    account: Account,
    action: 'reject' | 'cancel' | 'ignore',
    payload: Record<string, unknown>,
    providedKey: string | null,
  ): Promise<Record<string, unknown>> {
    const requestId = String(payload.id ?? payload.requestId ?? '').trim();
    if (!requestId) throw unprocessable('invalid', '好友申请 ID 不能为空');
    if (payload.expectedVersion === undefined || payload.expectedVersion === null || String(payload.expectedVersion).trim() === '') {
      throw unprocessable('invalid', '必须提供 expectedVersion');
    }
    const expectedVersion = String(payload.expectedVersion);
    const now = this.clock.now();
    const actionId = newId('soc');
    const idempotencyKey = providedKey ?? actionId;
    const targetId = requestId;
    if (providedKey) {
      const existing = this.db.prepare('SELECT * FROM social_actions WHERE account_id = ? AND idempotency_key = ?')
        .get(account.id, providedKey) as unknown as ActionRow | undefined;
      if (existing) {
        if (existing.domain !== 'friend-requests' || existing.action !== action
          || (existing.target_id ?? null) !== targetId || !sameStoredRequest(existing.request_json, payload)) {
          throw conflict('idempotency_conflict', '同一幂等键已用于不同的操作、目标或请求内容', {
            actionId: existing.id, status: existing.status,
          });
        }
        if (existing.status === 'completed') {
          return { ...(parseJson<Record<string, unknown>>(existing.result_json, {})), actionId: existing.id, replayed: true };
        }
        if (existing.status === 'unknown') {
          throw new AppError(409, existing.error_code || 'outcome_unknown', existing.error_message || '上次操作结果未知，请先核对原生内核状态后再决定是否重试', {
            actionId: existing.id, status: 'unknown', outcomeUnknown: true,
          });
        }
        if (existing.status === 'pending') {
          throw conflict('action_in_progress', '同一幂等键的操作仍在处理中', { actionId: existing.id });
        }
        throw new AppError(409, existing.error_code || 'action_failed', existing.error_message || '同一幂等键的上次操作失败', {
          actionId: existing.id, status: 'failed',
        });
      }
    }
    this.db.prepare(`
      INSERT INTO social_actions (id, account_id, domain, action, idempotency_key, status, request_json, target_id, created_at, updated_at)
      VALUES (?, ?, 'friend-requests', ?, ?, 'pending', ?, ?, ?, ?)
    `).run(actionId, account.id, action, idempotencyKey, JSON.stringify(payload), targetId, now, now);
    try {
      const result = await this.call(account, 'friend-requests', action, { ...payload, idempotencyKey });
      const peerId = typeof (result as any).peerId === 'string' ? (result as any).peerId : null;
      const finishedAt = this.clock.now();
      // 只有 Native API 报告真实远端提交（补丁协议 verifyuser opcode 4）时才标记 remoteRejected；
      // 旧版内核本地清理或 cancel/ignore 永远为 false，绝不把本地隐藏伪装成远端成功。
      const remoteRejected = action === 'reject' && result.remoteApplied === true && result.remoteRejected === true;
      const remoteApplied = remoteRejected ? 1 : 0;
      this.db.prepare(`
        INSERT INTO friend_request_rejections (account_id, request_id, peer_id, expected_version, rejected_at, remote_applied)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, request_id) DO UPDATE SET peer_id = excluded.peer_id,
          expected_version = excluded.expected_version, rejected_at = excluded.rejected_at, remote_applied = excluded.remote_applied
      `).run(account.id, requestId, peerId, expectedVersion, finishedAt, remoteApplied);
      const finalResult = {
        ...result,
        requestId,
        remoteApplied: remoteRejected,
        remoteRejected,
        remoteCanceled: false,
        localOnly: !remoteRejected,
        action,
      };
      this.db.prepare("UPDATE social_actions SET status = 'completed', result_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(finalResult), finishedAt, actionId);
      this.events.emit('social', { accountId: account.id, domain: 'friend-requests', action, actionId, status: 'completed' });
      return { ...finalResult, actionId };
    } catch (error) {
      const code = error instanceof ProtocolCapabilityError ? error.code : 'invalid';
      const message = error instanceof Error ? error.message : String(error);
      const uncertain = action === 'reject' && isUncertainCode(code);
      const status = uncertain ? 'unknown' : 'failed';
      this.db.prepare('UPDATE social_actions SET status = ?, error_code = ?, error_message = ?, updated_at = ? WHERE id = ?')
        .run(status, code, message.slice(0, 1000), this.clock.now(), actionId);
      throw new AppError(statusForCode(code), code, message, { actionId, status, outcomeUnknown: uncertain });
    }
  }

  private filterRejectedRequests(accountId: string, result: Record<string, unknown>): Record<string, unknown> {
    const items = Array.isArray(result.items) ? result.items as Array<Record<string, unknown>> : null;
    if (!items) return result;
    const rejections = this.db.prepare('SELECT * FROM friend_request_rejections WHERE account_id = ?').all(accountId) as unknown as RejectionRow[];
    if (rejections.length === 0) return result;
    const byId = new Map(rejections.map((row) => [row.request_id, row]));
    let hiddenIncoming = 0;
    const kept = items.filter((item) => {
      const id = typeof item.id === 'string' ? item.id : '';
      const version = item.version === undefined || item.version === null ? '' : String(item.version);
      const rejection = byId.get(id);
      if (!rejection) return true;
      if (version && rejection.expected_version && version !== rejection.expected_version) return true;
      if (String(item.direction || '').toLowerCase() === 'incoming') hiddenIncoming += 1;
      return false;
    });
    const pendingRaw = Number(result.pendingIncomingCount ?? 0);
    return {
      ...result,
      items: kept,
      pendingIncomingCount: Math.max(0, pendingRaw - hiddenIncoming),
      locallyRejectedHidden: items.length - kept.length,
    };
  }

  private targetId(domain: SocialDomain, action: string, payload: Record<string, unknown>): string | null {
    const id = payload.id ?? payload.requestId ?? payload.messageId ?? payload.pinId ?? payload.operationId ?? payload.tagId;
    if (id !== undefined && id !== null && String(id).trim()) return String(id).trim();
    if (domain === 'groups' && action === 'create' && Array.isArray(payload.members)) return null;
    return null;
  }

  private async call(
    account: Account,
    domain: SocialDomain,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const adapter = this.adapters.get(account.adapter);
    if (typeof adapter.socialRequest !== 'function') {
      throw new ProtocolCapabilityError('unsupported', '当前适配器不支持社交扩展能力（仅 Native API）', 422);
    }
    try {
      const response = await adapter.socialRequest(account, {
        path: `/${domain}`,
        body: { action, payload },
        timeoutMs: this.timeoutFor(domain, action),
      });
      const result = response.result;
      return result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : {};
    } catch (error) {
      if (error instanceof ProtocolCapabilityError) throw error;
      this.logger.warn({ err: (error as Error).message, domain, action }, 'social request failed unexpectedly');
      throw error;
    }
  }

  private mapError(error: unknown): AppError {
    if (error instanceof AppError) return error;
    if (error instanceof ProtocolCapabilityError) {
      const friendly = error.code === 'article_link_required'
        ? '这条分享不含可读取的公众号文章，请直接打开原链接'
        : error.message;
      return new AppError(statusForCode(error.code), error.code, friendly, { raw: true });
    }
    return unprocessable('social_request_failed', error instanceof Error ? error.message : '社交请求失败');
  }

  private timeoutFor(domain: SocialDomain, action: string): number {
    if (domain === 'native/me' && ['avatar-get', 'cover-get'].includes(action)) return 60_000;
    if (domain === 'native/me' && ['avatar-set', 'cover-set'].includes(action)) return 100_000;
    if (domain === 'native/me' && action === 'set') return 55_000;
    if (domain === 'native/favorites' && ['download', 'add-note', 'edit-note'].includes(action)) return 310_000;
    if (domain === 'native/messages' && action === 'download') return 310_000;
    if (domain === 'native/messages' && action === 'downloads-save') return 190_000;
    if (domain === 'native/messages' && action === 'sync') return 100_000;
    if (domain === 'native/messages' && action === 'reminder-add') return 55_000;
    if (domain === 'native/messages' && ['sends-get', 'send-status', 'sends-lookup', 'sends-cancel', 'red-packet-show', 'red-packet-open', 'transfer-accept', 'transfer-refuse', 'downloads-get', 'downloads-cancel', 'voice-get', 'voice-cancel', 'voice-retry'].includes(action)) return 75_000;
    if (domain === 'native/messages' && action === 'download-detach') return 55_000;
    if (domain === 'native/miniprogram' && action === 'fetch') return 130_000;
    if (domain === 'native/miniprogram' && action === 'info') return 55_000;
    if (domain === 'native/chats') return action === 'fold' || action === 'unfold' ? 70_000 : 40_000;
    if (domain === 'native/stickers') {
      if (['prepare', 'add', 'download', 'packs-download'].includes(action)) return 190_000;
      if (['sync', 'packs-add', 'packs-remove'].includes(action)) return 130_000;
      if (['remove', 'move'].includes(action)) return 105_000;
      return 40_000;
    }
    if (domain === 'native/calls') return action === 'devices' ? 35_000 : 30_000;
    if (domain === 'native/media-jobs') return action === 'repair-writeback' ? 80_000 : 70_000;
    if (domain === 'native/favorites' && ['remove', 'set-tags', 'media'].includes(action)) return 100_000;
    if (domain === 'native/favorites' && action === 'star') return 70_000;
    if (domain === 'native/favorites' && action === 'article') return 70_000;
    if (domain === 'native/favorites' && ['add-text', 'add-message'].includes(action)) return 65_000;
    if (domain === 'native/messages' && ['transcribe', 'translate', 'article'].includes(action)) return 70_000;
    if (domain.startsWith('native/') && (action === 'cancel' || action === 'qr-reset' || action === 'star' || action === 'tags-rename' || action === 'tags-remove')) return 55_000;
    if (domain === 'moments' && (action === 'post' || action === 'download')) return 130_000;
    if (domain === 'moments' && (action === 'media' || action === 'article')) return 70_000;
    if (domain === 'groups' && ['create', 'members-add', 'members-remove', 'announce', 'qr-code'].includes(action)) return 70_000;
    if (domain === 'contacts' && ['sync', 'search', 'lookup'].includes(action)) return 45_000;
    return 45_000;
  }
}
