import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { extractTextForMatching } from '../src/services/rules.js';
import {
  ADMIN_TOKEN,
  FakeNativeApi,
  HOUR,
  WebhookReceiver,
  createMockAccount,
  createTestApp,
  enableAutoReplyConversations,
  inbound,
  listOutbox,
  sleep,
  tick,
  waitFor,
  type TestApp,
} from './helpers.js';

async function createRule(ctx: TestApp, body: Record<string, unknown>): Promise<any> {
  const res = await ctx.api('POST', '/api/rules', body);
  assert.equal(res.statusCode, 201, `createRule failed: ${res.statusCode} ${res.body}`);
  return res.json().rule;
}

async function accountOf(ctx: TestApp, id: string): Promise<any> {
  return (await ctx.api('GET', `/api/accounts/${id}`)).json().account;
}

async function outboxOf(ctx: TestApp, id: string): Promise<any> {
  return (await ctx.api('GET', `/api/outbox/${id}`)).json().outbox;
}

/** 关闭该账号的免打扰时段（quietStart=quietEnd='00:00'），避免跨日时间点让暂停到期后落入免打扰。 */
async function disableQuietHours(ctx: TestApp, accountId: string): Promise<void> {
  const base = ctx.bridge.accounts.profileDefaults('balanced');
  const limits = { ...base, window: { ...base.window, quietStart: '00:00', quietEnd: '00:00' } };
  const res = await ctx.api('PUT', `/api/accounts/${accountId}/governor`, { profile: 'custom', limits });
  assert.equal(res.statusCode, 200, res.body);
}

// ---------------------------------------------------------------------------
// 返工回归 1：风控信号去重（SSE risk + 发送错误 risk 只计一次）
// ---------------------------------------------------------------------------

test('返工：发送返回 risk 与 SSE risk 同时上报只计一次风控（首档 1h，一条事件）', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: 'Native API号',
      adapter: 'native-api',
      adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'k' },
      profile: 'balanced',
      warmupStartedAt: null,
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id;
    await waitFor(async () => (await accountOf(ctx, accountId)).status === 'online');

    // 一次发送失败同时走两个通道：SSE risk 事件 + POST /messages 返回 error.code=risk
    nativeApi.sendHandler = () => {
      nativeApi.emit('risk', { type: 'rate_limited', message: '操作过于频繁' });
      return { status: 200, body: { ok: false, error: { code: 'risk', message: '操作过于频繁' } } };
    };
    const queued = await ctx.api('POST', '/api/messages/send', { accountId, conversationId: 'wxid_friend', text: '触发风控' });
    assert.equal(queued.statusCode, 202);
    const outboxId = queued.json().outbox.id;

    await tick(ctx);
    await sleep(40); // 等待 SSE 事件路径处理完毕

    const acc = await accountOf(ctx, accountId);
    assert.equal(acc.status, 'risk_paused');
    assert.equal(acc.riskStrikes, 1, '同一次失败只应计 1 次风控');
    assert.equal(acc.riskReason, 'rate_limited');
    assert.equal(acc.riskUntil, ctx.clock.now() + HOUR, '首档应为 1 小时而非 4 小时');

    const events = (await ctx.api('GET', `/api/accounts/${accountId}/risk-events`)).json().events;
    const triggered = events.filter((e: any) => e.type === 'risk_triggered');
    assert.equal(triggered.length, 1);
    assert.equal(triggered[0].meta.strikes, 1);

    const job = await outboxOf(ctx, outboxId);
    assert.equal(job.status, 'pending');
    assert.equal(job.reason, 'send_risk_paused');
    assert.equal(job.nextAttemptAt, acc.riskUntil);

    // 10 秒内的重复 risk 信号仍处于同一故障窗口 → 去重
    nativeApi.emit('risk', { type: 'verification_required', message: '重复信号' });
    await sleep(40);
    const acc2 = await accountOf(ctx, accountId);
    assert.equal(acc2.riskStrikes, 1);
    assert.equal(acc2.riskReason, 'rate_limited');
    const triggered2 = (await ctx.api('GET', `/api/accounts/${accountId}/risk-events`)).json().events.filter((e: any) => e.type === 'risk_triggered');
    assert.equal(triggered2.length, 1);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

// ---------------------------------------------------------------------------
// 返工回归 2：risk 失败不受普通重试上限约束
// ---------------------------------------------------------------------------

test('返工：risk 失败不计入普通重试上限——超过 maxAttempts 后仍保留待恢复并逐级暂停', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    await disableQuietHours(ctx, account.id);
    ctx.bridge.mock.setFaults(account.id, ['risk', 'risk', 'risk', 'risk']);
    const queued = await ctx.api('POST', '/api/messages/send', { accountId: account.id, conversationId: 'wxid_r', text: '高风险重试' });
    assert.equal(queued.statusCode, 202);
    const id = queued.json().outbox.id;

    const pauses = [HOUR, 4 * HOUR, 16 * HOUR, 24 * HOUR];
    for (let i = 0; i < pauses.length; i += 1) {
      if (i > 0) {
        // 到点先自动恢复并进入缓起步窗口，窗口结束才重试并触发下一次风控
        ctx.clock.advance(pauses[i - 1]);
        await tick(ctx);
        ctx.clock.advance(15_000);
      }
      await tick(ctx);
      const acc = await accountOf(ctx, account.id);
      assert.equal(acc.status, 'risk_paused', `第 ${i + 1} 次 risk 后应处于风控暂停`);
      assert.equal(acc.riskStrikes, i + 1);
      assert.equal(acc.riskUntil, ctx.clock.now() + pauses[i]);
      const job = await outboxOf(ctx, id);
      assert.equal(job.status, 'pending', 'risk 类失败不应标记 failed');
      assert.equal(job.reason, 'send_risk_paused');
      assert.equal(job.attempts, i + 1);
    }

    // 风控暂停到期后自动恢复并进入缓起步窗口；窗口结束后重试，故障耗尽后成功
    ctx.clock.advance(24 * HOUR);
    await tick(ctx);
    assert.equal((await outboxOf(ctx, id)).reason, 'global_pace');
    ctx.clock.advance(15_000);
    await tick(ctx);
    const sent = await outboxOf(ctx, id);
    assert.equal(sent.status, 'sent');
    assert.equal(sent.attempts, 5);
    assert.equal((await accountOf(ctx, account.id)).status, 'online');
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 返工回归 3：session_expired 不解除手动暂停 / 风控暂停
// ---------------------------------------------------------------------------

test('返工：session_expired 不把 paused / risk_paused 降级为可被上线覆盖的 offline', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const first = await ctx.api('POST', '/api/messages/send', { accountId: account.id, conversationId: 'wxid_pause', text: '手动暂停期间等待' });
    assert.equal(first.statusCode, 202);
    const firstId = first.json().outbox.id;

    // --- 手动暂停 ---
    await ctx.api('POST', `/api/accounts/${account.id}/pause`);
    assert.equal((await accountOf(ctx, account.id)).status, 'paused');

    await ctx.bridge.mock.simulateRisk(account.id, { type: 'session_expired', message: '登录态失效' });
    let acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'paused', 'session_expired 后手动暂停应保留');
    assert.equal(acc.riskStrikes, 0);
    assert.equal(acc.riskReason, null);
    let events = (await ctx.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
    assert.ok(events.some((e: any) => e.type === 'session_expired' && e.meta.preservedStatus === 'paused'));

    // 适配器断开再上线：仍为 paused，不恢复发送
    await ctx.bridge.mock.disconnect(account.id);
    await sleep(20);
    await ctx.bridge.mock.connect(account.id);
    await sleep(20);
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'paused');
    await tick(ctx);
    let job = await outboxOf(ctx, firstId);
    assert.equal(job.status, 'pending');
    assert.equal(job.decision, 'defer');
    assert.equal(job.reason, 'account_paused');
    // 暂停时入队被拒绝
    const rejected = await ctx.api('POST', '/api/messages/send', { accountId: account.id, conversationId: 'wxid_pause', text: '暂停中新增' });
    assert.equal(rejected.statusCode, 409);

    // 只有显式恢复才回到 online 并可发送
    const resumed = await ctx.api('POST', `/api/accounts/${account.id}/resume`);
    assert.equal(resumed.statusCode, 200);
    assert.equal(resumed.json().account.status, 'online');
    await tick(ctx);
    job = await outboxOf(ctx, firstId);
    assert.equal(job.status, 'sent');

    // 越过上一条成功发送设置的全局最小间隔（1000ms）后再尝试
    ctx.clock.advance(1000);

    // --- 风控暂停 ---
    ctx.bridge.mock.setFaults(account.id, ['risk']);
    const second = await ctx.api('POST', '/api/messages/send', { accountId: account.id, conversationId: 'wxid_risk2', text: '风控暂停期间等待' });
    assert.equal(second.statusCode, 202);
    const secondId = second.json().outbox.id;
    await tick(ctx);
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'risk_paused');
    const riskUntil = acc.riskUntil;
    assert.equal(riskUntil, ctx.clock.now() + HOUR);

    await ctx.bridge.mock.simulateRisk(account.id, { type: 'session_expired', message: '登录态失效' });
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'risk_paused', 'session_expired 不得解除风控暂停');
    assert.equal(acc.riskUntil, riskUntil);
    assert.equal(acc.riskReason, 'rate_limited');
    assert.equal(acc.riskStrikes, 1);

    await ctx.bridge.mock.disconnect(account.id);
    await sleep(20);
    await ctx.bridge.mock.connect(account.id);
    await sleep(20);
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'risk_paused', '适配器上线不得覆盖风控暂停');
    await tick(ctx);
    let job2 = await outboxOf(ctx, secondId);
    assert.equal(job2.status, 'pending');
    assert.equal(job2.reason, 'risk_paused');

    // 风控到期前不会发送；到期自动恢复后发送
    ctx.clock.advance(HOUR - 1000);
    await tick(ctx);
    assert.equal((await accountOf(ctx, account.id)).status, 'risk_paused');
    ctx.clock.advance(1000);
    await tick(ctx);
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'online');
    assert.equal(acc.riskStrikes, 1);
    job2 = await outboxOf(ctx, secondId);
    assert.equal(job2.status, 'pending');
    assert.equal(job2.reason, 'global_pace');
    ctx.clock.advance(15_000);
    await tick(ctx);
    job2 = await outboxOf(ctx, secondId);
    assert.equal(job2.status, 'sent');
  } finally {
    await ctx.close();
  }
});

test('返工：暂停期间离线或会话失效后，恢复发送显示离线并等待适配器重新上报在线', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    await ctx.api('POST', `/api/accounts/${account.id}/pause`);
    await ctx.bridge.mock.simulateRisk(account.id, { type: 'session_expired', message: '暂停期间会话失效' });
    let acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'paused');
    assert.equal(acc.adapterOnline, false);
    const resumed = await ctx.api('POST', `/api/accounts/${account.id}/resume`);
    assert.equal(resumed.statusCode, 200, resumed.body);
    assert.equal(resumed.json().account.status, 'offline');
    assert.equal(resumed.json().account.adapterOnline, false);
    ctx.bridge.mock.disconnect(account.id);
    await sleep(10);
    ctx.bridge.mock.connect(account.id);
    await sleep(10);
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'online');
    assert.equal(acc.adapterOnline, true);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 返工回归 4：账号删除（DELETE /api/accounts/:id）
// ---------------------------------------------------------------------------

test('返工：删除账号——停止适配器、级联清理关联数据、404 语义与不影响其它账号', async () => {
  const ctx = await createTestApp();
  try {
    const a = await createMockAccount(ctx, { name: '小桥', profile: 'balanced' });
    const b = await createMockAccount(ctx, { name: '二号', profile: 'balanced' });
    enableAutoReplyConversations(ctx, a.id, 'wxid_once');
    enableAutoReplyConversations(ctx, b.id, 'wxid_once');
    const onceRule = await createRule(ctx, { name: '欢迎', matchType: 'exact', pattern: '欢迎', replyText: '欢迎你 {{nickname}}', priority: 5, cooldownSec: 0, maxPerDay: 0, oncePerConversation: true });
    await createRule(ctx, { name: '兜底', matchType: 'any', replyText: '兜底 {{nickname}}', priority: 100, cooldownSec: 0, maxPerDay: 0 });

    await inbound(ctx, a.id, { conversationId: 'wxid_once', senderId: 'wxid_once', senderName: '甲', content: '欢迎' });
    await ctx.bridge.mock.simulateRisk(a.id, { type: 'verification_required', message: '模拟验证' });
    const db = (ctx.bridge as any).db as { prepare(sql: string): { get(...args: unknown[]): any } };
    const count = (sql: string, ...args: unknown[]) => Number(db.prepare(sql).get(...args).c);
    assert.equal(count('SELECT COUNT(*) AS c FROM messages WHERE account_id = ?', a.id), 1);
    assert.equal(count('SELECT COUNT(*) AS c FROM outbox WHERE account_id = ?', a.id), 1);
    assert.equal(count('SELECT COUNT(*) AS c FROM risk_events WHERE account_id = ? AND type = ?', a.id, 'risk_triggered'), 1);
    assert.equal(count('SELECT COUNT(*) AS c FROM contacts WHERE account_id = ?', a.id), 1);
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_once WHERE rule_id = ? AND conversation_id = ?', onceRule.id, 'wxid_once'), 1);

    const del = await ctx.api('DELETE', `/api/accounts/${a.id}`);
    assert.equal(del.statusCode, 200);
    assert.deepEqual(del.json(), { ok: true });

    assert.equal(ctx.bridge.adapters.isConnected(a.id), false);
    assert.equal((await ctx.api('GET', `/api/accounts/${a.id}`)).statusCode, 404);
    const list = (await ctx.api('GET', '/api/accounts')).json().accounts;
    assert.deepEqual(list.map((x: any) => x.id), [b.id]);
    assert.ok((await accountOf(ctx, b.id)).status === 'online');

    for (const table of ['messages', 'outbox', 'risk_events', 'contacts']) {
      assert.equal(count(`SELECT COUNT(*) AS c FROM ${table} WHERE account_id = ?`, a.id), 0, `${table} 应被级联清理`);
    }
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_hits WHERE rule_id = ?', onceRule.id), 0, '该账号会话的 rule_hits 应清理');
    assert.equal(count('SELECT COUNT(*) AS c FROM rule_once WHERE rule_id = ?', onceRule.id), 0, '该账号会话的 rule_once 应清理');
    assert.equal((await ctx.api('GET', '/api/rules')).json().rules.length, 2, '规则是全局的，不随账号删除');

    // 删除不存在账号 → 404
    const again = await ctx.api('DELETE', `/api/accounts/${a.id}`);
    assert.equal(again.statusCode, 404);
    assert.equal(again.json().error.code, 'account_not_found');

    // 新账号从同一会话重新开始：一次性标记已清理，可再次命中该规则
    await inbound(ctx, b.id, { conversationId: 'wxid_once', senderId: 'wxid_once', senderName: '甲', content: '欢迎' });
    const pending = (await listOutbox(ctx, `accountId=${b.id}`)).items;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].content, '欢迎你 甲');
    assert.equal(pending[0].meta.ruleId, onceRule.id);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 返工回归 5：oncePerConversation 永久有效（与滚动命中表分离）
// ---------------------------------------------------------------------------

test('返工：oncePerConversation 在 35 天命中清理后仍永久生效，换会话仍可命中', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'wxid_once', 'wxid_once_2');
    const once = await createRule(ctx, { name: '欢迎', matchType: 'exact', pattern: '欢迎', replyText: '欢迎你 {{nickname}}', priority: 5, cooldownSec: 0, maxPerDay: 0, oncePerConversation: true });
    await createRule(ctx, { name: '兜底', matchType: 'any', replyText: '兜底 {{nickname}}', priority: 100, cooldownSec: 0, maxPerDay: 0 });
    const queued = async () => (await listOutbox(ctx, `accountId=${account.id}&status=pending`)).items;

    await inbound(ctx, account.id, { conversationId: 'wxid_once', senderId: 'wxid_once', senderName: '甲', content: '欢迎' });
    assert.equal((await queued()).length, 1);

    // 推进 40 天：超过 rule_hits 的 35 天滚动清理窗口
    ctx.clock.advance(40 * 24 * HOUR);
    // 这条消息命中兜底规则并触发清理（删除 35 天前的 rule_hits 记录）
    await inbound(ctx, account.id, { conversationId: 'wxid_once', senderId: 'wxid_once', senderName: '甲', content: '随便' });
    // 同一会话再次发「欢迎」：once 标记仍在 → 跳过该规则，由兜底接替
    await inbound(ctx, account.id, { conversationId: 'wxid_once', senderId: 'wxid_once', senderName: '乙', content: '欢迎' });
    // 另一个会话首次「欢迎」→ 仍可命中
    await inbound(ctx, account.id, { conversationId: 'wxid_once_2', senderId: 'wxid_once_2', senderName: '丙', content: '欢迎' });

    const items = await queued();
    const inFirst = items.filter((i: any) => i.conversationId === 'wxid_once');
    assert.deepEqual(inFirst.map((i: any) => i.content).sort(), ['欢迎你 甲', '兜底 甲', '兜底 乙'].sort());
    assert.equal(inFirst.filter((i: any) => i.meta.ruleId === once.id).length, 1);
    assert.ok(items.some((i: any) => i.conversationId === 'wxid_once_2' && i.content === '欢迎你 丙' && i.meta.ruleId === once.id));

    const db = (ctx.bridge as any).db as { prepare(sql: string): { get(...args: unknown[]): any } };
    const hitsLeft = Number(db.prepare('SELECT COUNT(*) AS c FROM rule_hits WHERE rule_id = ? AND conversation_id = ?').get(once.id, 'wxid_once').c);
    assert.equal(hitsLeft, 0, '首次命中已超过 35 天并被清理');
    const onceCount = Number(db.prepare('SELECT COUNT(*) AS c FROM rule_once WHERE rule_id = ?').get(once.id).c);
    assert.equal(onceCount, 2, '一次性标记独立持久化：两个会话各一条');
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 返工回归 6：规则试跑与线上语义一致
// ---------------------------------------------------------------------------

test('返工：规则试跑复用账号昵称/时区、群聊 @ 语义与范围限定', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { name: '小桥', profile: 'balanced' });
    await createRule(ctx, { name: '在吗', matchType: 'exact', pattern: '在吗', replyText: '在的，{{nickname}}；我是{{account}}；{{time}}', priority: 50, scope: 'private' });
    await createRule(ctx, { name: '机器人', matchType: 'exact', pattern: '机器人', replyText: '我是 {{account}}', priority: 10 });
    await createRule(ctx, { name: '价格', matchType: 'contains', pattern: '价格', replyText: '价格表', priority: 20 });
    await createRule(ctx, { name: '专属', matchType: 'exact', pattern: '专属', replyText: '专属回复', priority: 5, scopeIds: ['wxid_vip'] });
    await createRule(ctx, { name: '兜底', matchType: 'any', replyText: '兜底 {{nickname}}', priority: 100 });
    await createRule(ctx, { name: '禁用', matchType: 'exact', pattern: '禁用词', replyText: '不应命中', priority: 1, enabled: false });

    const run = async (body: Record<string, unknown>): Promise<any> => {
      const res = await ctx.api('POST', '/api/rules/test', body);
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    };

    // 私聊：账号昵称进入 {{account}}，时区为账号策略时区，显式昵称进入 {{nickname}}
    const priv = await run({ accountId: account.id, text: '在吗', conversationType: 'private', nickname: '小明' });
    assert.equal(priv.matched.name, '在吗');
    assert.equal(priv.reply, '在的，小明；我是小桥；10:00');

    // 只有一个账号时可省略 accountId，语义一致
    const auto = await run({ text: '机器人', conversationType: 'private' });
    assert.equal(auto.reply, '我是 小桥');

    // 群聊：未 @ 机器人不命中，并给出说明（线上同样直接忽略）
    const noMention = await run({ accountId: account.id, text: '机器人', conversationType: 'group', nickname: '群友甲' });
    assert.equal(noMention.matched, null);
    assert.equal(noMention.reply, null);
    assert.match(noMention.note, /@小桥/);

    // 群聊：@ 机器人后去除提及参与匹配（含 Unicode 空白），并使用真实账号昵称渲染
    const mention = await run({ accountId: account.id, text: '@小桥\u2005机器人', conversationType: 'group', nickname: '群友甲' });
    assert.equal(mention.matched.name, '机器人');
    assert.equal(mention.reply, '我是 小桥');

    // @ 后命中的是私聊专属规则时不生效，按其正文回退到兜底
    const mentionPrivateOnly = await run({ accountId: account.id, text: '@小桥 在吗', conversationType: 'group', nickname: '群友甲' });
    assert.equal(mentionPrivateOnly.matched.name, '兜底');
    assert.equal(mentionPrivateOnly.reply, '兜底 群友甲');

    // 会话限定：未指定 conversationId 时不满足限定（与线上 scopeApplies 一致）
    assert.equal((await run({ accountId: account.id, text: '专属', conversationType: 'private' })).matched.name, '兜底');
    assert.equal((await run({ accountId: account.id, text: '专属', conversationType: 'private', conversationId: 'wxid_vip' })).matched.name, '专属');
    assert.equal((await run({ accountId: account.id, text: '禁用词', conversationType: 'private' })).matched.name, '兜底');

    // 多账号时必须指定 accountId，并按其昵称/策略渲染
    const second = await createMockAccount(ctx, { name: '二号', profile: 'balanced' });
    const ambiguous = await ctx.api('POST', '/api/rules/test', { text: '机器人' });
    assert.equal(ambiguous.statusCode, 400);
    assert.equal(ambiguous.json().error.code, 'account_required');
    const fromSecond = await run({ accountId: second.id, text: '机器人' });
    assert.equal(fromSecond.reply, '我是 二号');

    const missing = await ctx.api('POST', '/api/rules/test', { accountId: 'acc_missing', text: '机器人' });
    assert.equal(missing.statusCode, 404);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 第二轮验收返工：群聊 @ 提及必须按完整昵称边界识别
// ---------------------------------------------------------------------------

test('返工二：群聊 @ 提及边界——仅完整 @机器人昵称 才算提及', () => {
  // 命中：开头/中间/结尾的 @小桥，后面是空白（含微信 U+2005 / NBSP）或文本结束
  assert.deepEqual(extractTextForMatching('@小桥\u2005你好', 'group', true, '小桥'), { text: '你好', mentioned: true });
  assert.deepEqual(extractTextForMatching('@小桥 你好', 'group', true, '小桥'), { text: '你好', mentioned: true });
  assert.deepEqual(extractTextForMatching('@小桥\u00a0你好', 'group', true, '小桥'), { text: '你好', mentioned: true });
  assert.deepEqual(extractTextForMatching('你好 @小桥', 'group', true, '小桥'), { text: '你好', mentioned: true });
  assert.deepEqual(extractTextForMatching('你好 @小桥 请看看', 'group', true, '小桥'), { text: '你好 请看看', mentioned: true });
  assert.deepEqual(extractTextForMatching('@小桥', 'group', true, '小桥'), { text: '', mentioned: true });
  assert.deepEqual(extractTextForMatching('@小桥 @小桥 你好', 'group', true, '小桥'), { text: '你好', mentioned: true });

  // 不命中：@ 的是昵称更长的其他成员，或 @ 前面不是空白（非提及边界）
  assert.equal(extractTextForMatching('@小桥流水\u2005你好', 'group', true, '小桥'), null);
  assert.equal(extractTextForMatching('@小桥流水 你好', 'group', true, '小桥'), null);
  assert.equal(extractTextForMatching('@小桥2\u2005你好', 'group', true, '小桥'), null);
  assert.equal(extractTextForMatching('任意内容', 'group', true, '小桥'), null);

  // 左侧紧邻中文/标点是真实微信里常见的提及位置（如「请@小桥 看下」），应识别并去除提及
  assert.deepEqual(extractTextForMatching('请@小桥 看下', 'group', true, '小桥'), { text: '请 看下', mentioned: true });
  assert.deepEqual(extractTextForMatching('你好@小桥 呀', 'group', true, '小桥'), { text: '你好 呀', mentioned: true });
  assert.deepEqual(extractTextForMatching('请@小桥\u2005看下', 'group', true, '小桥'), { text: '请 看下', mentioned: true });
  // 左侧紧邻 ASCII 字母/数字/邮箱符号不算提及（避免把邮箱样式误判为 @ 机器人）
  assert.equal(extractTextForMatching('x@小桥 你好', 'group', true, '小桥'), null);
  assert.equal(extractTextForMatching('hello@小桥 你好', 'group', true, '小桥'), null);
  assert.equal(extractTextForMatching('user.name@小桥 你好', 'group', true, '小桥'), null);
  assert.equal(extractTextForMatching('123@小桥 你好', 'group', true, '小桥'), null);

  // 昵称含正则元字符时按字面量匹配
  assert.deepEqual(extractTextForMatching('@A.B(测试) 你好', 'group', true, 'A.B(测试)'), { text: '你好', mentioned: true });
  assert.equal(extractTextForMatching('@AXB(测试) 你好', 'group', true, 'A.B(测试)'), null);

  // 更长的机器人昵称可正常匹配；空机器人昵称无法确认提及
  assert.deepEqual(extractTextForMatching('@小桥流水\u2005你好', 'group', true, '小桥流水'), { text: '你好', mentioned: true });
  assert.equal(extractTextForMatching('@\u2005你好', 'group', true, ''), null);
  assert.equal(extractTextForMatching('@  \u2005你好', 'group', true, '   '), null);

  // 私聊或不要求 @ 时：原文直接参与匹配（不剥离任何 @）
  assert.deepEqual(extractTextForMatching('@小桥流水 你好', 'private', true, '小桥'), { text: '@小桥流水 你好', mentioned: true });
  assert.deepEqual(extractTextForMatching('@小桥流水 你好', 'group', false, '小桥'), { text: '@小桥流水 你好', mentioned: true });
});

test('返工二：@ 其他成员不触发自动回复，试跑与线上一致；真正 @ 机器人正常命中', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { name: '小桥', profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'room@chatroom');
    const ask = await createRule(ctx, { name: '问好', matchType: 'exact', pattern: '你好', replyText: '收到 {{nickname}}', priority: 10, cooldownSec: 0, maxPerDay: 0 });
    await createRule(ctx, { name: '群欢迎', matchType: 'exact', pattern: '欢迎', replyText: '欢迎 {{nickname}}', priority: 5, scope: 'group', cooldownSec: 0, maxPerDay: 0 });
    await createRule(ctx, { name: '请示', matchType: 'contains', pattern: '看下', replyText: '收到，我看下', priority: 8, cooldownSec: 0, maxPerDay: 0 });
    await createRule(ctx, { name: '兜底', matchType: 'any', replyText: '兜底 {{nickname}}', priority: 100, cooldownSec: 0, maxPerDay: 0 });

    const pending = async () => (await listOutbox(ctx, `accountId=${account.id}&status=pending`)).items.filter((i: any) => i.source === 'rule');
    const tryout = async (text: string, nickname = '群友甲'): Promise<any> => {
      const res = await ctx.api('POST', '/api/rules/test', { accountId: account.id, text, conversationType: 'group', nickname });
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    };
    const groupMessage = (content: string) => ({
      conversationId: 'room@chatroom',
      conversationType: 'group',
      conversationName: '测试群',
      senderId: 'wxid_m1',
      senderName: '群友甲',
      content,
    });

    // 线上：@小桥流水 是在 @ 其他成员，不应触发任何规则（包括 any 兜底）
    await inbound(ctx, account.id, groupMessage('@小桥流水\u2005你好'));
    assert.equal((await pending()).length, 0, '@小桥流水 不应被当作 @小桥');

    // 试跑：同一消息也不命中（与线上一致），并给出需要 @小桥 的说明
    const other = await tryout('@小桥流水\u2005你好');
    assert.equal(other.matched, null);
    assert.equal(other.reply, null);
    assert.match(other.note, /@小桥/);
    assert.equal((await tryout('@小桥2 你好')).matched, null);
    assert.equal((await tryout('x@小桥 你好')).matched, null);
    const plain = await tryout('你好', '群友丁');
    assert.equal(plain.matched, null);
    assert.match(plain.note, /@小桥/);

    // 真正的 @小桥（微信 U+2005 分隔）→ 线上命中并入队回复（不带兜底）
    await inbound(ctx, account.id, groupMessage('@小桥\u2005你好'));
    const hit = await waitFor(async () => (await pending()).find((i: any) => i.content === '收到 群友甲'));
    assert.equal(hit.meta.ruleId, ask.id);
    assert.equal((await pending()).length, 1);

    // 试跑：同一消息命中同一规则并渲染一致回复
    const ok = await tryout('@小桥\u2005你好');
    assert.equal(ok.matched.id, ask.id);
    assert.equal(ok.reply, '收到 群友甲');

    // 左侧紧跟中文正文的提及（请@小桥 看下）同样是真实 @：线上入队、试跑命中
    await inbound(ctx, account.id, groupMessage('请@小桥 看下'));
    const inline = await waitFor(async () => (await pending()).find((i: any) => i.content === '收到，我看下'));
    assert.equal(inline.conversationId, 'room@chatroom');
    const inlineTry = await tryout('请@小桥 看下', '群友戊');
    assert.equal(inlineTry.matched.name, '请示');
    assert.equal(inlineTry.reply, '收到，我看下');
    // 但邮箱样式 x@小桥 不算提及（试跑给出未 @ 说明）
    const emailLike = await tryout('hello@小桥 看下');
    assert.equal(emailLike.matched, null);
    assert.match(emailLike.note, /@小桥/);
    assert.equal((await pending()).length, 2);

    // 句尾 @小桥 / 普通空格分隔的 @小桥 均能命中
    const tail = await tryout('欢迎 @小桥', '群友乙');
    assert.equal(tail.matched.name, '群欢迎');
    assert.equal(tail.reply, '欢迎 群友乙');
    const space = await tryout('@小桥 欢迎', '群友丙');
    assert.equal(space.matched.name, '群欢迎');
    assert.equal(space.reply, '欢迎 群友丙');
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 返工回归 7：相同内容照常入队且幂等键生效；禁用账号终态 cancelled
// ---------------------------------------------------------------------------

test('返工：同内容重复入队不再拦截，幂等键返回同一记录；禁用账号的待发任务变为 cancelled', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });

    const seed = await ctx.api('POST', '/api/messages/send', { accountId: account.id, conversationId: 'wxid_dup', text: '重复内容测试' });
    assert.equal(seed.statusCode, 202);

    const first = await ctx.api('POST', '/api/messages/send', {
      accountId: account.id,
      conversationId: 'wxid_dup',
      text: '重复内容测试',
      idempotencyKey: 'dup-key-1',
    });
    assert.equal(first.statusCode, 202, first.body);
    const firstOutboxId = first.json().outbox.id;
    assert.notEqual(firstOutboxId, seed.json().outbox.id);

    const second = await ctx.api('POST', '/api/messages/send', {
      accountId: account.id,
      conversationId: 'wxid_dup',
      text: '重复内容测试',
      idempotencyKey: 'dup-key-1',
    });
    assert.equal(second.statusCode, 202, second.body);
    assert.equal(second.json().outbox.id, firstOutboxId, '同一幂等键应返回同一条记录');

    const third = await ctx.api('POST', '/api/messages/send', {
      accountId: account.id,
      conversationId: 'wxid_dup',
      text: '重复内容测试',
    });
    assert.equal(third.statusCode, 202, third.body);
    assert.notEqual(third.json().outbox.id, firstOutboxId);

    // 禁用账号：已入队但未发送的任务在调度时作废为 cancelled
    const queued = await ctx.api('POST', '/api/messages/send', { accountId: account.id, conversationId: 'wxid_disable', text: '禁用前入队', idempotencyKey: 'disable-key' });
    assert.equal(queued.statusCode, 202);
    const jobId = queued.json().outbox.id;
    await ctx.api('POST', `/api/accounts/${account.id}/disable`);
    const disabledAcc = await ctx.api('GET', `/api/accounts/${account.id}`);
    assert.equal(disabledAcc.json().account.enabled, false);
    assert.equal(disabledAcc.json().account.status, 'offline');
    await tick(ctx);
    const job = await outboxOf(ctx, jobId);
    assert.equal(job.status, 'cancelled');
    assert.equal(job.decision, 'cancel');
    assert.equal(job.reason, 'account_disabled');
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 返工回归 8：Webhook 重试跨进程重启恢复
// ---------------------------------------------------------------------------

test('返工：Webhook pending 投递在进程关闭/重启后按持久化计划继续重试并送达', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'wxbridge-webhook-restart-'));
  const receiver = await WebhookReceiver.start();
  try {
    receiver.status = 500;
    const config = loadConfig(
      { WX_BRIDGE_DATA_DIR: dataDir, WX_BRIDGE_LOG_LEVEL: 'silent' },
      {
        dataDir,
        adminToken: ADMIN_TOKEN,
        logLevel: 'silent',
        enableMock: true,
        enableDevRoutes: true,
        isProduction: false,
        tickMs: 300,
        webhookRetryDelaysMs: [400, 400, 400],
        webhookTimeoutMs: 1500,
      },
    );
    const headers = { authorization: `Bearer ${ADMIN_TOKEN}` };
    const first = await buildApp({ config, startScheduler: false });
    let accountId = '';
    let hookId = '';
    let deliveryId = '';
    try {
      const createdAccount = await first.app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers,
        payload: { name: '小桥', adapter: 'mock', warmupStartedAt: null, profile: 'balanced' },
      });
      assert.equal(createdAccount.statusCode, 201, createdAccount.body);
      accountId = createdAccount.json().account.id;
      const createdHook = await first.app.inject({
        method: 'POST',
        url: '/api/webhooks',
        headers,
        payload: { url: receiver.url, events: ['message.inbound'] },
      });
      assert.equal(createdHook.statusCode, 201, createdHook.body);
      hookId = createdHook.json().webhook.id;

      const inb = await first.app.inject({
        method: 'POST',
        url: `/api/dev/accounts/${accountId}/inbound`,
        headers,
        payload: { conversationId: 'wxid_hook', senderId: 'wxid_hook', senderName: '小明', content: '跨重启投递' },
      });
      assert.equal(inb.statusCode, 200, inb.body);

      // 首次尝试失败 → attempts=1、仍为 pending、next_attempt_at 已持久化
      const pending = await waitFor(async () => {
        const res = await first.app.inject({ method: 'GET', url: `/api/webhooks/${hookId}/deliveries`, headers });
        const delivery = res.json().deliveries[0];
        return delivery && delivery.status === 'pending' && delivery.attempts >= 1 && delivery.nextAttemptAt ? delivery : null;
      }, 3000);
      deliveryId = pending.id;
      assert.equal(pending.lastStatusCode, 500);
      assert.ok(pending.nextAttemptAt > Date.now() - 1000);
      assert.equal(receiver.requests.length, pending.attempts);
    } finally {
      // 模拟进程关闭：内存定时器被清空，但 pending 记录与 next_attempt_at 留在 SQLite
      await first.app.close();
    }

    // 在重启前确认没有后台重试继续发生（第一个进程的定时器已清理）
    const attemptsAtClose = receiver.requests.length;
    await sleep(600);
    assert.equal(receiver.requests.length, attemptsAtClose, '关闭后不应再有旧进程的重试请求');

    receiver.status = 200;
    const second = await buildApp({ config, startScheduler: false });
    try {
      const delivered = await waitFor(async () => {
        const res = await second.app.inject({ method: 'GET', url: `/api/webhooks/${hookId}/deliveries`, headers });
        const delivery = res.json().deliveries[0];
        return delivery?.status === 'delivered' ? delivery : null;
      }, 5000);
      assert.equal(delivered.id, deliveryId, '重启恢复应续投同一条投递记录');
      assert.equal(delivered.attempts, attemptsAtClose + 1);
      assert.equal(delivered.nextAttemptAt, null);
      assert.equal(delivered.lastStatusCode, 200);
      assert.equal(delivered.deliveredAt != null, true);

      // 接收端：重试总次数与 attempts 一致，且都属于同一条 delivery（at-least-once，不新建投递）
      assert.equal(receiver.requests.length, delivered.attempts);
      const deliveryHeaderSet = new Set(receiver.requests.map((r) => r.headers['x-wxbridge-delivery']));
      assert.deepEqual([...deliveryHeaderSet], [deliveryId]);
      assert.equal(receiver.requests.at(-1)?.json.data.message.content, '跨重启投递');

      const list = (await second.app.inject({ method: 'GET', url: `/api/webhooks/${hookId}/deliveries`, headers })).json().deliveries;
      assert.equal(list.length, 1);
    } finally {
      await second.app.close();
    }
  } finally {
    await receiver.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
