import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/db/index.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { createMockAccount, createTestApp } from './helpers.js';

test('迁移 v3：回填旧消息并创建自有 users 目录触发器', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(MIGRATIONS[0]);
  db.exec(MIGRATIONS[1]);
  db.exec('PRAGMA user_version = 2');
  db.exec(`
    INSERT INTO accounts (id, name, adapter, adapter_config, enabled, status, profile, created_at, updated_at)
    VALUES ('acc_1', '测试账号', 'mock', '{}', 1, 'offline', 'balanced', 1, 1)
  `);
  const insert = db.prepare(`
    INSERT INTO messages (id, account_id, conversation_id, conversation_type, sender_id, sender_name,
                          direction, kind, content, is_self, created_at)
    VALUES (?, 'acc_1', 'room@chatroom', 'group', ?, ?, 'in', 'text', ?, 0, ?)
  `);
  insert.run('m1', 'wxid_a', '阿明旧名', '第一条', 1000);
  insert.run('m2', 'wxid_a', '阿明新名', '第二条', 2000);
  insert.run('m3', 'wxid_b', '阿明新名', '同名不同人', 1500);
  migrate(db);
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 3);

  const rows = db.prepare('SELECT wxid, nickname, is_self, message_count, first_seen_at, last_seen_at FROM users ORDER BY wxid').all() as Array<Record<string, unknown>>;
  assert.equal(rows.length, 2);
  assert.deepEqual(
    { wxid: rows[0].wxid, nickname: rows[0].nickname, message_count: rows[0].message_count, first_seen_at: rows[0].first_seen_at, last_seen_at: rows[0].last_seen_at },
    { wxid: 'wxid_a', nickname: '阿明新名', message_count: 2, first_seen_at: 1000, last_seen_at: 2000 },
  );
  assert.equal(rows[1].wxid, 'wxid_b');
  assert.equal(rows[1].nickname, '阿明新名');
  assert.equal(rows[1].message_count, 1);

  // 新消息由触发器自动归并到既有 wxid，而不是按昵称新建用户
  insert.run('m4', 'wxid_a', '阿明又改名', '第三条', 3000);
  const after = db.prepare('SELECT wxid, nickname, message_count FROM users WHERE wxid = ?').get('wxid_a') as Record<string, unknown>;
  assert.equal(after.nickname, '阿明又改名');
  assert.equal(after.message_count, 3);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c, 2);
  db.close();
});

test('users API：按 wxid 识别用户，昵称只作辅助，支持 includeSelf/search/limit', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const base = {
      conversationId: 'room@chatroom',
      conversationType: 'group' as const,
      conversationName: '测试群',
      kind: 'text' as const,
      content: 'hello',
    };
    ctx.bridge.messages.ingest(account.id, { ...base, senderId: 'wxid_a', senderName: '阿明旧名', externalId: 'u1', timestamp: 1000 });
    ctx.clock.advance(1000);
    ctx.bridge.messages.ingest(account.id, { ...base, senderId: 'wxid_a', senderName: '阿明新名', externalId: 'u2' });
    ctx.clock.advance(1000);
    ctx.bridge.messages.ingest(account.id, { ...base, senderId: 'wxid_b', senderName: '阿明新名', externalId: 'u3' });
    ctx.bridge.messages.ingest(account.id, { ...base, senderId: 'wxid_self', senderName: '我自己', externalId: 'u4', isSelf: true });

    const listed = await ctx.api('GET', '/api/users');
    assert.equal(listed.statusCode, 200);
    const users = listed.json().users as Array<Record<string, unknown>>;
    assert.equal(users.length, 3);
    const a = users.find((user) => user.wxid === 'wxid_a');
    const b = users.find((user) => user.wxid === 'wxid_b');
    const self = users.find((user) => user.wxid === 'wxid_self');
    assert.ok(a && b && self);
    assert.equal(a.nickname, '阿明新名');
    assert.equal(a.messageCount, 2);
    assert.equal(b.nickname, '阿明新名');
    assert.equal(b.messageCount, 1);
    assert.equal(self.isSelf, true);
    assert.equal(a.isSelf, false);
    assert.notEqual(a.wxid, b.wxid);

    const others = await ctx.api('GET', '/api/users?includeSelf=0');
    assert.equal(others.json().users.length, 2);
    assert.equal(others.json().users.some((user: any) => user.isSelf), false);
    const byWxid = await ctx.api('GET', '/api/users?search=wxid_b');
    assert.deepEqual(byWxid.json().users.map((user: any) => user.wxid), ['wxid_b']);
    const one = await ctx.api('GET', '/api/users?limit=1');
    assert.equal(one.json().users.length, 1);
  } finally {
    await ctx.close();
  }
});
