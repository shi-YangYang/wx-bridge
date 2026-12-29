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
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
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
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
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

test('迁移 v18→v20：OneBot message_id 统一映射回填；rule_hits/rule_once 按账号回填并随账号/规则级联', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const sql of MIGRATIONS.slice(0, 18)) db.exec(sql);
    db.exec('PRAGMA user_version = 18');
    const account = db.prepare('INSERT INTO accounts (id, name, adapter, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    account.run('acc_a', 'A 号', 'mock', 1000, 1000);
    account.run('acc_b', 'B 号', 'mock', 1000, 1000);
    const message = db.prepare(`
      INSERT INTO messages (id, account_id, conversation_id, sender_id, direction, kind, content, created_at)
      VALUES (?, ?, ?, ?, 'in', 'text', ?, ?)
    `);
    message.run('msg_a1', 'acc_a', 'wxid_shared', 'wxid_peer', 'A 第一条', 2000);
    message.run('msg_a2', 'acc_a', 'wxid_other', 'wxid_other', 'A 第二条', 2100);
    message.run('msg_b1', 'acc_b', 'wxid_shared', 'wxid_peer', 'B 第一条', 2200);
    const outbox = db.prepare(`
      INSERT INTO outbox (id, account_id, conversation_id, kind, content, source, priority, status, not_before, next_attempt_at,
                          created_at, updated_at)
      VALUES (?, ?, ?, 'text', ?, 'api', 5, 'pending', ?, ?, ?, ?)
    `);
    outbox.run('out_1', 'acc_a', 'wxid_shared', '旧出站 1', 1000, 1000, 1000, 1000);
    outbox.run('out_2', 'acc_b', 'wxid_shared', '旧出站 2', 1000, 1000, 1000, 1000);
    db.prepare(`
      INSERT INTO rules (id, name, enabled, priority, match_type, pattern, scope, scope_ids, reply_text,
                         cooldown_sec, max_per_day, once_per_conversation, created_at, updated_at)
      VALUES ('rule_1', '全局规则', 1, 100, 'any', '', 'all', '[]', '回', 300, 50, 1, 1000, 1000)
    `).run();
    const hit = db.prepare('INSERT INTO rule_hits (rule_id, conversation_id, hit_at) VALUES (?, ?, ?)');
    hit.run('rule_1', 'wxid_shared', 2200);
    hit.run('rule_1', 'wxid_orphan', 2200);
    const once = db.prepare('INSERT INTO rule_once (rule_id, conversation_id, created_at) VALUES (?, ?, ?)');
    once.run('rule_1', 'wxid_shared', 2200);
    once.run('rule_1', 'wxid_orphan', 2200);

    migrate(db);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);

    // v19：历史消息沿用 rowid；历史 outbox 排在历史消息之后，数值不再与 messages.rowid 碰撞。
    const mappings = db.prepare(
      'SELECT onebot_id, account_id, source_type, source_id FROM onebot_messages ORDER BY onebot_id',
    ).all() as Array<Record<string, unknown>>;
    assert.deepEqual(mappings.map((row) => ({ ...row })), [
      { onebot_id: 1, account_id: 'acc_a', source_type: 'message', source_id: 'msg_a1' },
      { onebot_id: 2, account_id: 'acc_a', source_type: 'message', source_id: 'msg_a2' },
      { onebot_id: 3, account_id: 'acc_b', source_type: 'message', source_id: 'msg_b1' },
      { onebot_id: 4, account_id: 'acc_a', source_type: 'outbox', source_id: 'out_1' },
      { onebot_id: 5, account_id: 'acc_b', source_type: 'outbox', source_id: 'out_2' },
    ]);
    db.prepare(`
      INSERT INTO onebot_messages (account_id, source_type, source_id, created_at)
      VALUES ('acc_a', 'message', 'msg_new', 3000)
    `).run();
    const nextId = (db.prepare("SELECT onebot_id FROM onebot_messages WHERE source_id = 'msg_new'").get() as { onebot_id: number }).onebot_id;
    assert.equal(nextId, 6, 'AUTOINCREMENT 在旧映射之后继续递增');

    // v20：rule_hits/rule_once 增加 account_id，旧数据按 messages 中的会话归属复制到相关账号，孤儿行丢弃。
    const hitRows = db.prepare('SELECT account_id, rule_id, conversation_id, hit_at FROM rule_hits ORDER BY account_id').all() as Array<Record<string, unknown>>;
    assert.deepEqual(hitRows.map((row) => ({ ...row })), [
      { account_id: 'acc_a', rule_id: 'rule_1', conversation_id: 'wxid_shared', hit_at: 2200 },
      { account_id: 'acc_b', rule_id: 'rule_1', conversation_id: 'wxid_shared', hit_at: 2200 },
    ]);
    const onceRows = db.prepare('SELECT account_id, rule_id, conversation_id, created_at FROM rule_once ORDER BY account_id').all() as Array<Record<string, unknown>>;
    assert.deepEqual(onceRows.map((row) => ({ ...row })), [
      { account_id: 'acc_a', rule_id: 'rule_1', conversation_id: 'wxid_shared', created_at: 2200 },
      { account_id: 'acc_b', rule_id: 'rule_1', conversation_id: 'wxid_shared', created_at: 2200 },
    ]);
    assert.deepEqual(
      (db.prepare('PRAGMA table_info(rule_hits)').all() as Array<{ name: string }>).map((column) => column.name),
      ['account_id', 'rule_id', 'conversation_id', 'hit_at'],
    );
    assert.deepEqual(
      (db.prepare('PRAGMA table_info(rule_once)').all() as Array<{ name: string }>).map((column) => column.name),
      ['account_id', 'rule_id', 'conversation_id', 'created_at'],
    );
    const hitFks = db.prepare('PRAGMA foreign_key_list(rule_hits)').all() as Array<{ table: string; from: string; on_delete: string }>;
    assert.ok(hitFks.some((fk) => fk.table === 'accounts' && fk.from === 'account_id' && fk.on_delete === 'CASCADE'));
    assert.ok(hitFks.some((fk) => fk.table === 'rules' && fk.from === 'rule_id' && fk.on_delete === 'CASCADE'));
    const onceFks = db.prepare('PRAGMA foreign_key_list(rule_once)').all() as Array<{ table: string; from: string; on_delete: string }>;
    assert.ok(onceFks.some((fk) => fk.table === 'accounts' && fk.from === 'account_id' && fk.on_delete === 'CASCADE'));
    assert.ok(onceFks.some((fk) => fk.table === 'rules' && fk.from === 'rule_id' && fk.on_delete === 'CASCADE'));

    // 删除账号只清本账号状态，另一账号的命中/一次性标记保留；onebot_messages 也随之级联。
    db.prepare("DELETE FROM accounts WHERE id = 'acc_a'").run();
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM rule_hits WHERE account_id = 'acc_a'").get() as { c: number }).c), 0);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM rule_once WHERE account_id = 'acc_a'").get() as { c: number }).c), 0);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM rule_hits WHERE account_id = 'acc_b'").get() as { c: number }).c), 1);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM rule_once WHERE account_id = 'acc_b'").get() as { c: number }).c), 1);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM onebot_messages WHERE account_id = 'acc_a'").get() as { c: number }).c), 0);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM onebot_messages WHERE account_id = 'acc_b'").get() as { c: number }).c), 2);
    // 删除全局规则则级联清掉所有账号的命中记录。
    db.prepare("DELETE FROM rules WHERE id = 'rule_1'").run();
    assert.equal(Number((db.prepare('SELECT COUNT(*) AS c FROM rule_hits').get() as { c: number }).c), 0);
    assert.equal(Number((db.prepare('SELECT COUNT(*) AS c FROM rule_once').get() as { c: number }).c), 0);
  } finally {
    db.close();
  }
});

test('迁移 v20→v21：sidecar 适配器迁移为 native-api，保留关联数据与外键级联', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const sql of MIGRATIONS.slice(0, 20)) db.exec(sql);
    db.exec('PRAGMA user_version = 20');
    const account = db.prepare('INSERT INTO accounts (id, name, adapter, adapter_config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    account.run('acc_old', '旧适配器账号', 'sidecar', '{"baseUrl":"http://127.0.0.1:18991","apiKey":"old-key"}', 1000, 1000);
    account.run('acc_mock', '模拟账号', 'mock', '{}', 1000, 1000);
    db.prepare("INSERT INTO contacts (account_id, id, name, kind, updated_at) VALUES ('acc_old', 'wxid_a', '甲', 'private', 1000)").run();
    db.prepare("INSERT INTO messages (id, account_id, conversation_id, sender_id, direction, kind, content, created_at) VALUES ('msg_old', 'acc_old', 'wxid_a', 'wxid_a', 'in', 'text', '保留', 1000)").run();
    db.prepare("INSERT INTO outbox (id, account_id, conversation_id, content, source, not_before, next_attempt_at, created_at, updated_at) VALUES ('out_old', 'acc_old', 'wxid_a', '保留', 'api', 1000, 1000, 1000, 1000)").run();

    migrate(db);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.equal((db.prepare("SELECT adapter FROM accounts WHERE id = 'acc_old'").get() as { adapter: string }).adapter, 'native-api');
    assert.equal((db.prepare("SELECT adapter FROM accounts WHERE id = 'acc_mock'").get() as { adapter: string }).adapter, 'mock');
    assert.deepEqual(
      JSON.parse((db.prepare("SELECT adapter_config FROM accounts WHERE id = 'acc_old'").get() as { adapter_config: string }).adapter_config),
      { baseUrl: 'http://127.0.0.1:18991', apiKey: 'old-key' },
    );
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM contacts WHERE account_id = 'acc_old'").get() as { c: number }).c), 1);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM messages WHERE account_id = 'acc_old'").get() as { c: number }).c), 1);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM outbox WHERE account_id = 'acc_old'").get() as { c: number }).c), 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

    db.prepare('INSERT INTO accounts (id, name, adapter, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('acc_new', '新账号', 'native-api', 2000, 2000);
    assert.throws(() => {
      db.prepare('INSERT INTO accounts (id, name, adapter, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('acc_bad', '旧值', 'sidecar', 2000, 2000);
    }, /CHECK constraint failed/);
    db.prepare("DELETE FROM accounts WHERE id = 'acc_old'").run();
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM contacts WHERE account_id = 'acc_old'").get() as { c: number }).c), 0);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM messages WHERE account_id = 'acc_old'").get() as { c: number }).c), 0);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM outbox WHERE account_id = 'acc_old'").get() as { c: number }).c), 0);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM accounts WHERE id = 'acc_mock'").get() as { c: number }).c), 1);
  } finally {
    db.close();
  }
});

test('迁移 v21→v22：agent_messages 增加发送者与来源消息列，旧记录保留且可去重索引', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const sql of MIGRATIONS.slice(0, MIGRATIONS.length - 1)) db.exec(sql);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
    db.prepare('INSERT INTO accounts (id, name, adapter, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('acc_ctx', '上下文迁移', 'mock', 1000, 1000);
    db.prepare(`
      INSERT INTO agent_sessions (id, account_id, conversation_id, conversation_type, created_at, updated_at)
      VALUES ('asess_ctx', 'acc_ctx', 'wxid_peer', 'private', 1000, 1000)
    `).run();
    db.prepare(`
      INSERT INTO agent_messages (id, session_id, role, content, created_at)
      VALUES ('am_old', 'asess_ctx', 'user', '旧历史消息', 1000)
    `).run();

    migrate(db);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    const columns = (db.prepare('PRAGMA table_info(agent_messages)').all() as Array<{ name: string }>).map((column) => column.name);
    for (const column of ['sender_id', 'sender_name', 'sender_kind', 'source_message_id']) {
      assert.ok(columns.includes(column), `missing agent_messages.${column}`);
    }
    const indexes = (db.prepare('PRAGMA index_list(agent_messages)').all() as Array<{ name: string }>).map((index) => index.name);
    assert.ok(indexes.includes('idx_agent_messages_source'));
    const old = db.prepare("SELECT id, content, sender_id, sender_kind, source_message_id FROM agent_messages WHERE id = 'am_old'").get() as Record<string, unknown>;
    assert.equal(old.content, '旧历史消息');
    assert.equal(old.sender_id, null);
    assert.equal(old.sender_kind, null);
    assert.equal(old.source_message_id, null);

    db.prepare(`
      INSERT INTO agent_messages (id, session_id, role, content, sender_id, sender_name, sender_kind, source_message_id, created_at)
      VALUES ('am_new', 'asess_ctx', 'user', '手机端消息', 'wxid_self', '本人', 'self', 'msg_phone', 1001)
    `).run();
    const inserted = db.prepare("SELECT sender_kind, source_message_id FROM agent_messages WHERE id = 'am_new'").get() as { sender_kind: string; source_message_id: string };
    assert.equal(inserted.sender_kind, 'self');
    assert.equal(inserted.source_message_id, 'msg_phone');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
