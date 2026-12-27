import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockAccount, createTestApp } from './helpers.js';

const DEFAULTS = {
  quietHours: { enabled: true, start: '23:00', end: '07:30' },
  requireMention: true,
};

test('保护设置：仅保留夜间免打扰与群聊 @，持久化且不影响内部节奏', async () => {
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
      requireMention: false,
    };
    const saved = await ctx.api('PUT', `/api/accounts/${account.id}/protections`, next);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().protections, next);
    assert.deepEqual(saved.json().defaults, DEFAULTS);

    const after = ctx.bridge.accounts.governorSnapshot(ctx.bridge.accounts.get(account.id)).limits;
    assert.equal(after.window.quietStart, '22:30');
    assert.equal(after.window.quietEnd, '06:45');
    assert.equal(after.group.requireMention, false);
    // 内部发送节奏/长度/重试等未暴露字段保持原值
    assert.deepEqual(after.global, before.global);
    assert.deepEqual(after.private, before.private);
    assert.deepEqual(after.proactive, before.proactive);
    assert.deepEqual(after.retry, before.retry);
    assert.equal(after.content.maxChars, before.content.maxChars);

    const reread = await ctx.api('GET', `/api/accounts/${account.id}/protections`);
    assert.deepEqual(reread.json().protections, next);

    // 关闭免打扰 → 写入相同起止；重新读取仍展示友好的默认时段
    const off = {
      quietHours: { enabled: false, start: '22:00', end: '06:00' },
      requireMention: true,
    };
    const disabled = await ctx.api('PUT', `/api/accounts/${account.id}/protections`, off);
    assert.equal(disabled.statusCode, 200, disabled.body);
    const offLimits = ctx.bridge.accounts.governorSnapshot(ctx.bridge.accounts.get(account.id)).limits;
    assert.equal(offLimits.window.quietStart, '00:00');
    assert.equal(offLimits.window.quietEnd, '00:00');
    assert.deepEqual(disabled.json().protections, {
      quietHours: { enabled: false, start: '23:00', end: '07:30' },
      requireMention: true,
    });
  } finally {
    await ctx.close();
  }
});

test('保护设置校验：非法时间/旧拦截字段/未知字段拒绝且不覆盖原设置', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const badBodies: unknown[] = [
      { ...DEFAULTS, quietHours: { enabled: true, start: '23:00', end: '23:00' } },
      { ...DEFAULTS, quietHours: { enabled: true, start: '25:00', end: '07:30' } },
      { ...DEFAULTS, duplicateGuard: { enabled: true, windowMinutes: 10 } },
      { ...DEFAULTS, broadcastGuard: { enabled: true, conversations: 5, windowMinutes: 10 } },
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

test('内容不再被重复/群发静态拦截：同文案可重复入队并发往多个会话', async () => {
  const ctx = await createTestApp();
  try {
    ctx.clock.set('2026-12-24T10:00:00+08:00');
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const enqueue = (conversationId: string, content: string) => ctx.bridge.outbox.enqueue({
      accountId: account.id, conversationId, content, kind: 'text', source: 'api',
    });

    const first = enqueue('wxid_guard_a', '相同内容');
    const second = enqueue('wxid_guard_a', '相同内容');
    assert.ok(first);
    assert.ok(second);
    assert.notEqual(first.id, second.id);
    for (let i = 0; i < 6; i += 1) assert.ok(enqueue(`wxid_broadcast_${i}`, '统一公告'));
    const pending = ctx.bridge.outbox.list({ accountId: account.id, status: 'pending', limit: 100 });
    assert.equal(pending.filter((item) => item.content === '统一公告').length, 6);
    assert.equal(pending.filter((item) => item.conversationId === 'wxid_guard_a').length, 2);
  } finally {
    await ctx.close();
  }
});
