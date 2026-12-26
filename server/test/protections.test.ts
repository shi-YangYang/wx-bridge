import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockAccount, createTestApp, tick } from './helpers.js';

const DEFAULTS = {
  quietHours: { enabled: true, start: '23:00', end: '07:30' },
  duplicateGuard: { enabled: true, windowMinutes: 10 },
  broadcastGuard: { enabled: true, conversations: 5, windowMinutes: 10 },
  requireMention: true,
};

test('保护设置：提供默认值、只更新保护字段并持久化，不影响内部节奏', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const before = ctx.bridge.accounts.governorSnapshot(ctx.bridge.accounts.get(account.id)).limits;

    const initial = await ctx.api('GET', `/api/accounts/${account.id}/protections`);
    assert.equal(initial.statusCode, 200, initial.body);
    assert.deepEqual(initial.json().protections, DEFAULTS);
    assert.deepEqual(initial.json().defaults, DEFAULTS);

    const next = {
      quietHours: { enabled: true, start: '22:30', end: '06:45' },
      duplicateGuard: { enabled: false, windowMinutes: 15 },
      broadcastGuard: { enabled: true, conversations: 3, windowMinutes: 30 },
      requireMention: false,
    };
    const saved = await ctx.api('PUT', `/api/accounts/${account.id}/protections`, next);
    assert.equal(saved.statusCode, 200, saved.body);
    // 关闭重复保护后不保留隐藏窗口，重新开启时回退到默认 10 分钟
    const expectedNext = { ...next, duplicateGuard: { enabled: false, windowMinutes: 10 } };
    assert.deepEqual(saved.json().protections, expectedNext);
    assert.deepEqual(saved.json().defaults, DEFAULTS);

    const after = ctx.bridge.accounts.governorSnapshot(ctx.bridge.accounts.get(account.id)).limits;
    assert.equal(after.window.quietStart, '22:30');
    assert.equal(after.window.quietEnd, '06:45');
    assert.equal(after.content.duplicateWindowMs, 0);
    assert.equal(after.content.broadcastWindowMs, 30 * 60_000);
    assert.equal(after.content.broadcastDistinctConversations, 3);
    assert.equal(after.group.requireMention, false);
    // 内部发送节奏/长度/重试等未暴露字段保持原值
    assert.deepEqual(after.global, before.global);
    assert.deepEqual(after.private, before.private);
    assert.deepEqual(after.proactive, before.proactive);
    assert.deepEqual(after.retry, before.retry);
    assert.equal(after.content.maxChars, before.content.maxChars);

    const reread = await ctx.api('GET', `/api/accounts/${account.id}/protections`);
    assert.deepEqual(reread.json().protections, expectedNext);

    // 关闭免打扰与群发/链接保护 → 写入 0 窗口/相同起止；重新读取仍展示友好的默认时段
    const off = {
      quietHours: { enabled: false, start: '22:00', end: '06:00' },
      duplicateGuard: { enabled: false, windowMinutes: 10 },
      broadcastGuard: { enabled: false, conversations: 4, windowMinutes: 10 },
      requireMention: true,
    };
    const disabled = await ctx.api('PUT', `/api/accounts/${account.id}/protections`, off);
    assert.equal(disabled.statusCode, 200, disabled.body);
    const offLimits = ctx.bridge.accounts.governorSnapshot(ctx.bridge.accounts.get(account.id)).limits;
    assert.equal(offLimits.window.quietStart, '00:00');
    assert.equal(offLimits.window.quietEnd, '00:00');
    assert.equal(offLimits.content.duplicateWindowMs, 0);
    assert.equal(offLimits.content.broadcastWindowMs, 0);
    assert.deepEqual(disabled.json().protections, {
      quietHours: { enabled: false, start: '23:00', end: '07:30' },
      duplicateGuard: { enabled: false, windowMinutes: 10 },
      broadcastGuard: { enabled: false, conversations: 4, windowMinutes: 10 },
      requireMention: true,
    });
  } finally {
    await ctx.close();
  }
});

test('保护设置校验：非法时间/窗口/阈值/未知字段拒绝且不覆盖原设置', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const badBodies: unknown[] = [
      { ...DEFAULTS, quietHours: { enabled: true, start: '23:00', end: '23:00' } },
      { ...DEFAULTS, quietHours: { enabled: true, start: '25:00', end: '07:30' } },
      { ...DEFAULTS, duplicateGuard: { enabled: true, windowMinutes: 0 } },
      { ...DEFAULTS, duplicateGuard: { enabled: true, windowMinutes: 1441 } },
      { ...DEFAULTS, broadcastGuard: { enabled: true, conversations: 1, windowMinutes: 10 } },
      { ...DEFAULTS, broadcastGuard: { enabled: true, conversations: 51, windowMinutes: 10 } },
      { ...DEFAULTS, unknownField: true },
      { quietHours: DEFAULTS.quietHours },
    ];
    for (const body of badBodies) {
      const res = await ctx.api('PUT', `/api/accounts/${account.id}/protections`, body as Record<string, unknown>);
      assert.equal(res.statusCode, 422, `${JSON.stringify(body)} -> ${res.statusCode} ${res.body}`);
    }
    const current = await ctx.api('GET', `/api/accounts/${account.id}/protections`);
    assert.deepEqual(current.json().protections, DEFAULTS);
    assert.equal((await ctx.api('GET', '/api/accounts/missing/protections')).statusCode, 404);
  } finally {
    await ctx.close();
  }
});

test('保护开关实际生效：关闭重复/群发保护放行，开启后拦截且不会绕过 outbox', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const enqueue = (conversationId: string, content: string) => ctx.bridge.outbox.enqueue({
      accountId: account.id, conversationId, content, kind: 'text', source: 'api',
    });

    const disabled = {
      quietHours: { enabled: false, start: '23:00', end: '07:30' },
      duplicateGuard: { enabled: false, windowMinutes: 10 },
      broadcastGuard: { enabled: false, conversations: 5, windowMinutes: 10 },
      requireMention: true,
    };
    const off = await ctx.api('PUT', `/api/accounts/${account.id}/protections`, disabled);
    assert.equal(off.statusCode, 200, off.body);
    assert.ok(enqueue('wxid_guard_a', '关闭保护后的重复内容'));
    assert.ok(enqueue('wxid_guard_a', '关闭保护后的重复内容'));
    for (let i = 0; i < 6; i += 1) assert.ok(enqueue(`wxid_guard_${i}`, '关闭保护后的群发内容'));

    const on = await ctx.api('PUT', `/api/accounts/${account.id}/protections`, DEFAULTS);
    assert.equal(on.statusCode, 200, on.body);
    assert.ok(enqueue('wxid_guard_b', '开启保护后的重复内容'));
    assert.throws(
      () => enqueue('wxid_guard_b', '开启保护后的重复内容'),
      (error: any) => error?.code === 'duplicate_content',
    );
    for (let i = 0; i < 5; i += 1) assert.ok(enqueue(`wxid_broadcast_${i}`, '开启保护后的群发文案'));
    assert.throws(
      () => enqueue('wxid_broadcast_5', '开启保护后的群发文案'),
      (error: any) => error?.code === 'broadcast_pattern',
    );
    // 入队失败不会产生发送记录，调度器未绕过 outbox
    await tick(ctx);
    assert.equal(ctx.bridge.messages.list({ accountId: account.id, conversationId: 'wxid_broadcast_5' }).filter((m) => m.direction === 'out').length, 0);
  } finally {
    await ctx.close();
  }
});
