import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MIGRATIONS } from '../src/db/migrations.js';
import { migrate } from '../src/db/index.js';
import { createMockAccount, createTestApp } from './helpers.js';

test('消息去重：出站消息与自身回声乱序到达只保留一条，未匹配的自身消息仍保留', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx);
    const wxid = String((account as any).wxid ?? 'wxid_self');
    const base = {
      conversationId: 'filehelper',
      conversationType: 'private' as const,
      senderId: wxid,
      senderName: '小桥',
      isSelf: true,
      kind: 'text' as const,
    };
    // 回声先到、出站记录后写入：recordOutbound 接管回声记录，保留 externalId。
    const echoFirst = ctx.bridge.messages.ingest(account.id, {
      ...base, content: '先到回声', externalId: 'echo-order-1', timestamp: 100_000,
    });
    assert.equal(echoFirst.duplicate, false);
    const outboundAdopted = ctx.bridge.messages.recordOutbound(account, {
      conversationId: 'filehelper', conversationType: 'private', content: '先到回声', kind: 'text', timestamp: 101_000,
    });
    assert.equal(outboundAdopted.id, echoFirst.message.id);
    assert.equal(outboundAdopted.externalId, 'echo-order-1');
    assert.equal(outboundAdopted.direction, 'out');

    // 出站记录先写入、回声后到：ingest 合并 externalId，不再插入第二条。
    const outboundFirst = ctx.bridge.messages.recordOutbound(account, {
      conversationId: 'filehelper', conversationType: 'private', content: '后到回声', kind: 'text', timestamp: 110_300,
    });
    const lateEcho = ctx.bridge.messages.ingest(account.id, {
      ...base, content: '后到回声', externalId: 'echo-order-2', timestamp: 110_000,
    });
    assert.equal(lateEcho.duplicate, true);
    assert.equal(lateEcho.message.id, outboundFirst.id);
    assert.equal(lateEcho.message.externalId, 'echo-order-2');
    assert.equal(lateEcho.message.direction, 'out');

    // 媒体回声内容可能为空，按 kind + 会话 + 时间窗口匹配出站占位内容。
    const mediaOut = ctx.bridge.messages.recordOutbound(account, {
      conversationId: 'filehelper', conversationType: 'private', content: '[图片] pic.png', kind: 'image', mediaPath: '/tmp/pic.png', timestamp: 120_000,
    });
    const mediaEcho = ctx.bridge.messages.ingest(account.id, {
      ...base, kind: 'image' as any, content: '', externalId: 'echo-media-1', timestamp: 119_000,
    });
    assert.equal(mediaEcho.duplicate, true);
    assert.equal(mediaEcho.message.id, mediaOut.id);
    assert.equal(mediaEcho.message.content, '[图片] pic.png');

    // 非 bridge 发出的自身消息（例如手机端发送）保留，但仍是自身消息。
    const phoneEcho = ctx.bridge.messages.ingest(account.id, {
      ...base, content: '手机发送', externalId: 'echo-phone-1', timestamp: 130_000,
    });
    assert.equal(phoneEcho.duplicate, false);
    assert.equal(phoneEcho.message.isSelf, true);
    assert.equal(phoneEcho.message.direction, 'out');
    assert.equal(ctx.bridge.messages.latestInboundAt(account.id, 'filehelper'), null);
    // 即使 Native API/旧事件没有给出 isSelf，只要发送者 ID 等于当前账号 wxid，就规范为账号发出。
    (ctx.bridge as any).db.prepare('UPDATE accounts SET wxid = ? WHERE id = ?').run(wxid, account.id);
    const phoneWithoutFlag = ctx.bridge.messages.ingest(account.id, {
      conversationId: 'filehelper', conversationType: 'private', senderId: wxid, senderName: '手机端',
      content: '手机发出但无标记', kind: 'text', externalId: 'echo-phone-without-flag', timestamp: 140_000,
    });
    assert.equal(phoneWithoutFlag.message.isSelf, true);
    assert.equal(phoneWithoutFlag.message.direction, 'out');
    const messages = (await ctx.api('GET', `/api/messages?accountId=${account.id}&conversationId=filehelper&limit=50`)).json().messages;
    assert.equal(messages.length, 5);
    const summary = messages.map((m: any) => [m.direction, m.content, m.isSelf]).sort((a: any, b: any) => String(a[1]).localeCompare(String(b[1])));
    assert.deepEqual(summary, [
      ['out', '[图片] pic.png', true],
      ['out', '先到回声', true],
      ['out', '后到回声', true],
      ['out', '手机发出但无标记', true],
      ['out', '手机发送', true],
    ]);
  } finally {
    await ctx.close();
  }
});

test('迁移 v11：清理历史出站/自身回声重复并把 externalId 回填到出站记录', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (let index = 0; index < 10; index += 1) db.exec(MIGRATIONS[index]);
    db.exec('PRAGMA user_version = 10');
    db.prepare('INSERT INTO accounts (id, name, adapter, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('acc_echo', '回声测试', 'mock', 1000, 1000);
    const insert = db.prepare(`
      INSERT INTO messages (id, account_id, conversation_id, conversation_name, conversation_type, sender_id, sender_name,
                            direction, kind, content, external_id, is_self, created_at, media_path)
      VALUES (?, 'acc_echo', 'filehelper', '文件传输助手', 'private', 'wxid_self', '小桥', ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run('out_text', 'out', 'text', '绿色', null, 1, 1100, null);
    insert.run('echo_text', 'in', 'text', '绿色', 'ext_text', 1, 1000, null);
    insert.run('out_image', 'out', 'image', '[图片] pic.png', null, 1, 2100, '/tmp/pic.png');
    insert.run('echo_image', 'in', 'image', '', 'ext_image', 1, 2000, null);
    insert.run('echo_phone', 'in', 'text', '手机发送', 'ext_phone', 1, 3000, null);
    migrate(db);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    const rows = db.prepare('SELECT id, direction, external_id, kind, content FROM messages ORDER BY id').all() as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { id: 'echo_phone', direction: 'out', external_id: 'ext_phone', kind: 'text', content: '手机发送' },
      { id: 'out_image', direction: 'out', external_id: 'ext_image', kind: 'image', content: '[图片] pic.png' },
      { id: 'out_text', direction: 'out', external_id: 'ext_text', kind: 'text', content: '绿色' },
    ]);
    const user = db.prepare("SELECT message_count FROM users WHERE account_id = 'acc_echo' AND wxid = 'wxid_self'").get() as { message_count: number };
    assert.equal(user.message_count, 3);
  } finally {
    db.close();
  }
});
