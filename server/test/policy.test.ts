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

test('账号状态：禁用取消任务，离线/暂停延迟；历史风控暂停状态不再产生冷却', () => {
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
  assert.equal(risk.action, 'send');
  assert.equal(risk.reason, 'reply');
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

test('发送不再受全局节奏、额度窗口、会话间隔与主动日限额约束', () => {
  const limits = getProfileLimits('cautious', TZ);
  limits.proactive.perDay = 0;
  const saturatedCounts: WindowCounts = {
    ...emptyCounts(),
    globalMinute: 99,
    globalHour: 99,
    globalDay: 999,
    proactiveDay: 999,
    conversationHour: 99,
    conversationDay: 999,
    oldestGlobalMinute: NOW - 1000,
    oldestGlobalHour: NOW - 1000,
    oldestGlobalDay: NOW - 1000,
    oldestProactiveDay: NOW - 1000,
    oldestConversationHour: NOW - 1000,
    oldestConversationDay: NOW - 1000,
  };
  const loaded = ctx({
    limits,
    warmupFactor: 0.2,
    paceUntil: NOW + 123_456,
    lastSentToConversationAt: NOW - 1,
    counts: saturatedCounts,
  });
  const reply = evaluateSend(job(), loaded);
  assert.equal(reply.action, 'send');
  assert.equal(reply.reason, 'reply');
  const proactive = evaluateSend(job(), { ...loaded, latestInboundAt: NOW - 200_000 });
  assert.equal(proactive.action, 'send');
  assert.equal(proactive.reason, 'proactive');
  const group = evaluateSend(job({ conversationType: 'group' }), loaded);
  assert.equal(group.action, 'send');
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
