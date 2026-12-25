import type { Clock } from '../domain/clock.js';
import { newId } from '../domain/ids.js';
import { unprocessable } from '../domain/errors.js';
import type {
  Account,
  AdapterContact,
  ConversationType,
  InboundMessage,
  Message,
  MessageDirection,
  MessageKind,
  UserIdentity,
} from '../domain/types.js';
import type { Db } from '../db/index.js';
import type { EventBus } from './events.js';
import { mapContact, mapMessage, mapUserIdentity, type Row } from './mappers.js';

const MESSAGE_KINDS: readonly MessageKind[] = ['text', 'image', 'file', 'voice', 'video', 'other'];

export interface IngestResult {
  message: Message;
  duplicate: boolean;
}

export interface ConversationSummary {
  conversationId: string;
  name: string;
  conversationType: ConversationType;
  lastMessage: Message;
  lastAt: number;
  memberCount: number | null;
}

export interface ListMessagesOptions {
  accountId?: string;
  conversationId?: string;
  direction?: MessageDirection;
  search?: string;
  since?: number;
  before?: number;
  limit?: number;
}

export interface ListUsersOptions {
  accountId: string;
  search?: string;
  includeSelf?: boolean;
  limit?: number;
}

/** 入站/出站消息的唯一写入方，负责 externalId 去重与联系人缓存更新。 */
export class MessageService {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly events: EventBus,
  ) {}

  ingest(accountId: string, inbound: InboundMessage): IngestResult {
    const now = this.clock.now();
    const kind: MessageKind = MESSAGE_KINDS.includes(inbound.kind) ? inbound.kind : 'other';
    const conversationType: ConversationType = inbound.conversationType === 'group' ? 'group' : 'private';
    const conversationId = String(inbound.conversationId ?? '').trim();
    const senderId = String(inbound.senderId ?? '').trim() || conversationId;
    if (!conversationId) throw unprocessable('invalid_message', '缺少 conversationId');
    const content = String(inbound.content ?? '');
    const externalId = inbound.externalId ? String(inbound.externalId) : null;
    const isSelf = Boolean(inbound.isSelf);

    if (externalId) {
      const existing = this.db.prepare('SELECT * FROM messages WHERE account_id = ? AND external_id = ?')
        .get(accountId, externalId) as Row | undefined;
      if (existing) return { message: mapMessage(existing), duplicate: true };
    }

    let createdAt = now;
    if (typeof inbound.timestamp === 'number' && Number.isFinite(inbound.timestamp) && inbound.timestamp > 0) {
      // 不使用未来时间，避免打乱排序与回复窗口判断
      createdAt = Math.min(Math.round(inbound.timestamp), now);
    }

    const id = newId('msg');
    this.db.prepare(`
      INSERT INTO messages (id, account_id, conversation_id, conversation_name, conversation_type, sender_id, sender_name,
                            direction, kind, content, external_id, is_self, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'in', ?, ?, ?, ?, ?)
    `).run(
      id,
      accountId,
      conversationId,
      inbound.conversationName ?? null,
      conversationType,
      senderId,
      inbound.senderName ?? null,
      kind,
      content,
      externalId,
      isSelf ? 1 : 0,
      createdAt,
    );

    // 缓存联系人名称/类型，供会话列表、规则 @ 判断与类型判定使用（不覆盖已有备注名）
    if (conversationType === 'group') {
      if (!isSelf && senderId !== conversationId) {
        this.upsertContact(accountId, { id: senderId, name: inbound.senderName || senderId, kind: 'private' });
      }
      const existingGroup = this.getContact(accountId, conversationId);
      this.upsertContact(accountId, {
        id: conversationId,
        name: inbound.conversationName || existingGroup?.name || conversationId,
        kind: 'group',
      });
    } else {
      const existing = this.getContact(accountId, conversationId);
      this.upsertContact(accountId, {
        id: conversationId,
        name: inbound.conversationName || inbound.senderName || existing?.name || conversationId,
        kind: 'private',
      });
    }

    const message: Message = {
      id,
      accountId,
      conversationId,
      conversationName: inbound.conversationName ?? null,
      conversationType,
      senderId,
      senderName: inbound.senderName ?? null,
      direction: 'in',
      kind,
      content,
      mediaPath: null,
      externalId,
      isSelf,
      createdAt,
    };
    this.events.emit('message', { message });
    return { message, duplicate: false };
  }

  recordOutbound(account: Account, input: {
    conversationId: string;
    conversationType: ConversationType;
    conversationName?: string | null;
    content: string;
    kind?: MessageKind;
    mediaPath?: string | null;
    timestamp?: number;
  }): Message {
    const now = input.timestamp ?? this.clock.now();
    const id = newId('msg');
    const senderId = account.wxid ?? 'self';
    const senderName = account.nickname ?? account.name;
    const kind: MessageKind = input.kind ?? 'text';
    this.db.prepare(`
      INSERT INTO messages (id, account_id, conversation_id, conversation_name, conversation_type, sender_id, sender_name,
                            direction, kind, content, media_path, external_id, is_self, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'out', ?, ?, ?, NULL, 1, ?)
    `).run(id, account.id, input.conversationId, input.conversationName ?? null, input.conversationType, senderId, senderName, kind, input.content, input.mediaPath ?? null, now);
    const message: Message = {
      id,
      accountId: account.id,
      conversationId: input.conversationId,
      conversationName: input.conversationName ?? null,
      conversationType: input.conversationType,
      senderId,
      senderName,
      direction: 'out',
      kind,
      content: input.content,
      mediaPath: input.mediaPath ?? null,
      externalId: null,
      isSelf: true,
      createdAt: now,
    };
    this.events.emit('message', { message });
    return message;
  }

  upsertContact(accountId: string, contact: AdapterContact & { memberCount?: number }): void {
    if (!contact.id) return;
    this.db.prepare(`
      INSERT INTO contacts (account_id, id, name, remark, kind, member_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, id) DO UPDATE SET
        name = excluded.name,
        remark = COALESCE(excluded.remark, contacts.remark),
        kind = excluded.kind,
        member_count = COALESCE(excluded.member_count, contacts.member_count),
        updated_at = excluded.updated_at
    `).run(accountId, contact.id, contact.name || contact.id, contact.remark ?? null, contact.kind, contact.memberCount ?? null, this.clock.now());
  }

  getContact(accountId: string, id: string) {
    const row = this.db.prepare('SELECT * FROM contacts WHERE account_id = ? AND id = ?').get(accountId, id) as Row | undefined;
    return row ? mapContact(row) : null;
  }

  listContacts(accountId: string) {
    return (this.db.prepare('SELECT * FROM contacts WHERE account_id = ? ORDER BY updated_at DESC').all(accountId) as Row[]).map(mapContact);
  }

  /** 自有用户目录（由 messages 触发器维护，按 wxid 唯一归并）。 */
  listUsers(options: ListUsersOptions): UserIdentity[] {
    const where = ['account_id = ?'];
    const params: (string | number)[] = [options.accountId];
    if (options.includeSelf === false) where.push('is_self = 0');
    if (options.search) {
      const escaped = options.search.replace(/[\\%_]/g, (m) => `\\${m}`);
      where.push("(wxid LIKE ? ESCAPE '\\' OR nickname LIKE ? ESCAPE '\\')");
      params.push(`%${escaped}%`, `%${escaped}%`);
    }
    const limit = Math.min(Math.max(1, options.limit ?? 100), 500);
    const rows = this.db.prepare(`
      SELECT * FROM users
      WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(last_message_at, last_seen_at) DESC, message_count DESC, wxid ASC
      LIMIT ?
    `).all(...params, limit) as Row[];
    return rows.map(mapUserIdentity);
  }

  findById(id: string): Message | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row | undefined;
    return row ? mapMessage(row) : null;
  }

  list(options: ListMessagesOptions): Message[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (options.accountId) {
      where.push('account_id = ?');
      params.push(options.accountId);
    }
    if (options.conversationId) {
      where.push('conversation_id = ?');
      params.push(options.conversationId);
    }
    if (options.direction) {
      where.push('direction = ?');
      params.push(options.direction);
    }
    if (options.search) {
      where.push('(content LIKE ? ESCAPE \'\\\' OR sender_name LIKE ? ESCAPE \'\\\')');
      const escaped = options.search.replace(/[\\%_]/g, (m) => `\\${m}`);
      params.push(`%${escaped}%`, `%${escaped}%`);
    }
    if (options.since !== undefined) {
      where.push('created_at > ?');
      params.push(options.since);
    }
    if (options.before !== undefined) {
      where.push('created_at < ?');
      params.push(options.before);
    }
    const limit = Math.min(Math.max(1, options.limit ?? 80), 300);
    const sql = `SELECT * FROM (
        SELECT * FROM messages ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY created_at DESC, id DESC LIMIT ?
      ) ORDER BY created_at ASC, id ASC`;
    const rows = this.db.prepare(sql).all(...params, limit) as Row[];
    return rows.map(mapMessage);
  }

  listConversations(accountId: string, limit = 100): ConversationSummary[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY created_at DESC, id DESC) AS rn
        FROM messages WHERE account_id = ?
      ) WHERE rn = 1 ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(accountId, limit) as Row[];
    return rows.map((row) => {
      const lastMessage = mapMessage(row);
      const contact = this.getContact(accountId, lastMessage.conversationId);
      return {
        conversationId: lastMessage.conversationId,
        name: contact?.remark || contact?.name || lastMessage.conversationName || lastMessage.conversationId,
        conversationType: contact?.kind ?? lastMessage.conversationType,
        lastMessage,
        lastAt: lastMessage.createdAt,
        memberCount: contact?.memberCount ?? null,
      };
    });
  }

  conversationType(accountId: string, conversationId: string): ConversationType {
    const contact = this.getContact(accountId, conversationId);
    if (contact) return contact.kind;
    const row = this.db.prepare('SELECT conversation_type FROM messages WHERE account_id = ? AND conversation_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(accountId, conversationId) as { conversation_type: ConversationType } | undefined;
    return row?.conversation_type ?? 'private';
  }

  latestInboundAt(accountId: string, conversationId: string): number | null {
    const row = this.db.prepare(
      "SELECT MAX(created_at) AS latest FROM messages WHERE account_id = ? AND conversation_id = ? AND direction = 'in' AND is_self = 0",
    ).get(accountId, conversationId) as { latest: number | null } | undefined;
    return row?.latest ?? null;
  }

  countSince(accountId: string, since: number): { inbound: number; outbound: number } {
    const row = this.db.prepare(`
      SELECT
        SUM(CASE WHEN direction = 'in' AND is_self = 0 THEN 1 ELSE 0 END) AS inbound,
        SUM(CASE WHEN direction = 'out' THEN 1 ELSE 0 END) AS outbound
      FROM messages WHERE account_id = ? AND created_at > ?
    `).get(accountId, since) as { inbound: number | null; outbound: number | null };
    return { inbound: row.inbound ?? 0, outbound: row.outbound ?? 0 };
  }

  conversationCount(accountId: string): number {
    const row = this.db.prepare('SELECT COUNT(DISTINCT conversation_id) AS c FROM messages WHERE account_id = ?').get(accountId) as { c: number };
    return row.c;
  }
}
