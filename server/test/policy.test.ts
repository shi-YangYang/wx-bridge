import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildWindowCounts,
  computePaceUntil,
  computeTypingDelay,
  evaluateSend,
  type PolicyContext,
  type PolicyJob,
  type SentRecord,
  type WindowCounts,
} from '../src/governor/policy.js';
import { getProfileLimits } from '../src/governor/profiles.js';
import { quietWaitMs } from '../src/domain/time.js';

const TZ = 'Asia/Shanghai';
const NOW = Date.parse('2026-12-24T10:00:00+08:00'); // 10:00 非免打扰

function emptyCounts(): WindowCounts {
  return {
    globalMinute: 0,
    globalHour: 0,
    globalDay: 0,
    proactiveDay: 0,
    conversationHour: 0,
    conversationDay: 0,
    oldestGlobalMinute: null,
    oldestGlobalHour: null,
    oldestGlobalDay: null,
    oldestProactiveDay: null,
    oldestConversationHour: null,
    oldestConversationDay: null,
  };
}

function job(patch: Partial<PolicyJob> = {}): PolicyJob {
  return { createdAt: NOW, conversationId: 'wxid_alice', conversationType: 'private', ...patch };
}

function ctx(patch: Partial<PolicyContext> = {}): PolicyContext {
  return {
    limits: getProfileLimits('cautious', TZ),
    now: NOW,
    warmupFactor: 1,
    accountEnabled: true,
    accountStatus: 'online',
    riskUntil: null,
    paceUntil: 0,
    latestInboundAt: NOW - 10_000,
    lastSentToConversationAt: null,
    counts: emptyCounts(),
    ...patch,
  };
}

test('回复判定：回复窗口内为 reply，窗口外为 proactive', () => {
  const reply = evaluateSend(job(), ctx());
  assert.equal(reply.action, 'send');
  assert.equal(reply.reason, 'reply');
  assert.equal(reply.isReply, true);

  const proactive = evaluateSend(job(), ctx({ latestInboundAt: NOW - 200_000 }));
  assert.equal(proactive.action, 'send');
  assert.equal(proactive.reason, 'proactive');
  assert.equal(proactive.isReply, false);

  // 恰好在窗口边界上（>= createdAt - replyWindowMs）算回复
  const edge = evaluateSend(job(), ctx({ latestInboundAt: NOW - 120_000 }));
  assert.equal(edge.isReply, true);
});

test('账号状态：禁用取消任务，离线/暂停/风控暂停延迟且不拦截', () => {
  assert.deepEqual(
    (({ action, reason }) => ({ action, reason }))(evaluateSend(job(), ctx({ accountEnabled: false }))),
    { action: 'cancel', reason: 'account_disabled' },
  );
  const offline = evaluateSend(job(), ctx({ accountStatus: 'offline' }));
  assert.equal(offline.action, 'defer');
  assert.equal(offline.reason, 'adapter_offline');
  assert.equal(offline.until, NOW + 30_000);

  const paused = evaluateSend(job(), ctx({ accountStatus: 'paused' }));
  assert.equal(paused.reason, 'account_paused');
  assert.equal(paused.until, NOW + 60_000);

  const risk = evaluateSend(job(), ctx({ accountStatus: 'risk_paused', riskUntil: NOW + 3_600_000 }));
  assert.equal(risk.action, 'defer');
  assert.equal(risk.reason, 'risk_paused');
  assert.equal(risk.until, NOW + 3_600_000);
});

test('回复有效期：过期回复过期而不是补发；主动消息不受回复 TTL 限制', () => {
  const expired = evaluateSend(job({ createdAt: NOW - 300_001 }), ctx());
  assert.equal(expired.action, 'expire');
  assert.equal(expired.reason, 'reply_ttl_expired');

  const proactive = evaluateSend(
    job({ createdAt: NOW - 300_001 }),
    ctx({ latestInboundAt: NOW - 500_000 }),
  );
  assert.equal(proactive.action, 'send');
});

test('免打扰：主动消息延迟到时段结束；回复按 TTL 决定延迟或过期', () => {
  const lateNight = Date.parse('2026-12-24T23:30:00+08:00');
  const morning = Date.parse('2026-12-25T07:30:00+08:00');
  assert.equal(quietWaitMs(lateNight, '23:00', '07:30', TZ), morning - lateNight);

  const proactive = evaluateSend(
    job({ createdAt: lateNight }),
    ctx({ now: lateNight, latestInboundAt: null }),
  );
  assert.equal(proactive.action, 'defer');
  assert.equal(proactive.reason, 'quiet_hours');
  assert.equal(proactive.until, morning);

  // 23:29 收到的消息，回复到 07:30 已超过 300s TTL → 过期
  const replyExpired = evaluateSend(
    job({ createdAt: Date.parse('2026-12-24T23:29:00+08:00') }),
    ctx({ now: lateNight, latestInboundAt: Date.parse('2026-12-24T23:29:00+08:00') }),
  );
  assert.equal(replyExpired.action, 'expire');
  assert.equal(replyExpired.reason, 'quiet_hours_reply_expired');

  // 07:25 收到并在 07:25 入队的回复，等 5 分钟到 07:30，恰好不超过 TTL → 延迟而非过期
  const almostMorning = Date.parse('2026-12-25T07:25:00+08:00');
  const replyOk = evaluateSend(
    job({ createdAt: almostMorning }),
    ctx({ now: almostMorning, latestInboundAt: almostMorning }),
  );
  assert.equal(replyOk.action, 'defer');
  assert.equal(replyOk.reason, 'quiet_hours');
  assert.equal(replyOk.until, morning);

  // 白天不触发
  assert.equal(evaluateSend(job(), ctx()).reason, 'reply');
  // 起止相同视为未启用免打扰
  assert.equal(quietWaitMs(lateNight, '00:00', '00:00', TZ), 0);
});

test('全局节奏：paceUntil 未到则延迟到该时刻', () => {
  const out = evaluateSend(job(), ctx({ paceUntil: NOW + 1234 }));
  assert.equal(out.action, 'defer');
  assert.equal(out.reason, 'global_pace');
  assert.equal(out.until, NOW + 1234);
});

test('全局窗口限额：分钟/小时/日按最早发送时间释放，小时与日受养号系数缩放', () => {
  const minute = evaluateSend(job(), ctx({
    counts: { ...emptyCounts(), globalMinute: 5, oldestGlobalMinute: NOW - 20_000 },
  }));
  assert.equal(minute.reason, 'global_minute_limit');
  assert.equal(minute.until, NOW + 40_000);

  // 养号 0.2：小时额度 40 → 8
  const hour = evaluateSend(job(), ctx({
    warmupFactor: 0.2,
    counts: { ...emptyCounts(), globalHour: 8, oldestGlobalHour: NOW - 600_000 },
  }));
  assert.equal(hour.reason, 'global_hour_limit');
  assert.equal(hour.until, NOW - 600_000 + 3_600_000);

  // 未满 8 条不触发，进入会话判定；会话小时额度也缩放：6 → 1
  const underHour = evaluateSend(job(), ctx({
    warmupFactor: 0.2,
    counts: { ...emptyCounts(), globalHour: 7, conversationHour: 0 },
  }));
  assert.equal(underHour.action, 'send');

  // 日额度 120 → 24
  const day = evaluateSend(job(), ctx({
    warmupFactor: 0.2,
    counts: { ...emptyCounts(), globalDay: 24, oldestGlobalDay: NOW - 3_600_000 },
  }));
  assert.equal(day.reason, 'global_day_limit');
  assert.equal(day.until, NOW - 3_600_000 + 86_400_000);
});

test('会话窗口限额与最小间隔：回复用 replyMinIntervalMs，主动用 minIntervalMs', () => {
  const convHour = evaluateSend(job(), ctx({
    counts: { ...emptyCounts(), conversationHour: 6, oldestConversationHour: NOW - 100_000 },
  }));
  assert.equal(convHour.reason, 'conversation_hour_limit');
  assert.equal(convHour.until, NOW - 100_000 + 3_600_000);

  const convDay = evaluateSend(job(), ctx({
    counts: { ...emptyCounts(), conversationDay: 20, oldestConversationDay: NOW - 100_000 },
  }));
  assert.equal(convDay.reason, 'conversation_day_limit');
  assert.equal(convDay.until, NOW - 100_000 + 86_400_000);

  // 群聊使用 group 限额（4/时、15/日）
  const groupHour = evaluateSend(job({ conversationType: 'group' }), ctx({
    counts: { ...emptyCounts(), conversationHour: 4, oldestConversationHour: NOW - 1000 },
  }));
  assert.equal(groupHour.reason, 'conversation_hour_limit');

  const replyInterval = evaluateSend(job(), ctx({ lastSentToConversationAt: NOW - 2000 }));
  assert.equal(replyInterval.reason, 'conversation_min_interval');
  assert.equal(replyInterval.until, NOW - 2000 + 3000);

  const replyIntervalOk = evaluateSend(job(), ctx({ lastSentToConversationAt: NOW - 3000 }));
  assert.equal(replyIntervalOk.action, 'send');

  const proactiveInterval = evaluateSend(
    job(),
    ctx({ latestInboundAt: NOW - 200_000, lastSentToConversationAt: NOW - 5000 }),
  );
  assert.equal(proactiveInterval.reason, 'conversation_min_interval');
  assert.equal(proactiveInterval.until, NOW - 5000 + 25_000);
});

test('主动消息日限额：满额延迟，限额为 0 时拦截', () => {
  const proactiveCtx = { latestInboundAt: NOW - 200_000 } as const;
  const capped = evaluateSend(job(), ctx({
    ...proactiveCtx,
    counts: { ...emptyCounts(), proactiveDay: 50, oldestProactiveDay: NOW - 1000 },
  }));
  assert.equal(capped.reason, 'proactive_day_limit');
  assert.equal(capped.until, NOW - 1000 + 86_400_000);

  // 回复不受主动日限额约束（总额度另算，这里只验证 proactive 计数）
  const replyIgnoresProactive = evaluateSend(job(), ctx({
    counts: { ...emptyCounts(), proactiveDay: 50, oldestProactiveDay: NOW - 1000 },
  }));
  assert.equal(replyIgnoresProactive.action, 'send');

  const limits = getProfileLimits('cautious', TZ);
  limits.proactive.perDay = 0;
  const disabled = evaluateSend(job(), ctx({ ...proactiveCtx, limits, counts: emptyCounts() }));
  assert.equal(disabled.action, 'block');
  assert.equal(disabled.reason, 'proactive_disabled');
});

test('buildWindowCounts：只统计窗口内记录，并给出各窗口最早时间', () => {
  const records: SentRecord[] = [
    { conversationId: 'a', sentAt: NOW - 10_000, asReply: true }, // 分钟/小时/日
    { conversationId: 'a', sentAt: NOW - 120_000, asReply: false }, // 小时/日（主动）
    { conversationId: 'b', sentAt: NOW - 2 * 3_600_000, asReply: false }, // 日（主动）
    { conversationId: 'a', sentAt: NOW - 25 * 3_600_000, asReply: true }, // 超出 24h，不计
    { conversationId: 'a', sentAt: NOW + 5000, asReply: true }, // 未来时间忽略
  ];
  const counts = buildWindowCounts(records, NOW, 'a');
  assert.equal(counts.globalMinute, 1);
  assert.equal(counts.globalHour, 2);
  assert.equal(counts.globalDay, 3);
  assert.equal(counts.proactiveDay, 2);
  assert.equal(counts.conversationHour, 2);
  assert.equal(counts.conversationDay, 2);
  assert.equal(counts.oldestGlobalMinute, NOW - 10_000);
  assert.equal(counts.oldestGlobalHour, NOW - 120_000);
  assert.equal(counts.oldestGlobalDay, NOW - 2 * 3_600_000);
  assert.equal(counts.oldestProactiveDay, NOW - 2 * 3_600_000);
  assert.equal(counts.oldestConversationHour, NOW - 120_000);
  assert.equal(counts.oldestConversationDay, NOW - 120_000);
});

test('拟人打字延迟与发送后节奏：随字数增长、夹取边界并叠加上限内的抖动', () => {
  const limits = getProfileLimits('cautious', TZ);
  assert.equal(computeTypingDelay(limits, '好', () => 0), 1200); // 800 + 45 = 845 < 1200
  assert.equal(computeTypingDelay(limits, '你好'.repeat(10), () => 0), 1700); // 800 + 900
  assert.equal(computeTypingDelay(limits, '字'.repeat(200), () => 0), 5000); // 上限
  assert.equal(computeTypingDelay(limits, '你好'.repeat(10), () => 0.5), 1700 + 750);

  assert.equal(computePaceUntil(limits, NOW, () => 0), NOW + 2500);
  assert.equal(computePaceUntil(limits, NOW, () => 0.5), NOW + 2500 + 750);
});
