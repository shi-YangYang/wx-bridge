import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/db/index.js';
import { MIGRATIONS } from '../src/db/migrations.js';

test('迁移 v7-v17：从 v6 重建 outbox 保留历史记录并允许 sticker/voice/video；messages 增加媒体/role/meta 字段；新增会话回复策略表与自消息方向归一化', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (let index = 0; index < 6; index += 1) db.exec(MIGRATIONS[index]);
  db.exec('PRAGMA user_version = 6');
  db.prepare('INSERT INTO accounts (id, name, adapter, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('acc_migrate', '迁移测试', 'mock', 1000, 1000);
  db.prepare(`
    INSERT INTO outbox (id, account_id, conversation_id, kind, content, source, priority, status, not_before, next_attempt_at,
                        idempotency_key, meta_json, created_at, updated_at, sent_at, sent_as_reply)
    VALUES (?, ?, ?, 'text', ?, 'api', 5, 'sent', ?, ?, ?, ?, ?, ?, ?, 1)
  `).run('out_old', 'acc_migrate', 'wxid_old', '历史文本', 1000, 1000, 'old-key', '{"old":true}', 1000, 1005, 1005);

  migrate(db);
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 18);
  const accountColumns = (db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>).map((column) => column.name);
  assert.equal(accountColumns.includes('adapter_online'), true);
  const messageColumns = (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((column) => column.name);
  assert.equal(messageColumns.includes('media_path'), true);
  assert.equal(messageColumns.includes('role'), true);
  assert.equal(messageColumns.includes('meta_json'), true);
  const replyOverrideColumns = (db.prepare('PRAGMA table_info(agent_reply_overrides)').all() as Array<{ name: string }>).map((column) => column.name);
  assert.deepEqual(replyOverrideColumns, ['account_id', 'conversation_id', 'mode', 'updated_at']);
  const agentColumns = (db.prepare('PRAGMA table_info(agent_runs)').all() as Array<{ name: string }>).map((column) => column.name);
  assert.equal(agentColumns.includes('attachment_message_ids'), true);
  const old = db.prepare('SELECT * FROM outbox WHERE id = ?').get('out_old') as Record<string, unknown>;
  assert.equal(old.kind, 'text');
  assert.equal(old.media_path, null);
  assert.equal(old.content, '历史文本');
  assert.equal(old.status, 'sent');
  assert.equal(old.sent_as_reply, 1);
  assert.deepEqual(JSON.parse(String(old.meta_json)), { old: true });

  db.prepare(`
    INSERT INTO outbox (id, account_id, conversation_id, kind, content, media_path, source, priority, status, not_before, next_attempt_at,
                        idempotency_key, meta_json, created_at, updated_at)
    VALUES ('out_img', 'acc_migrate', 'wxid_old', 'image', '图片', '/tmp/pic.png', 'api', 5, 'pending', 2000, 2000,
            'img-key', '{"media":{"sha256":"abc"}}', 2000, 2000)
  `).run();
  const img = db.prepare('SELECT kind, media_path FROM outbox WHERE id = ?').get('out_img') as Record<string, unknown>;
  assert.equal(img.kind, 'image');
  assert.equal(img.media_path, '/tmp/pic.png');
  db.prepare(`
    INSERT INTO outbox (id, account_id, conversation_id, kind, content, media_path, source, priority, status, not_before, next_attempt_at, created_at, updated_at)
    VALUES ('out_voice', 'acc_migrate', 'wxid_old', 'voice', '语音', '/tmp/voice.silk', 'api', 5, 'pending', 2000, 2000, 2000, 2000)
  `).run();
  const voice = db.prepare('SELECT kind FROM outbox WHERE id = ?').get('out_voice') as { kind: string };
  assert.equal(voice.kind, 'voice');
  db.prepare(`
    INSERT INTO outbox (id, account_id, conversation_id, kind, content, source, priority, status, not_before, next_attempt_at, created_at, updated_at)
    VALUES ('out_sticker', 'acc_migrate', 'wxid_old', 'sticker', '[表情]', 'api', 5, 'pending', 2000, 2000, 2000, 2000)
  `).run();
  assert.equal((db.prepare('SELECT kind FROM outbox WHERE id = ?').get('out_sticker') as { kind: string }).kind, 'sticker');
  assert.throws(() => {
    db.prepare(`
      INSERT INTO outbox (id, account_id, conversation_id, kind, content, source, priority, status, not_before, next_attempt_at, created_at, updated_at)
      VALUES ('out_bad', 'acc_migrate', 'wxid_old', 'unknown_kind', 'x', 'api', 5, 'pending', 2000, 2000, 2000, 2000)
    `).run();
  }, /CHECK constraint failed/);
  assert.throws(() => {
    db.prepare(`
      INSERT INTO outbox (id, account_id, conversation_id, kind, content, source, priority, status, not_before, next_attempt_at,
                          idempotency_key, created_at, updated_at)
      VALUES ('out_dup', 'acc_migrate', 'wxid_old', 'text', '重复键', 'api', 5, 'pending', 2000, 2000, 'old-key', 2000, 2000)
    `).run();
  }, /UNIQUE constraint failed/);
  // v15：新会话首条消息默认写入关闭策略；该会话后续消息与迁移前已有会话不被强制覆盖。
  assert.ok(MIGRATIONS[14]?.includes('trg_messages_new_conversation_reply_off'));
  db.prepare('INSERT INTO accounts (id, name, adapter, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('acc_new', '新会话账号', 'mock', 3000, 3000);
  db.prepare(`
    INSERT INTO messages (id, account_id, conversation_id, sender_id, direction, kind, content, created_at)
    VALUES ('m_new_1', 'acc_new', 'room_new', 'u1', 'in', 'text', '第一条', 3001)
  `).run();
  const mode = (accountId: string, conversationId: string) => (db.prepare(
    'SELECT mode FROM agent_reply_overrides WHERE account_id = ? AND conversation_id = ?',
  ).get(accountId, conversationId) as { mode?: string } | undefined)?.mode;
  assert.equal(mode('acc_new', 'room_new'), 'off');
  db.prepare("UPDATE agent_reply_overrides SET mode = 'on' WHERE account_id = 'acc_new' AND conversation_id = 'room_new'").run();
  db.prepare(`
    INSERT INTO messages (id, account_id, conversation_id, sender_id, direction, kind, content, created_at)
    VALUES ('m_new_2', 'acc_new', 'room_new', 'u1', 'in', 'text', '第二条', 3002)
  `).run();
  assert.equal(mode('acc_new', 'room_new'), 'on');
  // 显式跟随后再收到新消息不会重新写入 off；只有首次出现的新会话才默认关闭。
  db.prepare("DELETE FROM agent_reply_overrides WHERE account_id = 'acc_new' AND conversation_id = 'room_new'").run();
  db.prepare(`
    INSERT INTO messages (id, account_id, conversation_id, sender_id, direction, kind, content, created_at)
    VALUES ('m_new_3', 'acc_new', 'room_new', 'u1', 'in', 'text', '第三条', 3003)
  `).run();
  assert.equal(mode('acc_new', 'room_new'), undefined);
  db.prepare(`
    INSERT INTO messages (id, account_id, conversation_id, sender_id, direction, kind, content, created_at)
    VALUES ('m_new_group', 'acc_new', 'room_group_new@chatroom', 'u2', 'in', 'text', '新群', 3004)
  `).run();
  assert.equal(mode('acc_new', 'room_group_new@chatroom'), 'off');
  const socialColumns = (db.prepare('PRAGMA table_info(social_actions)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(socialColumns.includes('idempotency_key'));
  assert.ok(socialColumns.includes('status'));
  assert.deepEqual((db.prepare('PRAGMA table_info(friend_request_rejections)').all() as Array<{ name: string }>).map((c) => c.name), ['account_id', 'request_id', 'peer_id', 'expected_version', 'rejected_at', 'remote_applied']);
  db.close();
});


test('迁移 v17：历史手机端发出的自消息从 direction=in 修正为 out，外部消息不变', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const sql of MIGRATIONS.slice(0, 16)) db.exec(sql);
    db.exec('PRAGMA user_version = 16');
    db.prepare('INSERT INTO accounts (id, name, adapter, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('acc_dir', '方向测试', 'mock', 1000, 1000);
    const insert = db.prepare(`
      INSERT INTO messages (id, account_id, conversation_id, conversation_type, sender_id, direction, kind, content, external_id, is_self, created_at)
      VALUES (?, 'acc_dir', 'room@chatroom', 'group', ?, ?, 'text', ?, ?, ?, ?)
    `);
    insert.run('m_phone', 'wxid_own', 'in', '手机端发出的历史消息', 'ext_phone', 1, 1001);
    insert.run('m_peer', 'wxid_peer', 'in', '好友消息', 'ext_peer', 0, 1002);
    insert.run('m_out', 'wxid_own', 'out', '本系统发出', null, 1, 1003);
    db.prepare('INSERT INTO messages (id, account_id, conversation_id, conversation_type, sender_id, direction, kind, content, external_id, is_self, role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('m_agent', 'acc_dir', 'room@chatroom', 'group', 'wxid_own', 'out', 'text', 'Agent 发出', null, 1, 'agent', 1004);
    migrate(db);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 18);
    const rows = db.prepare('SELECT id, direction, is_self, role FROM messages ORDER BY id').all() as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { id: 'm_agent', direction: 'out', is_self: 1, role: 'agent' },
      { id: 'm_out', direction: 'out', is_self: 1, role: 'user' },
      { id: 'm_peer', direction: 'in', is_self: 0, role: 'user' },
      { id: 'm_phone', direction: 'out', is_self: 1, role: 'user' },
    ]);
  } finally {
    db.close();
  }
});
