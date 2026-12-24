import { createHash, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../domain/clock.js';
import { notFound } from '../domain/errors.js';
import { newId, randomToken } from '../domain/ids.js';
import type { ApiToken } from '../domain/types.js';
import type { Db } from '../db/index.js';
import { mapToken, type Row } from './mappers.js';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 常量时间比较：先各自哈希成定长摘要，再 timingSafeEqual。 */
export function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(sha256Hex(a), 'hex'), Buffer.from(sha256Hex(b), 'hex'));
}

/** Bot API 令牌：明文只在创建时返回一次，库内保存 SHA-256 哈希与前缀。 */
export class TokenService {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
  ) {}

  create(name: string): { token: ApiToken; secret: string } {
    const secret = `wxbr_${randomToken(32)}`;
    const id = newId('tok');
    const now = this.clock.now();
    const prefix = secret.slice(0, 12);
    this.db.prepare('INSERT INTO api_tokens (id, name, prefix, token_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, name.trim(), prefix, sha256Hex(secret), now);
    return {
      token: { id, name: name.trim(), prefix, createdAt: now, lastUsedAt: null },
      secret,
    };
  }

  list(): ApiToken[] {
    const rows = this.db.prepare('SELECT id, name, prefix, created_at, last_used_at FROM api_tokens ORDER BY created_at DESC').all() as Row[];
    return rows.map(mapToken);
  }

  remove(id: string): void {
    const result = this.db.prepare('DELETE FROM api_tokens WHERE id = ?').run(id);
    if (Number(result.changes) === 0) throw notFound('token_not_found', '令牌不存在');
  }

  verify(secret: string): ApiToken | null {
    if (!secret.startsWith('wxbr_')) return null;
    const row = this.db.prepare('SELECT id, name, prefix, created_at, last_used_at FROM api_tokens WHERE token_hash = ?')
      .get(sha256Hex(secret)) as Row | undefined;
    if (!row) return null;
    const now = this.clock.now();
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now, row.id as string);
    return mapToken({ ...row, last_used_at: now });
  }
}
