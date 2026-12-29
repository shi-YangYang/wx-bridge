import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockAccount, createTestApp, enableAutoReplyConversations, inbound, listMessages, listOutbox, tick, waitFor } from './helpers.js';

async function createRule(ctx: Awaited<ReturnType<typeof createTestApp>>, body: Record<string, unknown>) {
  const res = await ctx.api('POST', '/api/rules', body);
  assert.equal(res.statusCode, 201, `createRule failed: ${res.statusCode} ${res.body}`);
  return res.json().rule;
}

test('规则 API：校验、CRUD 与排序', async () => {
  const ctx = await createTestApp();
  try {
    assert.deepEqual((await ctx.api('GET', '/api/rules')).json().rules, []);

    const badRegex = await ctx.api('POST', '/api/rules', { name: '坏正则', matchType: 'regex', pattern: '(', replyText: 'x' });
    assert.equal(badRegex.statusCode, 422);
    assert.equal(badRegex.json().error.code, 'validation_error');
    assert.match(badRegex.json().error.message, /正则表达式无效/);

    const missingPattern = await ctx.api('POST', '/api/rules', { name: '缺关键词', matchType: 'contains', pattern: '  ', replyText: 'x' });
    assert.equal(missingPattern.statusCode, 422);

    const emptyReply = await ctx.api('POST', '/api/rules', { name: '空回复', matchType: 'any', replyText: '   ' });
    assert.equal(emptyReply.statusCode, 422);

    const a = await createRule(ctx, { name: '默认回复', matchType: 'any', replyText: '默认', priority: 100 });
    const b = await createRule(ctx, { name: '关键词', matchType: 'contains', pattern: '价格', replyText: '价格表', priority: 20, scope: 'private' });
    assert.equal(a.pattern, '');
    assert.equal(a.enabled, true);
    assert.equal(b.matchType, 'contains');
    assert.equal(b.cooldownSec, 300);
    assert.equal(b.maxPerDay, 50);

    const list = (await ctx.api('GET', '/api/rules')).json().rules;
    assert.deepEqual(list.map((r: any) => r.name), ['关键词', '默认回复']);

    const updated = await ctx.api('PUT', `/api/rules/${b.id}`, { name: '关键词2', matchType: 'prefix', pattern: '报价', replyText: '报价单', priority: 10, scope: 'all', scopeIds: ['wxid_1', 'wxid_1'], cooldownSec: 0, maxPerDay: 0, oncePerConversation: true, enabled: false });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().rule.name, '关键词2');
    assert.deepEqual(updated.json().rule.scopeIds, ['wxid_1', 'wxid_1']);
    assert.equal(updated.json().rule.enabled, false);

    const invalidUpdate = await ctx.api('PUT', `/api/rules/${b.id}`, { name: '关键词2', matchType: 'regex', pattern: '[', replyText: 'x' });
    assert.equal(invalidUpdate.statusCode, 422);

    assert.equal((await ctx.api('PUT', '/api/rules/rule_missing', { name: 'x', matchType: 'any', replyText: 'x' })).statusCode, 404);
    assert.equal((await ctx.api('DELETE', `/api/rules/${a.id}`)).statusCode, 200);
    assert.equal((await ctx.api('DELETE', `/api/rules/${a.id}`)).statusCode, 404);
    assert.equal((await ctx.api('GET', '/api/rules')).json().rules.length, 1);
  } finally {
    await ctx.close();
  }
});

test('规则试跑：五种匹配、范围、会话限定、优先级、禁用跳过与模板变量', async () => {
  const ctx = await createTestApp();
  try {
    await createRule(ctx, { name: '在吗', matchType: 'exact', pattern: '在吗', replyText: '在的，{{nickname}}，现在是 {{time}}', priority: 50, scope: 'private' });
    await createRule(ctx, { name: '价格', matchType: 'contains', pattern: '价格', replyText: '价格表', priority: 20 });
    await createRule(ctx, { name: '订单', matchType: 'regex', pattern: '^订单\\d+$', replyText: '订单已收到', priority: 30 });
    await createRule(ctx, { name: '专属', matchType: 'exact', pattern: '专属', replyText: '专属回复', priority: 5, scopeIds: ['wxid_vip'] });
    await createRule(ctx, { name: '默认', matchType: 'any', replyText: '默认回复', priority: 100 });
    await createRule(ctx, { name: '禁用规则', matchType: 'exact', pattern: '在吗', replyText: '禁用', priority: 1, enabled: false });

    const run = async (body: Record<string, unknown>) => {
      const res = await ctx.api('POST', '/api/rules/test', body);
      assert.equal(res.statusCode, 200, res.body);
      return res.json() as { matched: any; reply: string | null };
    };

    const exact = await run({ text: '在吗', conversationType: 'private', nickname: '小明' });
    assert.equal(exact.matched.name, '在吗');
    assert.equal(exact.reply, '在的，小明，现在是 10:00');

    const group = await run({ text: '在吗', conversationType: 'group', nickname: '小明' });
    assert.equal(group.matched.name, '默认');
    assert.equal(group.reply, '默认回复');

    assert.equal((await run({ text: '请问价格多少' })).matched.name, '价格');
    assert.equal((await run({ text: '订单123' })).matched.name, '订单');
    assert.equal((await run({ text: '订单abc' })).matched.name, '默认');
    assert.equal((await run({ text: '  任意内容  ' })).matched.name, '默认');
    // 优先级更高（priority 5）的专属规则只对指定会话生效
    assert.equal((await run({ text: '专属', conversationType: 'private' })).matched.name, '默认');
    assert.equal((await run({ text: '专属', conversationType: 'private', conversationId: 'wxid_vip' })).matched.name, '专属');
    // exact 只做 trim 后全等匹配
    assert.equal((await run({ text: '在吗？' })).matched.name, '默认');
  } finally {
    await ctx.close();
  }
});

test('规则引擎：回复入队带拟人延迟，冷却、日上限、一次性与优先级回退', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'wxid_a', 'wxid_b', 'wxid_c', 'wxid_d', 'wxid_once', 'wxid_once_2');
    await createRule(ctx, { name: '在吗', matchType: 'exact', pattern: '在吗', replyText: '在的 {{nickname}} {{time}}', priority: 10, cooldownSec: 300, maxPerDay: 2 });
    await createRule(ctx, { name: '兜底', matchType: 'any', replyText: '收到 {{time}}', priority: 200, cooldownSec: 0, maxPerDay: 0 });
    await createRule(ctx, { name: '欢迎', matchType: 'exact', pattern: '欢迎', replyText: '欢迎你 {{nickname}} {{time}}', priority: 5, cooldownSec: 0, maxPerDay: 0, oncePerConversation: true });
    const queued = async () => (await listOutbox(ctx, `accountId=${account.id}&status=pending`)).items.filter((i: any) => i.source === 'rule');

    // 第一次命中「在吗」
    await inbound(ctx, account.id, { conversationId: 'wxid_a', senderId: 'wxid_a', senderName: '小明', content: '在吗' });
    let items = await queued();
    assert.equal(items.length, 1);
    assert.equal(items[0].priority, 10);
    assert.equal(items[0].content, '在的 小明 10:00');
    assert.equal(items[0].notBefore, ctx.clock.now() + 1295); // 800 + 45×11 字（rng=0 无抖动）
    assert.ok(items[0].meta.ruleId);

    // 同会话冷却中 → 回退到优先级更低的「兜底」
    await inbound(ctx, account.id, { conversationId: 'wxid_a', senderId: 'wxid_a', senderName: '小明', content: '在吗' });
    items = await queued();
    assert.equal(items.length, 2);
    assert.ok(items.some((i: any) => i.content === '收到 10:00'));

    // 冷却到期后再次命中「在吗」（跨会话，验证日上限：第 2 次）
    ctx.clock.advance(301_000);
    await inbound(ctx, account.id, { conversationId: 'wxid_b', senderId: 'wxid_b', senderName: '小红', content: '在吗' });
    items = await queued();
    assert.equal(items.filter((i: any) => i.content.startsWith('在的 小红')).length, 1);

    // 第 3 次命中同一规则 → 超过 maxPerDay=2 → 回退到「兜底」
    await inbound(ctx, account.id, { conversationId: 'wxid_c', senderId: 'wxid_c', senderName: '小刚', content: '在吗' });
    items = await queued();
    assert.equal(items.filter((i: any) => i.content.startsWith('收到')).length, 2);
    assert.equal(items.filter((i: any) => i.content.startsWith('在的')).length, 2);

    // 24 小时后日上限清零
    ctx.clock.advance(86_400_000);
    await inbound(ctx, account.id, { conversationId: 'wxid_d', senderId: 'wxid_d', senderName: '小美', content: '在吗' });
    items = await queued();
    assert.equal(items.filter((i: any) => i.content.startsWith('在的 小美')).length, 1);

    // oncePerConversation：同会话仅首次命中，换会话可再次命中
    await inbound(ctx, account.id, { conversationId: 'wxid_once', senderId: 'wxid_once', senderName: '阿一', content: '欢迎' });
    await inbound(ctx, account.id, { conversationId: 'wxid_once', senderId: 'wxid_once', senderName: '阿一', content: '欢迎' });
    await inbound(ctx, account.id, { conversationId: 'wxid_once_2', senderId: 'wxid_once_2', senderName: '阿二', content: '欢迎' });
    items = await queued();
    const welcomes = items.filter((i: any) => i.content.startsWith('欢迎你'));
    assert.deepEqual(welcomes.map((i: any) => i.content).sort(), ['欢迎你 阿一 10:05', '欢迎你 阿二 10:05'].sort());

    // 验证拟人延迟：推进到 notBefore 后 tick 才真正发送，并记录为 reply
    const first = items.find((i: any) => i.content === '收到 10:00');
    ctx.clock.set(first.notBefore);
    await tick(ctx);
    // 30 天后的时钟下，之前入队的消息都已经过期/延迟；这里只验证推进到 notBefore 的任务被发送
    const sent = (await listOutbox(ctx, `status=sent`)).items.find((i: any) => i.id === first.id);
    assert.ok(sent, 'first queued reply should be sent after reaching notBefore');
    assert.equal(sent.reason, 'reply');

    // 清理：确认确实写入了出站消息
    const messages = await listMessages(ctx, account.id, 'wxid_a');
    assert.ok(messages.some((m) => m.direction === 'out' && m.content === '收到 10:00'));
  } finally {
    await ctx.close();
  }
});

test('规则引擎：群聊 @ 提及、非文本、自身回声、去重与暂停时不自动回复', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'room@chatroom', 'wxid_img', 'wxid_echo', 'wxid_dup', 'wxid_paused');
    const queued = async () => (await listOutbox(ctx, `accountId=${account.id}&status=pending`)).items.filter((i: any) => i.source === 'rule');
    await createRule(ctx, { name: '你好', matchType: 'exact', pattern: '你好', replyText: '你好呀 {{nickname}}', priority: 10, cooldownSec: 0, maxPerDay: 0 });
    await createRule(ctx, { name: '兜底', matchType: 'any', replyText: '默认回复', priority: 200, cooldownSec: 0, maxPerDay: 0 });

    // 群聊未 @ 机器人 → 不回复
    await inbound(ctx, account.id, { conversationId: 'room@chatroom', conversationType: 'group', conversationName: '测试群', senderId: 'wxid_m1', senderName: '群友甲', content: '你好' });
    assert.equal((await queued()).length, 0);

    // @ 机器人 + 正文 → 去除提及后匹配 exact
    await inbound(ctx, account.id, { conversationId: 'room@chatroom', conversationType: 'group', conversationName: '测试群', senderId: 'wxid_m1', senderName: '群友甲', content: '@小桥\u2005你好' });
    let items = await queued();
    assert.equal(items.length, 1);
    assert.equal(items[0].content, '你好呀 群友甲');

    // @ 机器人 + 任意正文 → 兜底规则
    await inbound(ctx, account.id, { conversationId: 'room@chatroom', conversationType: 'group', conversationName: '测试群', senderId: 'wxid_m2', senderName: '群友乙', content: '@小桥 随便聊聊' });
    items = await queued();
    assert.equal(items.length, 2);
    assert.deepEqual(items.map((i: any) => i.content).sort(), ['你好呀 群友甲', '默认回复'].sort());

    // 群聊 @ 他人 → 不回复
    await inbound(ctx, account.id, { conversationId: 'room@chatroom', conversationType: 'group', conversationName: '测试群', senderId: 'wxid_m2', senderName: '群友乙', content: '@小王 你好' });
    assert.equal((await queued()).length, 2);

    // 非文本消息不参与规则匹配
    await inbound(ctx, account.id, { conversationId: 'wxid_img', senderId: 'wxid_img', senderName: '图片人', kind: 'image', content: '你好' });
    assert.equal((await queued()).length, 2);
    const imgMessages = await listMessages(ctx, account.id, 'wxid_img');
    assert.equal(imgMessages.length, 1);
    assert.equal(imgMessages[0].kind, 'image');

    // 自身回声：入库但不触发规则，也不计入最近入站（回复窗口）
    await inbound(ctx, account.id, { conversationId: 'wxid_echo', senderId: 'wxid_me', content: '你好', isSelf: true });
    assert.equal((await queued()).length, 2);
    assert.equal(ctx.bridge.messages.latestInboundAt(account.id, 'wxid_echo'), null);

    // externalId 去重：第二次不重复入库、不重复回复
    await inbound(ctx, account.id, { conversationId: 'wxid_dup', senderId: 'wxid_dup', senderName: '重复人', content: '你好', externalId: 'ext-001' });
    await inbound(ctx, account.id, { conversationId: 'wxid_dup', senderId: 'wxid_dup', senderName: '重复人', content: '你好', externalId: 'ext-001' });
    items = await queued();
    assert.equal(items.length, 3);
    assert.equal((await listMessages(ctx, account.id, 'wxid_dup')).length, 1);

    // 暂停账号：消息照常入库，但不生成自动回复
    await ctx.api('POST', `/api/accounts/${account.id}/pause`);
    await inbound(ctx, account.id, { conversationId: 'wxid_paused', senderId: 'wxid_paused', senderName: '暂停人', content: '你好' });
    assert.equal((await queued()).length, 3);
    assert.equal((await listMessages(ctx, account.id, 'wxid_paused')).length, 1);
  } finally {
    await ctx.close();
  }
});

test('规则命中/一次性状态按账号隔离：同规则同会话互不影响，删除账号只清本账号状态', async () => {
  const ctx = await createTestApp();
  try {
    const a = await createMockAccount(ctx, { name: '一号', profile: 'balanced' });
    const b = await createMockAccount(ctx, { name: '二号', profile: 'balanced' });
    enableAutoReplyConversations(ctx, a.id, 'wxid_shared');
    enableAutoReplyConversations(ctx, b.id, 'wxid_shared');
    const once = await createRule(ctx, {
      name: '一次性', matchType: 'exact', pattern: '欢迎', replyText: '欢迎 {{nickname}}',
      priority: 5, cooldownSec: 0, maxPerDay: 0, oncePerConversation: true,
    });
    const cooldown = await createRule(ctx, {
      name: '冷却', matchType: 'exact', pattern: '在吗', replyText: '在的',
      priority: 10, cooldownSec: 300, maxPerDay: 0,
    });
    await createRule(ctx, { name: '兜底', matchType: 'any', replyText: '兜底', priority: 200, cooldownSec: 0, maxPerDay: 0 });
    const queued = async (accountId: string) =>
      (await listOutbox(ctx, `accountId=${accountId}&status=pending`)).items.filter((i: any) => i.source === 'rule');
    const db = (ctx.bridge as any).db as {
      prepare(sql: string): { all(...args: unknown[]): any[]; get(...args: unknown[]): any };
    };
    const count = (sql: string, ...args: unknown[]) => Number(db.prepare(sql).get(...args).c);

    // 两个账号在同一个 conversationId 上各自命中一次性规则（互不共享 rule_once）
    await inbound(ctx, a.id, { conversationId: 'wxid_shared', senderId: 'wxid_shared', senderName: '甲', content: '欢迎' });
    await inbound(ctx, b.id, { conversationId: 'wxid_shared', senderId: 'wxid_shared', senderName: '甲', content: '欢迎' });
    assert.equal((await queued(a.id)).filter((i: any) => i.meta.ruleId === once.id).length, 1);
    assert.equal((await queued(b.id)).filter((i: any) => i.meta.ruleId === once.id).length, 1);
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_once WHERE account_id = ? AND rule_id = ? AND conversation_id = ?', a.id, once.id, 'wxid_shared'), 1);
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_once WHERE account_id = ? AND rule_id = ? AND conversation_id = ?', b.id, once.id, 'wxid_shared'), 1);

    // 同一账号再次触发已命中过的一次性规则 → 回退兜底；另一账号不受影响
    await inbound(ctx, a.id, { conversationId: 'wxid_shared', senderId: 'wxid_shared', senderName: '甲', content: '欢迎' });
    assert.equal((await queued(a.id)).filter((i: any) => i.content === '欢迎 甲').length, 1);
    await inbound(ctx, b.id, { conversationId: 'wxid_shared', senderId: 'wxid_shared', senderName: '甲', content: '欢迎' });
    assert.equal((await queued(b.id)).filter((i: any) => i.content === '欢迎 甲').length, 1);

    // 冷却按账号记账：A 命中后，B 在同一会话仍然可以命中；A 自己再次命中被冷却挡回兜底
    await inbound(ctx, a.id, { conversationId: 'wxid_shared', senderId: 'wxid_shared', senderName: '甲', content: '在吗' });
    await inbound(ctx, b.id, { conversationId: 'wxid_shared', senderId: 'wxid_shared', senderName: '甲', content: '在吗' });
    await inbound(ctx, a.id, { conversationId: 'wxid_shared', senderId: 'wxid_shared', senderName: '甲', content: '在吗' });
    assert.equal((await queued(a.id)).filter((i: any) => i.content === '在的').length, 1);
    assert.equal((await queued(b.id)).filter((i: any) => i.content === '在的').length, 1);
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_hits WHERE account_id = ? AND rule_id = ?', a.id, cooldown.id), 1);
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_hits WHERE account_id = ? AND rule_id = ?', b.id, cooldown.id), 1);

    // 删除账号 A：只清 A 的规则状态，B 的一次性命中与冷却仍保留且生效
    assert.equal((await ctx.api('DELETE', `/api/accounts/${a.id}`)).statusCode, 200);
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_hits WHERE account_id = ?', a.id), 0);
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_once WHERE account_id = ?', a.id), 0);
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_hits WHERE account_id = ? AND rule_id = ?', b.id, cooldown.id), 1);
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_once WHERE account_id = ? AND rule_id = ?', b.id, once.id), 1);

    await inbound(ctx, b.id, { conversationId: 'wxid_shared', senderId: 'wxid_shared', senderName: '甲', content: '欢迎' });
    await inbound(ctx, b.id, { conversationId: 'wxid_shared', senderId: 'wxid_shared', senderName: '甲', content: '在吗' });
    const bItems = await queued(b.id);
    assert.equal(bItems.filter((i: any) => i.content === '欢迎 甲').length, 1);
    assert.equal(bItems.filter((i: any) => i.content === '在的').length, 1);
    // B 的兜底：首次欢迎(1) + 第二次欢迎(2) + 第二次在吗(3)
    assert.equal(bItems.filter((i: any) => i.content === '兜底').length, 3);
  } finally {
    await ctx.close();
  }
});
