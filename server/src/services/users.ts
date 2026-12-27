import type { Clock } from '../domain/clock.js';
import { badRequest, notFound, unprocessable } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { Db } from '../db/index.js';
import type { UserIdentity, UserMemory, UserMemorySource } from '../domain/types.js';
import { mapUserIdentity, mapUserMemory, type Row } from './mappers.js';
import type { EventBus } from './events.js';

export interface UserProfile extends UserIdentity {
  note: string | null;
  tags: string[];
  profile: Record<string, unknown>;
  memories: UserMemory[];
  updatedAt: number | null;
}

export interface UpdateUserProfileInput {
  note?: string | null;
  tags?: string[];
  profile?: Record<string, unknown>;
}

export interface AddMemoryInput {
  key?: string;
  content: string;
  source?: UserMemorySource;
}

export interface ListMemoriesOptions {
  limit?: number;
  query?: string;
}

const MEMORY_SOURCES: readonly UserMemorySource[] = ['command', 'api', 'cli', 'system'];

function parseTags(value: unknown): string[] {
  if (typeof value !== 'string' || value === '') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseProfile(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || value === '') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 用户级画像与记忆：全部按 (account_id, wxid) 归属，昵称仅为显示缓存。 */
export class UserService {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly events: EventBus,
  ) {}

  ensureUser(accountId: string, wxid: string, nickname: string | null = null): void {
    const cleanWxid = wxid.trim();
    if (!cleanWxid) throw badRequest('invalid_wxid', 'wxid 不能为空');
    const account = this.db.prepare('SELECT 1 AS ok FROM accounts WHERE id = ?').get(accountId);
    if (!account) throw notFound('account_not_found', '账号不存在');
    const existing = this.db.prepare('SELECT * FROM users WHERE account_id = ? AND wxid = ?').get(accountId, cleanWxid) as Row | undefined;
    if (existing) {
      if (nickname && !existing.nickname) {
        this.db.prepare('UPDATE users SET nickname = ? WHERE account_id = ? AND wxid = ?').run(nickname, accountId, cleanWxid);
      }
      return;
    }
    const now = this.clock.now();
    this.db.prepare(`
      INSERT INTO users (account_id, wxid, nickname, is_self, first_seen_at, last_seen_at, last_message_at, message_count, updated_at)
      VALUES (?, ?, ?, 0, ?, ?, NULL, 0, ?)
    `).run(accountId, cleanWxid, nickname, now, now, now);
  }

  getProfile(accountId: string, wxid: string): UserProfile {
    const row = this.db.prepare('SELECT * FROM users WHERE account_id = ? AND wxid = ?').get(accountId, wxid) as Row | undefined;
    if (!row) throw notFound('user_not_found', `用户不存在：${wxid}`);
    const identity = mapUserIdentity(row);
    return {
      ...identity,
      note: (row.note as string | null) ?? null,
      tags: parseTags(row.tags_json),
      profile: parseProfile(row.profile_json),
      memories: this.listMemories(accountId, wxid, { limit: 50 }),
      updatedAt: row.updated_at == null ? null : Number(row.updated_at),
    };
  }

  updateProfile(accountId: string, wxid: string, input: UpdateUserProfileInput): UserProfile {
    if (input.note === undefined && input.tags === undefined && input.profile === undefined) {
      throw badRequest('empty_profile_update', '至少提供 note、tags 或 profile 中的一个字段');
    }
    this.ensureUser(accountId, wxid);
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (input.note !== undefined) {
      const note = input.note === null ? null : String(input.note).trim() || null;
      if (note !== null && [...note].length > 2000) throw unprocessable('note_too_long', '用户备注不能超过 2000 个字符');
      sets.push('note = ?');
      params.push(note);
    }
    if (input.tags !== undefined) {
      if (!Array.isArray(input.tags)) throw badRequest('invalid_tags', 'tags 必须是字符串数组');
      const tags: string[] = [];
      for (const raw of input.tags) {
        if (typeof raw !== 'string') throw badRequest('invalid_tags', 'tags 必须是字符串数组');
        const tag = raw.trim();
        if (!tag) continue;
        if ([...tag].length > 32) throw badRequest('tag_too_long', '单个标签不能超过 32 个字符');
        if (!tags.includes(tag)) tags.push(tag);
      }
      if (tags.length > 50) throw badRequest('too_many_tags', '标签最多 50 个');
      sets.push('tags_json = ?');
      params.push(JSON.stringify(tags));
    }
    if (input.profile !== undefined) {
      if (!input.profile || typeof input.profile !== 'object' || Array.isArray(input.profile)) {
        throw badRequest('invalid_profile', 'profile 必须是 JSON 对象');
      }
      let serialized: string;
      try {
        serialized = JSON.stringify(input.profile);
      } catch {
        throw badRequest('invalid_profile', 'profile 无法序列化为 JSON');
      }
      if (Buffer.byteLength(serialized, 'utf8') > 8192) throw badRequest('profile_too_large', 'profile 不能超过 8KB');
      sets.push('profile_json = ?');
      params.push(serialized);
    }
    const now = this.clock.now();
    sets.push('updated_at = ?');
    params.push(now);
    this.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE account_id = ? AND wxid = ?`).run(...params, accountId, wxid);
    const profile = this.getProfile(accountId, wxid);
    this.events.emit('user', { action: 'profile_updated', accountId, wxid, profile });
    return profile;
  }

  listMemories(accountId: string, wxid: string, options: ListMemoriesOptions = {}): UserMemory[] {
    const where = ['account_id = ?', 'wxid = ?'];
    const params: (string | number)[] = [accountId, wxid];
    if (options.query) {
      const escaped = options.query.replace(/[\\%_]/g, (m) => `\\${m}`);
      where.push("(key LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')");
      params.push(`%${escaped}%`, `%${escaped}%`);
    }
    const limit = Math.min(Math.max(1, options.limit ?? 100), 500);
    const rows = this.db.prepare(`
      SELECT * FROM user_memories
      WHERE ${where.join(' AND ')}
      ORDER BY updated_at DESC, created_at DESC, id DESC
      LIMIT ?
    `).all(...params, limit) as Row[];
    return rows.map(mapUserMemory);
  }

  addMemory(accountId: string, wxid: string, input: AddMemoryInput): UserMemory {
    const content = String(input.content ?? '').trim();
    if (!content) throw unprocessable('empty_memory', '记忆内容不能为空');
    if ([...content].length > 2000) throw unprocessable('memory_too_long', '单条记忆不能超过 2000 个字符');
    let key = input.key ? String(input.key).trim().toLowerCase() : null;
    if (key === '') key = null;
    if (key !== null && (key.length > 64 || !/^[a-z0-9_.-]+$/.test(key))) {
      throw badRequest('invalid_memory_key', '记忆 key 只能包含字母、数字、下划线、点和短横线，最长 64 个字符');
    }
    const source = input.source ?? 'api';
    if (!MEMORY_SOURCES.includes(source)) throw badRequest('invalid_memory_source', '不支持的记忆来源');
    this.ensureUser(accountId, wxid);
    const now = this.clock.now();
    if (key !== null) {
      const existing = this.db.prepare('SELECT * FROM user_memories WHERE account_id = ? AND wxid = ? AND key = ?')
        .get(accountId, wxid, key) as Row | undefined;
      if (existing) {
        this.db.prepare('UPDATE user_memories SET content = ?, source = ?, updated_at = ? WHERE id = ?')
          .run(content, source, now, existing.id as string);
        const memory = mapUserMemory(this.db.prepare('SELECT * FROM user_memories WHERE id = ?').get(existing.id as string) as Row);
        this.events.emit('user', { action: 'memory_saved', accountId, wxid, memory });
        return memory;
      }
    }
    const id = newId('mem');
    this.db.prepare(`
      INSERT INTO user_memories (id, account_id, wxid, key, content, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, accountId, wxid, key, content, source, now, now);
    const memory = mapUserMemory(this.db.prepare('SELECT * FROM user_memories WHERE id = ?').get(id) as Row);
    this.events.emit('user', { action: 'memory_saved', accountId, wxid, memory });
    return memory;
  }

  deleteMemory(accountId: string, wxid: string, idOrKey: string): boolean {
    const needle = String(idOrKey ?? '').trim();
    if (!needle) return false;
    let result = this.db.prepare('DELETE FROM user_memories WHERE account_id = ? AND wxid = ? AND id = ?')
      .run(accountId, wxid, needle);
    if (Number(result.changes) === 0) {
      result = this.db.prepare('DELETE FROM user_memories WHERE account_id = ? AND wxid = ? AND key = ?')
        .run(accountId, wxid, needle.toLowerCase());
    }
    if (Number(result.changes) === 0) return false;
    this.events.emit('user', { action: 'memory_removed', accountId, wxid, idOrKey: needle });
    return true;
  }
}
