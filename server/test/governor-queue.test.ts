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

test('养号爬坡：额度快照按系数缩放并随时间放开，但不再触发发送冷却', async () => {
  const ctx = await createTestApp();
  try {
    const start = ctx.clock.now();
    const account = await createMockAccount(ctx, { profile: 'cautious', warmupStartedAt: start });
    let governor = (await ctx.api('GET', `/api/accounts/${account.id}/governor`)).json().governor;
    assert.deepEqual(governor.warmup, { active: true, day: 1, days: 5, factor: 0.2 });
    assert.deepEqual(governor.usage.caps, { minute: 5, hour: 8, day: 24, proactiveDay: 10 });
    assert.equal(governor.limits.global.perHour, 40);

    // 养号额度仍用于展示，但不再作为发送冷却：即使小时额度系数为 0.2 也连续发送
    const first = await send(ctx, 'wxid_w', '养号测试 第一条');
    assert.equal(first.statusCode, 202);
    await tick(ctx);
    assert.equal((await outbox(ctx, first.json().outbox.id)).status, 'sent');

    const secondRes = await send(ctx, 'wxid_w', '养号测试 第二条');
    assert.equal(secondRes.statusCode, 202);
    await tick(ctx);
    const second = await outbox(ctx, secondRes.json().outbox.id);
    assert.equal(second.status, 'sent');
    assert.equal(second.reason, 'proactive');

    // usage 快照
    governor = (await ctx.api('GET', `/api/accounts/${account.id}/governor`)).json().governor;
    assert.equal(governor.usage.minute, 2);
    assert.equal(governor.usage.hour, 2);
    assert.equal(governor.usage.day, 2);
    assert.equal(governor.usage.proactiveDay, 2);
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

test('自定义档案：主动消息日限额不再延迟发送', async () => {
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
    const state = await outbox(ctx, second.json().outbox.id);
    assert.equal(state.status, 'sent');
    assert.equal(state.reason, 'proactive');
  } finally {
    await ctx.close();
  }
});

test('risk 错误不再暂停账号：按普通失败退避重试，成功后不写入冷却节奏', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    ctx.bridge.mock.setFaults(account.id, ['risk']);
    const queued = await send(ctx, 'wxid_risk', '风控测试');
    assert.equal(queued.statusCode, 202);
    const id = queued.json().outbox.id;
    await tick(ctx);
    let acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.status, 'online');
    assert.equal(acc.riskStrikes, 0);
    assert.equal(acc.riskReason, null);
    assert.equal(acc.riskUntil, null);
    assert.equal(acc.paceUntil, 0);
    let state = await outbox(ctx, id);
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'send_retry_transient');
    assert.equal(state.attempts, 1);
    assert.equal(state.nextAttemptAt, ctx.clock.now() + 5000);
    const events = (await ctx.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
    assert.ok(events.some((e: any) => e.type === 'risk_signal'));
    ctx.clock.advance(5000);
    await tick(ctx);
    state = await outbox(ctx, id);
    assert.equal(state.status, 'sent');
    assert.equal(state.attempts, 2);
    acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.paceUntil, 0);
  } finally {
    await ctx.close();
  }
});

test('风控信号只记录审计不暂停账号；session_expired 仅置离线并等待重新上线', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    await ctx.bridge.mock.simulateRisk(account.id, { type: 'verification_required', message: '需要完成安全验证' });
    let acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.status, 'online');
    assert.equal(acc.riskReason, null);
    assert.equal(acc.riskStrikes, 0);
    let events = (await ctx.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
    assert.equal(events[0].type, 'risk_signal');
    assert.equal(events[0].meta.signalType, 'verification_required');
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


test('调度稳定性：瞬时失败只退避当前任务，不阻塞其他任务；成功后逐条串行继续', async () => {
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
    assert.equal(ctx.bridge.accounts.get(account.id).paceUntil, 0);

    ctx.clock.advance(6249);
    await tick(ctx);
    // 退避只作用于失败任务本身：其他队列任务无需等待其退避窗口
    assert.equal((await outbox(ctx, second.id)).status, 'sent');
    assert.equal((await outbox(ctx, second.id)).attempts, 1);
    assert.equal((await outbox(ctx, first.id)).attempts, 1);

    ctx.clock.advance(1);
    await tick(ctx);
    assert.equal((await outbox(ctx, first.id)).status, 'sent');
    assert.equal((await outbox(ctx, first.id)).attempts, 2);
    assert.equal(ctx.bridge.accounts.get(account.id).paceUntil, 0);
  } finally {
    await ctx.close();
  }
});

test('调度稳定性：risk 错误不暂停账号，仅按当前任务退避重试', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    ctx.bridge.mock.setFaults(account.id, ['risk']);
    const job = ctx.bridge.outbox.enqueue({ accountId: account.id, conversationId: 'wxid_slow', content: '风控后放慢', kind: 'text', source: 'api' });
    await tick(ctx);
    let state = await outbox(ctx, job.id);
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'send_retry_transient');
    assert.equal(state.attempts, 1);
    let acc = ctx.bridge.accounts.get(account.id);
    assert.equal(acc.status, 'online');
    assert.equal(acc.riskStrikes, 0);
    assert.equal(acc.paceUntil, 0);
    ctx.clock.advance(5000);
    await tick(ctx);
    const sent = await outbox(ctx, job.id);
    assert.equal(sent.status, 'sent');
    assert.equal(sent.attempts, 2);
    acc = ctx.bridge.accounts.get(account.id);
    assert.equal(acc.status, 'online');
    assert.equal(acc.paceUntil, 0);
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

test('历史风控暂停立即自动恢复，手动暂停恢复与发送都不再写入 paceUntil', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const legacyJob = ctx.bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: 'wxid_legacy_risk',
      content: '历史风控暂停遗留任务',
      kind: 'text',
      source: 'api',
    });
    const now = ctx.clock.now();
    ctx.bridge.db.prepare(`
      UPDATE accounts SET status = 'risk_paused', risk_until = ?, risk_reason = 'rate_limited',
             risk_strikes = 2, pace_until = ? WHERE id = ?
    `).run(now + HOUR, now + 12_345, account.id);
    await tick(ctx);
    let acc = ctx.bridge.accounts.get(account.id);
    assert.equal(acc.status, 'online');
    assert.equal(acc.riskUntil, null);
    assert.equal(acc.riskReason, null);
    assert.equal(acc.paceUntil, 0);
    assert.equal((await outbox(ctx, legacyJob.id)).status, 'sent');

    const queued = ctx.bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: 'wxid_manual_resume',
      content: '手动暂停后恢复任务',
      kind: 'text',
      source: 'api',
    });
    await ctx.api('POST', `/api/accounts/${account.id}/pause`);
    await tick(ctx);
    assert.equal((await outbox(ctx, queued.id)).status, 'pending');
    assert.equal((await outbox(ctx, queued.id)).reason, 'account_paused');
    const resumed = await ctx.api('POST', `/api/accounts/${account.id}/resume`);
    assert.equal(resumed.statusCode, 200, resumed.body);
    assert.equal(resumed.json().account.status, 'online');
    assert.equal(resumed.json().account.paceUntil, 0);
    await tick(ctx);
    acc = ctx.bridge.accounts.get(account.id);
    assert.equal(acc.paceUntil, 0);
    assert.equal((await outbox(ctx, queued.id)).status, 'sent');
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

test('发送队列：连续入队超过旧额度也不冷却，逐条串行发送且并发始终为 1', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    let active = 0;
    let maxActive = 0;
    const sent: string[] = [];
    const originalSend = ctx.bridge.mock.send.bind(ctx.bridge.mock);
    ctx.bridge.mock.send = async (target: any, conversationId: string, content: string, options?: any) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 15));
        sent.push(content);
        return await originalSend(target, conversationId, content, options);
      } finally {
        active -= 1;
      }
    };
    const jobs = [];
    for (let index = 0; index < 12; index += 1) {
      jobs.push(ctx.bridge.outbox.enqueue({
        accountId: account.id,
        conversationId: 'wxid_burst',
        content: `连续消息 ${index + 1}`,
        kind: 'text',
        source: 'api',
      }));
    }
    await Promise.all([tick(ctx), tick(ctx), tick(ctx)]);
    assert.equal(maxActive, 1);
    assert.deepEqual(sent, jobs.map((_, index) => `连续消息 ${index + 1}`));
    for (const job of jobs) {
      assert.equal(ctx.bridge.outbox.get(job.id).status, 'sent');
    }
    assert.equal(ctx.bridge.accounts.get(account.id).paceUntil, 0);
  } finally {
    await ctx.close();
  }
});
