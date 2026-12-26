import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/db/index.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { createMockAccount, createTestApp, enableAutoReplyConversations } from './helpers.js';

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
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);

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

test('用户画像与记忆 API：按 wxid 归属，标签去重，记忆 key upsert 与删除', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    ctx.bridge.messages.ingest(account.id, {
      externalId: 'p1',
      conversationId: 'wxid_friend',
      conversationType: 'private',
      senderId: 'wxid_friend',
      senderName: '阿明',
      kind: 'text',
      content: '你好',
    });

    const initial = await ctx.api('GET', '/api/users/wxid_friend/profile');
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().profile.wxid, 'wxid_friend');
    assert.equal(initial.json().profile.nickname, '阿明');
    assert.equal(initial.json().profile.note, null);
    assert.deepEqual(initial.json().profile.tags, []);
    assert.deepEqual(initial.json().profile.memories, []);

    const updated = await ctx.api('PATCH', '/api/users/wxid_friend/profile', {
      note: '喜欢简洁',
      tags: ['朋友', 'VIP', '朋友'],
      profile: { city: '杭州', level: 2 },
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().profile.note, '喜欢简洁');
    assert.deepEqual(updated.json().profile.tags, ['朋友', 'VIP']);
    assert.deepEqual(updated.json().profile.profile, { city: '杭州', level: 2 });

    const m1 = await ctx.api('POST', '/api/users/wxid_friend/memories', { key: 'drink', content: '美式', source: 'cli' });
    assert.equal(m1.statusCode, 201);
    const firstId = m1.json().memory.id;
    assert.equal(m1.json().memory.source, 'cli');
    const m2 = await ctx.api('POST', '/api/users/wxid_friend/memories', { key: 'DRINK', content: '拿铁' });
    assert.equal(m2.statusCode, 201);
    assert.equal(m2.json().memory.id, firstId);
    const m3 = await ctx.api('POST', '/api/users/wxid_friend/memories', { content: '喜欢猫' });
    assert.equal(m3.statusCode, 201);
    assert.equal(m3.json().memory.key, null);
    const listed = await ctx.api('GET', '/api/users/wxid_friend/memories?limit=10');
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().memories.length, 2);
    assert.equal(listed.json().memories.find((m: any) => m.key === 'drink').content, '拿铁');
    const searched = await ctx.api('GET', '/api/users/wxid_friend/memories?query=猫');
    assert.equal(searched.json().memories.length, 1);
    const profile = await ctx.api('GET', '/api/users/wxid_friend/profile');
    assert.equal(profile.json().profile.memories.length, 2);

    const del = await ctx.api('DELETE', '/api/users/wxid_friend/memories/drink');
    assert.equal(del.statusCode, 200);
    assert.equal(del.json().deleted, true);
    const missing = await ctx.api('DELETE', '/api/users/wxid_friend/memories/nope');
    assert.equal(missing.statusCode, 404);
    const botView = await ctx.api('GET', '/api/v1/users/wxid_friend/profile');
    assert.equal(botView.statusCode, 200);
    assert.equal(botView.json().profile.wxid, 'wxid_friend');
    assert.equal((await ctx.api('GET', '/api/users/wxid_unknown/profile')).statusCode, 404);
    assert.equal((await ctx.api('PATCH', '/api/users/wxid_friend/profile', { tags: [] })).statusCode, 200);
  } finally {
    await ctx.close();
  }
});

test('命令系统：优先于规则，按 wxid 隔离，群聊需 @ 且隐私命令仅私聊', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'wxid_friend', 'room@chatroom');
    const rule = await ctx.api('POST', '/api/rules', {
      name: '兜底规则',
      priority: 100,
      matchType: 'any',
      replyText: 'RULE_FALLBACK',
      scope: 'all',
      cooldownSec: 0,
      maxPerDay: 0,
      oncePerConversation: false,
    });
    assert.equal(rule.statusCode, 201);
    let seq = 0;
    const send = (content: string, opts: Record<string, unknown> = {}) =>
      ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
        conversationId: 'wxid_friend',
        conversationType: 'private',
        senderId: 'wxid_friend',
        senderName: '阿明',
        kind: 'text',
        content,
        externalId: `cmd-${++seq}`,
        ...opts,
      });
    const latestOutbox = () =>
      ctx.bridge.db.prepare('SELECT content, meta_json FROM outbox WHERE account_id = ? ORDER BY rowid DESC LIMIT 1').get(account.id) as
        | { content: string; meta_json: string }
        | undefined;
    const memories = (wxid: string) =>
      ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM user_memories WHERE account_id = ? AND wxid = ?').get(account.id, wxid) as { c: number };

    assert.equal((await send('/remember city=杭州')).statusCode, 200);
    assert.match(latestOutbox()?.content ?? '', /已记住（city）：杭州/);
    assert.equal(memories('wxid_friend').c, 1);
    await send('/remember 喜欢喝美式');
    assert.match(latestOutbox()?.content ?? '', /已记住：喜欢喝美式/);
    assert.equal(memories('wxid_friend').c, 2);

    await send('/memories');
    assert.match(latestOutbox()?.content ?? '', /杭州/);
    assert.match(latestOutbox()?.content ?? '', /喜欢喝美式/);
    assert.match(latestOutbox()?.content ?? '', /^你的记忆/);
    await send('/bio 测试备注');
    assert.match(latestOutbox()?.content ?? '', /已更新你的个人备注/);
    await send('/profile');
    const profileReply = latestOutbox()?.content ?? '';
    assert.match(profileReply, /wxid：wxid_friend/);
    assert.match(profileReply, /昵称：阿明/);
    assert.match(profileReply, /备注：测试备注/);
    assert.match(profileReply, /记忆：2 条/);
    await send('/forget city');
    assert.match(latestOutbox()?.content ?? '', /已忘记：city/);
    assert.equal(memories('wxid_friend').c, 1);
    await send('/whoami');
    assert.match(latestOutbox()?.content ?? '', /wxid：wxid_friend/);
    assert.match(latestOutbox()?.content ?? '', /昵称：阿明/);
    await send('/help');
    assert.match(latestOutbox()?.content ?? '', /可用命令/);
    assert.match(latestOutbox()?.content ?? '', /\/remember/);

    // 未识别的斜杠命令继续走规则引擎
    await send('/unknown');
    assert.equal(latestOutbox()?.content, 'RULE_FALLBACK');

    // 群聊未 @ 不处理；@ 后 help/whoami 可用，隐私命令被拒绝且不能写入记忆
    const beforeGroup = (ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM outbox WHERE account_id = ?').get(account.id) as { c: number }).c;
    await send('/whoami', { conversationId: 'room@chatroom', conversationType: 'group', senderId: 'wxid_g', senderName: '群友', conversationName: '测试群' });
    const afterNoMention = (ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM outbox WHERE account_id = ?').get(account.id) as { c: number }).c;
    assert.equal(afterNoMention, beforeGroup);

    await send('@小桥 /whoami', { conversationId: 'room@chatroom', conversationType: 'group', senderId: 'wxid_g', senderName: '群友', conversationName: '测试群' });
    assert.match(latestOutbox()?.content ?? '', /wxid：wxid_g/);
    assert.match(latestOutbox()?.content ?? '', /昵称：群友/);
    await send('@小桥 /remember leak=不该写', { conversationId: 'room@chatroom', conversationType: 'group', senderId: 'wxid_g', senderName: '群友', conversationName: '测试群' });
    assert.equal(latestOutbox()?.content, '/remember 仅支持在私聊中使用。');
    assert.equal(memories('wxid_g').c, 0);
  } finally {
    await ctx.close();
  }
});
