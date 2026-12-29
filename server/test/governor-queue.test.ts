import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FakeNativeApi,
  HOUR,
  MINUTE,
  createMockAccount,
  createTestApp,
  enableAutoReplyConversations,
  inbound,
  listMessages,
  listOutbox,
  tick,
  waitFor,
  type TestApp,
} from './helpers.js';

async function createRule(ctx: TestApp, body: Record<string, unknown>) {
  const res = await ctx.api('POST', '/api/rules', body);
  assert.equal(res.statusCode, 201, res.body);
  return res.json().rule;
}

async function send(ctx: TestApp, conversationId: string, text: string) {
  return ctx.api('POST', '/api/messages/send', { conversationId, text });
}

async function outbox(ctx: TestApp, id: string) {
  return (await ctx.api('GET', `/api/outbox/${id}`)).json().outbox;
}

function customLimits(ctx: TestApp, mutate: (limits: any) => void): Record<string, unknown> {
  const limits = structuredClone(ctx.bridge.accounts.profileDefaults('cautious')) as any;
  mutate(limits);
  return limits;
}

test('拟人延迟：回复到 notBefore 才发送；过期回复过期而非补发', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'wxid_a', 'wxid_ttl');
    await createRule(ctx, { name: 'ping', matchType: 'exact', pattern: 'ping', replyText: 'pong', cooldownSec: 0, maxPerDay: 0 });
    await inbound(ctx, account.id, { conversationId: 'wxid_a', senderId: 'wxid_a', senderName: '小明', content: 'ping' });
    const queued = (await listOutbox(ctx, 'status=pending')).items;
    assert.equal(queued.length, 1);
    const job = queued[0];
    assert.equal(job.notBefore, ctx.clock.now() + 1200); // 800 + 45×4 = 980 → 下限 1200
    assert.equal(job.priority, 10);

    await tick(ctx);
    assert.equal((await outbox(ctx, job.id)).status, 'pending'); // 未到 notBefore，不参与调度
    ctx.clock.advance(1199);
    await tick(ctx);
    assert.equal((await outbox(ctx, job.id)).status, 'pending');
    ctx.clock.advance(1);
    await tick(ctx);
    const sent = await outbox(ctx, job.id);
    assert.equal(sent.status, 'sent');
    assert.equal(sent.reason, 'reply');

    // 新会话的新回复在有效期（300s）内未发送 → 过期
    ctx.clock.advance(1000);
    await inbound(ctx, account.id, { conversationId: 'wxid_ttl', senderId: 'wxid_ttl', senderName: '小刚', content: 'ping' });
    const ttlJob = (await listOutbox(ctx, 'status=pending')).items.find((i: any) => i.conversationId === 'wxid_ttl');
    assert.ok(ttlJob);
    ctx.clock.advance(300_000 + 1);
    await tick(ctx);
    const expired = await outbox(ctx, ttlJob.id);
    assert.equal(expired.status, 'expired');
    assert.equal(expired.reason, 'reply_ttl_expired');
    assert.equal((await listMessages(ctx, account.id, 'wxid_ttl')).filter((m) => m.direction === 'out').length, 0);
  } finally {
    await ctx.close();
  }
});

test('免打扰：夜间主动消息延迟到次日 07:30 发送', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T23:30:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const created = await send(ctx, 'wxid_night', '夜间主动消息');
    assert.equal(created.statusCode, 202);
    const id = created.json().outbox.id;
    await tick(ctx);
    let state = await outbox(ctx, id);
    assert.equal(state.status, 'pending');
    assert.equal(state.decision, 'defer');
    assert.equal(state.reason, 'quiet_hours');
    assert.equal(state.nextAttemptAt, Date.parse('2026-12-25T07:30:00+08:00'));

    ctx.clock.set(Date.parse('2026-12-25T07:29:59.999+08:00'));
    await tick(ctx);
    assert.equal((await outbox(ctx, id)).status, 'pending');
    ctx.clock.set(Date.parse('2026-12-25T07:30:00+08:00'));
    await tick(ctx);
    state = await outbox(ctx, id);
    assert.equal(state.status, 'sent');
    assert.equal(state.reason, 'proactive');
  } finally {
    await ctx.close();
  }
});

test('免打扰：深夜回复超过 TTL 直接过期；清晨回复延迟到 07:30 后仍可发送', async () => {
  const late = await createTestApp();
  try {
    late.clock.set('2026-12-24T23:29:30+08:00');
    const account = await createMockAccount(late, { profile: 'balanced' });
    enableAutoReplyConversations(late, account.id, 'wxid_night');
    await createRule(late, { name: '晚安', matchType: 'exact', pattern: '晚安', replyText: '晚安啦', cooldownSec: 0, maxPerDay: 0 });
    await inbound(late, account.id, { conversationId: 'wxid_night', senderId: 'wxid_night', senderName: '小明', content: '晚安' });
    const job = (await listOutbox(late, 'status=pending')).items[0];
    late.clock.advance(1300);
    await tick(late);
    const state = await outbox(late, job.id);
    assert.equal(state.status, 'expired');
    assert.equal(state.reason, 'quiet_hours_reply_expired');
  } finally {
    await late.close();
  }

  const early = await createTestApp();
  try {
    early.clock.set('2026-12-25T07:25:00+08:00');
    const account = await createMockAccount(early, { profile: 'balanced' });
    enableAutoReplyConversations(early, account.id, 'wxid_early');
    await createRule(early, { name: '晚安', matchType: 'exact', pattern: '晚安', replyText: '早安', cooldownSec: 0, maxPerDay: 0 });
    await inbound(early, account.id, { conversationId: 'wxid_early', senderId: 'wxid_early', senderName: '小红', content: '晚安' });
    const job = (await listOutbox(early, 'status=pending')).items[0];
    early.clock.advance(1200);
    await tick(early);
    let state = await outbox(early, job.id);
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'quiet_hours');
    assert.equal(state.nextAttemptAt, Date.parse('2026-12-25T07:30:00+08:00'));
    early.clock.set(Date.parse('2026-12-25T07:30:00+08:00'));
    await tick(early);
    state = await outbox(early, job.id);
    assert.equal(state.status, 'sent');
    assert.equal(state.reason, 'reply');
  } finally {
    await early.close();
  }
});

test('养号爬坡：新账号额度按系数缩放并随时间逐日放开；Governor API 与额度快照', async () => {
  const ctx = await createTestApp();
  try {
    const start = ctx.clock.now();
    const account = await createMockAccount(ctx, { profile: 'cautious', warmupStartedAt: start });
    let governor = (await ctx.api('GET', `/api/accounts/${account.id}/governor`)).json().governor;
    assert.deepEqual(governor.warmup, { active: true, day: 1, days: 5, factor: 0.2 });
    assert.deepEqual(governor.usage.caps, { minute: 5, hour: 8, day: 24, proactiveDay: 10 });
    assert.equal(governor.limits.global.perHour, 40);

    // 养号当天私聊小时额度：6 × 0.2 = 1.2 → 1
    const first = await send(ctx, 'wxid_w', '养号测试 第一条');
    assert.equal(first.statusCode, 202);
    await tick(ctx);
    assert.equal((await outbox(ctx, first.json().outbox.id)).status, 'sent');

    ctx.clock.advance(2500); // 先越过谨慎档案的全局最小间隔 2500ms
    const secondRes = await send(ctx, 'wxid_w', '养号测试 第二条');
    assert.equal(secondRes.statusCode, 202);
    await tick(ctx);
    const second = await outbox(ctx, secondRes.json().outbox.id);
    assert.equal(second.decision, 'defer');
    assert.equal(second.reason, 'conversation_hour_limit');

    // usage 快照
    governor = (await ctx.api('GET', `/api/accounts/${account.id}/governor`)).json().governor;
    assert.equal(governor.usage.minute, 1);
    assert.equal(governor.usage.hour, 1);
    assert.equal(governor.usage.day, 1);
    assert.equal(governor.usage.proactiveDay, 1);

    // 一小时后额度释放（主动消息没有回复 TTL，正常发出）
    ctx.clock.advance(HOUR);
    await tick(ctx);
    const released = await outbox(ctx, second.id);
    assert.equal(released.status, 'sent');
    assert.equal(released.reason, 'proactive');
  } finally {
    await ctx.close();
  }

  const phases = await createTestApp();
  try {
    const start = phases.clock.now();
    const account = await createMockAccount(phases, { profile: 'cautious', warmupStartedAt: start });
    const capAt = async (offsetMs: number) => {
      phases.clock.set(start + offsetMs);
      const governor = (await phases.api('GET', `/api/accounts/${account.id}/governor`)).json().governor;
      return { warmup: governor.warmup, caps: governor.usage.caps };
    };
    assert.deepEqual(await capAt(86_400_000 + 1000), { warmup: { active: true, day: 2, days: 5, factor: 0.4 }, caps: { minute: 5, hour: 16, day: 48, proactiveDay: 20 } });
    assert.deepEqual((await capAt(2 * 86_400_000 + 1000)).warmup, { active: true, day: 3, days: 5, factor: 0.6 });
    assert.deepEqual((await capAt(3 * 86_400_000 + 1000)).warmup.factor, 0.8);
    assert.deepEqual((await capAt(4 * 86_400_000 + 1000)).warmup.factor, 1);
    assert.deepEqual(await capAt(5 * 86_400_000 + 1000), { warmup: { active: false, day: 6, days: 5, factor: 1 }, caps: { minute: 5, hour: 40, day: 120, proactiveDay: 50 } });

    // Governor 切换档案与自定义覆盖
    const toBalanced = await phases.api('PUT', `/api/accounts/${account.id}/governor`, { profile: 'balanced' });
    assert.equal(toBalanced.statusCode, 200);
    assert.equal(toBalanced.json().governor.limits.global.perMinute, 10);
    assert.equal(toBalanced.json().governor.warmup.factor, 1);
    const limits = customLimits(phases, (l) => {
      l.global.perMinute = 3;
      l.global.perDay = 7;
      l.private.minIntervalMs = 1234;
    });
    const toCustom = await phases.api('PUT', `/api/accounts/${account.id}/governor`, { profile: 'custom', limits });
    assert.equal(toCustom.statusCode, 200);
    assert.equal(toCustom.json().governor.limits.global.perMinute, 3);
    assert.equal(toCustom.json().governor.limits.global.perDay, 7);
    assert.equal(toCustom.json().governor.limits.private.minIntervalMs, 1234);
    assert.equal((await phases.api('GET', '/api/accounts')).json().accounts[0].profile, 'custom');

    assert.equal((await phases.api('PUT', `/api/accounts/${account.id}/governor`, { profile: 'custom' })).statusCode, 422);
    const negative = customLimits(phases, (l) => { l.global.perMinute = -1; });
    assert.equal((await phases.api('PUT', `/api/accounts/${account.id}/governor`, { profile: 'custom', limits: negative })).statusCode, 422);
    assert.equal((await phases.api('PUT', `/api/accounts/${account.id}/governor`, { profile: 'nope' })).statusCode, 422);

    // 手动暂停产生审计事件
    await phases.api('POST', `/api/accounts/${account.id}/pause`);
    const events = (await phases.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
    assert.ok(events.some((e: any) => e.type === 'manual_paused'));
  } finally {
    await phases.close();
  }
});

test('自定义档案：主动消息日限额命中后延迟 24 小时，回复不受主动限额约束', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const limits = customLimits(ctx, (l) => {
      l.global.perMinute = 50;
      l.global.perHour = 100;
      l.global.perDay = 100;
      l.global.minGapMs = 0;
      l.global.jitterMs = 0;
      l.private.perHour = 50;
      l.private.perDay = 50;
      l.private.minIntervalMs = 0;
      l.private.replyMinIntervalMs = 0;
      l.group.perHour = 50;
      l.group.perDay = 50;
      l.group.minIntervalMs = 0;
      l.group.replyMinIntervalMs = 0;
      l.proactive.perDay = 1;
      l.warmup.days = 0;
    });
    const put = await ctx.api('PUT', `/api/accounts/${account.id}/governor`, { profile: 'custom', limits });
    assert.equal(put.statusCode, 200, put.body);

    const first = await send(ctx, 'wxid_p1', '主动公告一');
    assert.equal(first.statusCode, 202);
    await tick(ctx);
    assert.equal((await outbox(ctx, first.json().outbox.id)).status, 'sent');

    const second = await send(ctx, 'wxid_p2', '主动公告二');
    assert.equal(second.statusCode, 202);
    await tick(ctx);
    let state = await outbox(ctx, second.json().outbox.id);
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'proactive_day_limit');
    assert.equal(state.nextAttemptAt, ctx.clock.now() + 86_400_000);

    // 额度窗口滑出后发送
    ctx.clock.advance(86_400_000);
    await tick(ctx);
    assert.equal((await outbox(ctx, second.json().outbox.id)).status, 'sent');
  } finally {
    await ctx.close();
  }
});

test('风控熔断：risk 错误触发暂停，1h→4h→16h→24h 升级，自动恢复后重试发送；7 天无风控重置等级', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    // 关闭免打扰窗口，使跨 16h/24h 的恢复时刻只受风控暂停约束
    const limits = customLimits(ctx, (l) => {
      Object.assign(l.global, ctx.bridge.accounts.profileDefaults('balanced').global);
      Object.assign(l.private, ctx.bridge.accounts.profileDefaults('balanced').private);
      Object.assign(l.group, ctx.bridge.accounts.profileDefaults('balanced').group);
      Object.assign(l.proactive, ctx.bridge.accounts.profileDefaults('balanced').proactive);
      l.window.quietStart = '00:00';
      l.window.quietEnd = '00:00';
    });
    limits.profile = undefined;
    delete (limits as any).profile;
    const put = await ctx.api('PUT', `/api/accounts/${account.id}/governor`, { profile: 'custom', limits });
    assert.equal(put.statusCode, 200, put.body);
    const trigger = async (label: string, conversationId: string) => {
      const res = await send(ctx, conversationId, label);
      assert.equal(res.statusCode, 202, res.body);
      ctx.bridge.mock.setFaults(account.id, ['risk']);
      await tick(ctx);
      return res.json().outbox.id;
    };

    // 第 1 次：1h
    const job1 = await trigger('风控测试 1', 'wxid_r1');
    let acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.status, 'risk_paused');
    assert.equal(acc.riskStrikes, 1);
    assert.equal(acc.riskReason, 'rate_limited');
    assert.equal(acc.riskUntil, ctx.clock.now() + HOUR);
    let state = await outbox(ctx, job1);
    assert.equal(state.status, 'pending');
    assert.equal(state.decision, 'retry');
    assert.equal(state.reason, 'send_risk_paused');
    assert.equal(state.attempts, 1);
    assert.match(state.lastError, /risk/);
    assert.equal((await listMessages(ctx, account.id, 'wxid_r1')).length, 0);

    // 暂停期间（未到期）不会重试
    ctx.clock.advance(HOUR - 1);
    await tick(ctx);
    assert.equal((await ctx.api('GET', `/api/accounts/${account.id}`)).json().account.status, 'risk_paused');
    assert.equal((await outbox(ctx, job1)).attempts, 1);

    // 到期自动恢复并重试成功
    ctx.clock.advance(1);
    await tick(ctx);
    acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.status, 'online');
    assert.equal(acc.riskStrikes, 1);
    assert.equal(acc.riskReason, null);
    // 风控恢复后先进入 15 秒缓起步窗口，不立刻刷新发送
    assert.equal((await outbox(ctx, job1)).status, 'pending');
    assert.equal((await outbox(ctx, job1)).reason, 'global_pace');
    assert.ok(acc.paceUntil >= ctx.clock.now() + 15_000);
    let events = (await ctx.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
    assert.ok(events.some((e: any) => e.type === 'risk_triggered' && e.meta.strikes === 1));
    assert.ok(events.some((e: any) => e.type === 'auto_resumed'));
    ctx.clock.advance(15_000);
    await tick(ctx);
    assert.equal((await outbox(ctx, job1)).status, 'sent');

    // 第 2 次：4h
    ctx.clock.advance(2000);
    const job2 = await trigger('风控测试 2', 'wxid_r2');
    acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.riskStrikes, 2);
    assert.equal(acc.riskUntil, ctx.clock.now() + 4 * HOUR);
    assert.equal((await outbox(ctx, job2)).reason, 'send_risk_paused');

    // 人工提前恢复：不重置连续风控次数，等待中的任务被唤醒并发送
    const resumed = await ctx.api('POST', `/api/accounts/${account.id}/resume`);
    assert.equal(resumed.statusCode, 200);
    assert.equal(resumed.json().account.status, 'online');
    assert.equal(resumed.json().account.riskStrikes, 2);
    await tick(ctx);
    assert.equal((await outbox(ctx, job2)).status, 'pending');
    assert.equal((await outbox(ctx, job2)).reason, 'global_pace');
    ctx.clock.advance(15_000);
    await tick(ctx);
    assert.equal((await outbox(ctx, job2)).status, 'sent');
    events = (await ctx.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
    assert.ok(events.some((e: any) => e.type === 'manual_resumed'));

    // 第 3 次：16h
    ctx.clock.advance(2000);
    await trigger('风控测试 3', 'wxid_r3');
    acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.riskStrikes, 3);
    assert.equal(acc.riskUntil, ctx.clock.now() + 16 * HOUR);
    ctx.clock.advance(16 * HOUR);
    await tick(ctx);
    assert.equal((await ctx.api('GET', `/api/accounts/${account.id}`)).json().account.status, 'online');

    // 第 4 次：24h（上限）；先越过恢复缓起步窗口
    ctx.clock.advance(16_000);
    await trigger('风控测试 4', 'wxid_r4');
    acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.riskStrikes, 4);
    assert.equal(acc.riskUntil, ctx.clock.now() + 24 * HOUR);
    ctx.clock.advance(24 * HOUR);
    await tick(ctx);
    assert.equal((await ctx.api('GET', `/api/accounts/${account.id}`)).json().account.status, 'online');

    // 第 5 次仍在 7 天内：仍为 24h 上限；先越过恢复缓起步窗口
    ctx.clock.advance(16_000);
    await trigger('风控测试 5', 'wxid_r5');
    acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.riskStrikes, 5);
    assert.equal(acc.riskUntil, ctx.clock.now() + 24 * HOUR);

    // 冷却并恢复后，7 天无风控 → 等级重置
    ctx.clock.advance(24 * HOUR);
    await tick(ctx);
    assert.equal((await ctx.api('GET', `/api/accounts/${account.id}`)).json().account.status, 'online');
    ctx.clock.advance(7 * 86_400_000 + 1);
    await trigger('风控测试 6', 'wxid_r6');
    acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.riskStrikes, 1);
    assert.equal(acc.riskUntil, ctx.clock.now() + HOUR);
  } finally {
    await ctx.close();
  }
});

test('风控信号：适配器上报 verification_required 触发暂停；session_expired 仅置离线并等待重新上线', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    await ctx.bridge.mock.simulateRisk(account.id, { type: 'verification_required', message: '需要完成安全验证' });
    let acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.status, 'risk_paused');
    assert.equal(acc.riskReason, 'verification_required');
    assert.equal(acc.riskStrikes, 1);
    let events = (await ctx.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
    assert.equal(events[0].type, 'risk_triggered');
    assert.equal(events[0].message, '需要完成安全验证');

    // 会话失效：离线、不增加风控次数；适配器重新上线后自动恢复 online 并清除原因
    const second = await createMockAccount(ctx, { name: '小桥二号', profile: 'balanced' });
    await ctx.bridge.mock.simulateRisk(second.id, { type: 'session_expired', message: '登录态失效' });
    let acc2 = (await ctx.api('GET', `/api/accounts/${second.id}`)).json().account;
    assert.equal(acc2.status, 'offline');
    assert.equal(acc2.riskReason, 'session_expired');
    assert.equal(acc2.riskStrikes, 0);
    events = (await ctx.api('GET', `/api/accounts/${second.id}/risk-events`)).json().events;
    assert.equal(events[0].type, 'session_expired');

    ctx.bridge.mock.disconnect(second.id);
    await waitFor(async () => ctx.bridge.mock.isConnected(second.id) === false);
    ctx.bridge.mock.connect(second.id);
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${second.id}`)).json().account.status === 'online');
    acc2 = (await ctx.api('GET', `/api/accounts/${second.id}`)).json().account;
    assert.equal(acc2.riskReason, null);
  } finally {
    await ctx.close();
  }
});

test('失败分类：transient 指数退避重试至上限，invalid/unsupported 直接失败，offline 延迟重试', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });

    // transient ×3 → 最终 failed（退避 5s、10s）
    ctx.bridge.mock.setFaults(account.id, ['transient', 'transient', 'transient']);
    const created = await send(ctx, 'wxid_t', '瞬时失败测试');
    assert.equal(created.statusCode, 202);
    const id = created.json().outbox.id;
    const t0 = ctx.clock.now();
    await tick(ctx);
    let state = await outbox(ctx, id);
    assert.equal(state.status, 'pending');
    assert.equal(state.attempts, 1);
    assert.equal(state.reason, 'send_retry_transient');
    assert.equal(state.nextAttemptAt, t0 + 5000);

    await tick(ctx); // 未到期，不重复尝试
    assert.equal((await outbox(ctx, id)).attempts, 1);

    ctx.clock.advance(5000);
    await tick(ctx);
    state = await outbox(ctx, id);
    assert.equal(state.attempts, 2);
    assert.equal(state.nextAttemptAt, t0 + 5000 + 10_000);

    ctx.clock.advance(10_000);
    await tick(ctx);
    state = await outbox(ctx, id);
    assert.equal(state.status, 'failed');
    assert.equal(state.attempts, 3);
    assert.match(state.lastError, /transient/);
    assert.equal((await listMessages(ctx, account.id, 'wxid_t')).length, 0);
    assert.equal((await ctx.api('GET', `/api/outbox?status=failed`)).json().items.length, 1);

    // 人工重试：attempts 清零；invalid 直接失败不重试
    ctx.clock.advance(2000);
    const retried = await ctx.api('POST', `/api/outbox/${id}/retry`);
    assert.equal(retried.json().outbox.status, 'pending');
    assert.equal(retried.json().outbox.attempts, 0);
    assert.equal((await ctx.api('POST', `/api/outbox/${id}/retry`)).statusCode, 409); // 非 failed 不可重试
    ctx.bridge.mock.setFaults(account.id, ['invalid']);
    await tick(ctx);
    state = await outbox(ctx, id);
    assert.equal(state.status, 'failed');
    assert.equal(state.attempts, 1);
    assert.match(state.lastError, /invalid/);
    await ctx.api('POST', `/api/outbox/${id}/retry`);
    await tick(ctx);
    assert.equal((await outbox(ctx, id)).status, 'sent');

    // unsupported 直接失败
    ctx.clock.advance(2000);
    ctx.bridge.mock.setFaults(account.id, ['unsupported']);
    const unsupported = (await send(ctx, 'wxid_u', '不支持的类型')).json().outbox;
    await tick(ctx);
    state = await outbox(ctx, unsupported.id);
    assert.equal(state.status, 'failed');
    assert.equal(state.attempts, 1);
    assert.ok(!state.reason?.startsWith('send_retry'));

    // offline 故障 → 退避重试后成功
    ctx.clock.advance(2000);
    ctx.bridge.mock.setFaults(account.id, ['offline']);
    const offline = (await send(ctx, 'wxid_o', '离线暂时失败')).json().outbox;
    await tick(ctx);
    state = await outbox(ctx, offline.id);
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'send_retry_offline');
    assert.equal(state.nextAttemptAt, ctx.clock.now() + 5000);
    ctx.clock.advance(5000);
    await tick(ctx);
    assert.equal((await outbox(ctx, offline.id)).status, 'sent');
  } finally {
    await ctx.close();
  }
});


test('调度稳定性：瞬时失败抖动退避、暂停整批并在窗口结束后续发', async () => {
  const ctx = await createTestApp({ rng: () => 0.5 });
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const first = ctx.bridge.outbox.enqueue({ accountId: account.id, conversationId: 'wxid_jitter_a', content: '抖动退避一', kind: 'text', source: 'api', priority: 9 });
    const second = ctx.bridge.outbox.enqueue({ accountId: account.id, conversationId: 'wxid_jitter_b', content: '抖动退避二', kind: 'text', source: 'api', priority: 5 });
    ctx.bridge.mock.setFaults(account.id, ['transient']);
    await tick(ctx);
    const failedAt = ctx.clock.now();
    let state = await outbox(ctx, first.id);
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'send_retry_transient');
    assert.equal(state.attempts, 1);
    // 5000 基础退避 + 5000×0.5×0.5 正向抖动 = 6250；同一时刻第二会话不尝试发送
    assert.equal(state.nextAttemptAt, failedAt + 6250);
    assert.equal((await outbox(ctx, second.id)).attempts, 0);
    assert.equal((await outbox(ctx, second.id)).status, 'pending');
    assert.ok(ctx.bridge.accounts.get(account.id).paceUntil >= failedAt + 6250);

    ctx.clock.advance(6249);
    await tick(ctx);
    state = await outbox(ctx, second.id);
    assert.equal(state.attempts, 0);
    assert.equal(state.reason, 'global_pace');
    assert.equal(state.nextAttemptAt, failedAt + 6250);

    ctx.clock.advance(1);
    await tick(ctx);
    assert.equal((await outbox(ctx, first.id)).status, 'sent');
    assert.equal((await outbox(ctx, first.id)).attempts, 2);
    assert.equal((await outbox(ctx, second.id)).attempts, 0, '一轮只发送一条，下一条等待新的 tick 与节奏窗口');
    ctx.clock.advance(1400);
    await tick(ctx);
    assert.equal((await outbox(ctx, second.id)).status, 'sent');
  } finally {
    await ctx.close();
  }
});

test('调度稳定性：风控恢复后缓起步，随后按 1.5 倍安全节奏放慢发送', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    ctx.bridge.mock.setFaults(account.id, ['risk']);
    const job = ctx.bridge.outbox.enqueue({ accountId: account.id, conversationId: 'wxid_slow', content: '风控后放慢', kind: 'text', source: 'api' });
    await tick(ctx);
    assert.equal((await outbox(ctx, job.id)).status, 'pending');
    assert.equal((ctx.bridge.accounts.get(account.id)).status, 'risk_paused');
    ctx.clock.advance(HOUR);
    await tick(ctx);
    let acc = ctx.bridge.accounts.get(account.id);
    assert.equal(acc.status, 'online');
    assert.equal((await outbox(ctx, job.id)).reason, 'global_pace');
    assert.equal(acc.paceUntil, ctx.clock.now() + 15_000);
    ctx.clock.advance(15_000);
    await tick(ctx);
    const sent = await outbox(ctx, job.id);
    assert.equal(sent.status, 'sent');
    acc = ctx.bridge.accounts.get(account.id);
    // 命中过风控：基础 1000ms × 1.5 = 1500ms（测试 rng=0，无额外抖动）
    assert.equal(acc.paceUntil, sent.sentAt + 1500);
  } finally {
    await ctx.close();
  }
});

test('调度稳定性：重启时发送中任务延迟恢复、保留尝试次数和同幂等请求', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const job = ctx.bridge.outbox.enqueue({ accountId: account.id, conversationId: 'wxid_restart', content: '重启恢复测试', kind: 'text', source: 'api', idempotencyKey: 'restart-key-1' });
    const now = ctx.clock.now();
    assert.equal(ctx.bridge.outbox.markSending(job.id, now), true);
    assert.equal(ctx.bridge.outbox.resetStuckSending(now), 1);
    const recovered = ctx.bridge.outbox.get(job.id);
    assert.equal(recovered.status, 'pending');
    assert.equal(recovered.reason, 'recovered_after_restart');
    assert.equal(recovered.attempts, 1);
    assert.equal(recovered.nextAttemptAt, now + 2000);
    await tick(ctx);
    assert.equal((await outbox(ctx, job.id)).status, 'pending');
    ctx.clock.advance(2000);
    await tick(ctx);
    assert.equal((await outbox(ctx, job.id)).status, 'sent');
    assert.equal((await outbox(ctx, job.id)).idempotencyKey, 'restart-key-1');
  } finally {
    await ctx.close();
  }
});

test('返工：登出取消同时覆盖发送中任务，失败与重启恢复都不会重新排队', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const job = ctx.bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: 'wxid_logout_sending',
      content: '登出时正在发送的消息',
      source: 'api',
    });
    const now = ctx.clock.now();
    assert.equal(ctx.bridge.outbox.markSending(job.id, now), true);
    assert.equal(ctx.bridge.outbox.cancelPendingForAccount(account.id), 1);
    assert.equal((await outbox(ctx, job.id)).status, 'cancelled');
    assert.equal((await outbox(ctx, job.id)).reason, 'account_logged_out');

    // 在途发送失败只能保持取消，不能回到 pending 等待重登补发。
    ctx.bridge.outbox.markRetry(job.id, now + 1000, '发送中账号已登出', now + 5000, 'offline');
    assert.equal((await outbox(ctx, job.id)).status, 'cancelled');

    // 模拟崩溃重启：resetStuckSending 只恢复真正的 sending 任务。
    assert.equal(ctx.bridge.outbox.resetStuckSending(now + 1000), 0);
    ctx.bridge.outbox.wakeAccount(account.id, now + 5000);
    ctx.clock.advance(5000);
    await tick(ctx);
    assert.equal((await outbox(ctx, job.id)).status, 'cancelled');
    assert.equal((await listMessages(ctx, account.id, 'wxid_logout_sending')).length, 0);
  } finally {
    await ctx.close();
  }
});

test('发送重试流程：停用账号拒绝重试，恢复后重置时间并作为新任务发送', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const job = ctx.bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: 'wxid_retry_flow',
      content: '需要人工重试的消息',
      source: 'api',
    });
    const now = ctx.clock.now();
    assert.equal(ctx.bridge.outbox.markSending(job.id, now), true);
    ctx.bridge.outbox.markFailed(job.id, now, '上游暂时失败');
    await ctx.api('POST', `/api/accounts/${account.id}/disable`);
    const blocked = await ctx.api('POST', `/api/outbox/${job.id}/retry`);
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.json().error.code, 'account_disabled');
    assert.equal((await outbox(ctx, job.id)).status, 'failed');

    await ctx.api('POST', `/api/accounts/${account.id}/enable`);
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account.status === 'online');
    ctx.clock.advance(301_000);
    const retriedAt = ctx.clock.now();
    const retried = await ctx.api('POST', `/api/outbox/${job.id}/retry`);
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(retried.json().outbox.status, 'pending');
    assert.equal(retried.json().outbox.createdAt, retriedAt);
    assert.equal(retried.json().outbox.notBefore, retriedAt);
    await tick(ctx);
    assert.equal((await outbox(ctx, job.id)).status, 'sent');
  } finally {
    await ctx.close();
  }
});

test('风控恢复：离线账号自动与手动恢复都会写入至少 15 秒的 paceUntil', async () => {
  const ctx = await createTestApp();
  try {
    const auto = await createMockAccount(ctx, { profile: 'balanced' });
    await ctx.bridge.mock.simulateRisk(auto.id, { type: 'verification_required', message: '需要验证' });
    ctx.bridge.mock.disconnect(auto.id);
    await waitFor(() => ctx.bridge.accounts.get(auto.id).adapterOnline === false);
    ctx.clock.advance(HOUR);
    await tick(ctx);
    const autoAccount = await waitFor(async () => {
      const account = (await ctx.api('GET', `/api/accounts/${auto.id}`)).json().account;
      return account.status === 'offline' ? account : null;
    });
    assert.ok(autoAccount.paceUntil >= ctx.clock.now() + 15_000, `auto paceUntil=${autoAccount.paceUntil}`);

    const manual = await createMockAccount(ctx, { profile: 'balanced' });
    await ctx.bridge.mock.simulateRisk(manual.id, { type: 'verification_required', message: '需要验证' });
    ctx.bridge.mock.disconnect(manual.id);
    await waitFor(() => ctx.bridge.accounts.get(manual.id).adapterOnline === false);
    const resumed = await ctx.api('POST', `/api/accounts/${manual.id}/resume`);
    assert.equal(resumed.statusCode, 200, resumed.body);
    assert.equal(resumed.json().account.status, 'offline');
    const manualAccount = (await ctx.api('GET', `/api/accounts/${manual.id}`)).json().account;
    assert.equal(manualAccount.status, 'offline');
    assert.ok(manualAccount.paceUntil >= ctx.clock.now() + 15_000, `manual paceUntil=${manualAccount.paceUntil}`);
  } finally {
    await ctx.close();
  }
});

test('wakeAccount 不会让 not_before 在未来的任务提前发送', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const now = ctx.clock.now();
    const job = ctx.bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: 'wxid_not_before_future',
      content: '未来才允许发送',
      kind: 'text',
      source: 'api',
      notBefore: now + MINUTE,
    });
    ctx.bridge.outbox.markDeferred(job.id, 'defer', 'adapter_offline', now + 2 * MINUTE, now);
    ctx.bridge.outbox.wakeAccount(account.id, now);
    let state = ctx.bridge.outbox.get(job.id);
    assert.equal(state.notBefore, now + MINUTE);
    assert.equal(state.nextAttemptAt, now + MINUTE);

    await tick(ctx);
    assert.equal(ctx.bridge.outbox.get(job.id).status, 'pending');
    assert.equal(ctx.bridge.outbox.get(job.id).attempts, 0);
    ctx.clock.advance(MINUTE - 1);
    await tick(ctx);
    assert.equal(ctx.bridge.outbox.get(job.id).status, 'pending');
    assert.equal(ctx.bridge.outbox.get(job.id).attempts, 0);
    ctx.clock.advance(1);
    await tick(ctx);
    state = ctx.bridge.outbox.get(job.id);
    assert.equal(state.status, 'sent');
  } finally {
    await ctx.close();
  }
});

test('wakeAccount 只唤醒风控暂停与离线重试任务，不唤醒其他延迟原因', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const now = ctx.clock.now();
    const cases: Array<[string, boolean]> = [
      ['send_risk_paused', true],
      ['send_retry_offline', true],
      ['adapter_offline', true],
      ['account_paused', true],
      ['recovered_after_restart', false],
      ['quiet_hours', false],
      ['send_retry_transient', false],
    ];
    const jobs = new Map<string, string>();
    for (const [reason] of cases) {
      const job = ctx.bridge.outbox.enqueue({
        accountId: account.id,
        conversationId: `wxid_wake_${reason}`,
        content: `唤醒测试 ${reason}`,
        kind: 'text',
        source: 'api',
      });
      ctx.bridge.outbox.markDeferred(job.id, 'defer', reason, now + MINUTE, now);
      jobs.set(reason, job.id);
    }
    ctx.bridge.outbox.wakeAccount(account.id, now);
    for (const [reason, wakeable] of cases) {
      const state = ctx.bridge.outbox.get(jobs.get(reason)!);
      assert.equal(state.notBefore, now, reason);
      assert.equal(
        state.nextAttemptAt,
        wakeable ? now : now + MINUTE,
        `${reason} should ${wakeable ? '' : 'not '}be woken`,
      );
    }
  } finally {
    await ctx.close();
  }
});

async function setupNativeApiSendClock(ctx: TestApp) {
  const nativeApi = await FakeNativeApi.start();
  const created = await ctx.api('POST', '/api/accounts', {
    name: '调度时钟Native API',
    adapter: 'native-api',
    adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'sc-key' },
    profile: 'balanced',
    warmupStartedAt: null,
  });
  assert.equal(created.statusCode, 201, created.body);
  const accountId = created.json().account.id as string;
  await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
  return { nativeApi, accountId };
}

test('同一 tick：首个任务失败但耗时推进时钟后，第二个回复任务按新时刻过期而不发送', async () => {
  const ctx = await createTestApp();
  let nativeApi: FakeNativeApi | null = null;
  try {
    const setup = await setupNativeApiSendClock(ctx);
    nativeApi = setup.nativeApi;
    const { accountId } = setup;
    enableAutoReplyConversations(ctx, accountId, 'wxid_ttl_same_tick');
    await createRule(ctx, { name: '同 tick 回复', matchType: 'exact', pattern: 'ping', replyText: 'pong', cooldownSec: 0, maxPerDay: 0 });
    nativeApi.emit('message', {
      conversationId: 'wxid_ttl_same_tick',
      conversationName: '小明',
      conversationType: 'private',
      senderId: 'wxid_ttl_same_tick',
      senderName: '小明',
      kind: 'text',
      content: 'ping',
      externalId: 'ttl-same-tick-1',
    });
    const replyJob = await waitFor(async () => (await listOutbox(ctx, 'status=pending')).items
      .find((item: any) => item.conversationId === 'wxid_ttl_same_tick') ?? null);
    const first = ctx.bridge.outbox.enqueue({
      accountId,
      conversationId: 'wxid_first_same_tick',
      content: '先失败但耗时',
      kind: 'text',
      source: 'api',
      priority: 20,
    });
    ctx.clock.advance(replyJob.notBefore - ctx.clock.now());
    let sends = 0;
    nativeApi.sendHandler = () => {
      sends += 1;
      if (sends === 1) {
        ctx.clock.advance(301_000);
        return { status: 200, body: { ok: false, error: { code: 'invalid', message: '模拟耗时后失败' } } };
      }
      return { status: 200, body: { ok: true, messageId: 'sc_msg_1' } };
    };
    await tick(ctx);
    assert.equal((await outbox(ctx, first.id)).status, 'failed');
    const replyState = await outbox(ctx, replyJob.id);
    assert.equal(replyState.status, 'expired');
    assert.equal(replyState.reason, 'reply_ttl_expired');
    assert.equal(replyState.attempts, 0);
    assert.equal(sends, 1, '第二个任务不能按 tick 开始时的旧时间发出');
  } finally {
    await ctx.close();
    await nativeApi?.close();
  }
});

test('同一 tick：首个任务耗时推进到免打扰后，第二个任务延迟到次日 07:30', async () => {
  const ctx = await createTestApp();
  let nativeApi: FakeNativeApi | null = null;
  try {
    ctx.clock.set('2026-12-24T22:00:00+08:00');
    const setup = await setupNativeApiSendClock(ctx);
    nativeApi = setup.nativeApi;
    const { accountId } = setup;
    const first = ctx.bridge.outbox.enqueue({
      accountId,
      conversationId: 'wxid_quiet_first',
      content: '先失败但耗时',
      kind: 'text',
      source: 'api',
      priority: 20,
    });
    const second = ctx.bridge.outbox.enqueue({
      accountId,
      conversationId: 'wxid_quiet_second',
      content: '应进入免打扰延迟',
      kind: 'text',
      source: 'api',
      priority: 5,
    });
    let sends = 0;
    nativeApi.sendHandler = () => {
      sends += 1;
      if (sends === 1) {
        ctx.clock.advance(1.5 * HOUR);
        return { status: 200, body: { ok: false, error: { code: 'invalid', message: '模拟耗时后失败' } } };
      }
      return { status: 200, body: { ok: true, messageId: 'sc_msg_1' } };
    };
    await tick(ctx);
    assert.equal((await outbox(ctx, first.id)).status, 'failed');
    const secondState = await outbox(ctx, second.id);
    assert.equal(secondState.status, 'pending');
    assert.equal(secondState.reason, 'quiet_hours');
    assert.equal(secondState.nextAttemptAt, Date.parse('2026-12-25T07:30:00+08:00'));
    assert.equal(secondState.attempts, 0);
    assert.equal(sends, 1);
  } finally {
    await ctx.close();
    await nativeApi?.close();
  }
});

test('outbox 发送记账事务：recordOutbound 抛错时回滚消息与 markSent，任务保持 sending', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const job = ctx.bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: 'wxid_transaction_atomic',
      content: '事务原子性',
      source: 'api',
    });
    const now = ctx.clock.now();
    assert.equal(ctx.bridge.outbox.markSending(job.id, now), true);
    const accountRecord = ctx.bridge.accounts.get(account.id);
    const original = ctx.bridge.messages.recordOutbound.bind(ctx.bridge.messages);
    let partialInsert = false;
    ctx.bridge.messages.recordOutbound = ((...args: Parameters<typeof original>) => {
      partialInsert = true;
      original(...args);
      throw new Error('simulated recordOutbound failure');
    }) as typeof ctx.bridge.messages.recordOutbound;
    try {
      assert.throws(() => {
        ctx.bridge.outbox.transaction(() => {
          const message = ctx.bridge.messages.recordOutbound(accountRecord, {
            conversationId: job.conversationId,
            conversationType: 'private',
            conversationName: null,
            content: job.content,
            kind: job.kind,
            mediaPath: job.mediaPath,
            timestamp: now,
            role: 'user',
          });
          ctx.bridge.outbox.markSent(job.id, now, message.id, false);
        });
      }, /simulated recordOutbound failure/);
    } finally {
      ctx.bridge.messages.recordOutbound = original;
    }
    assert.equal(partialInsert, true);
    const rolledBack = ctx.bridge.outbox.get(job.id);
    assert.equal(rolledBack.status, 'sending');
    assert.equal(rolledBack.sentAt, null);
    assert.equal(rolledBack.messageId, null);
    assert.equal((await listMessages(ctx, account.id, 'wxid_transaction_atomic')).length, 0);

    // 正常事务提交路径仍然写入消息并将任务置为 sent。
    ctx.bridge.outbox.transaction(() => {
      const message = ctx.bridge.messages.recordOutbound(accountRecord, {
        conversationId: job.conversationId,
        conversationType: 'private',
        conversationName: null,
        content: job.content,
        kind: job.kind,
        mediaPath: job.mediaPath,
        timestamp: now,
        role: 'user',
      });
      ctx.bridge.outbox.markSent(job.id, now, message.id, false);
    });
    assert.equal(ctx.bridge.outbox.get(job.id).status, 'sent');
    assert.equal((await listMessages(ctx, account.id, 'wxid_transaction_atomic')).length, 1);
  } finally {
    await ctx.close();
  }
});
