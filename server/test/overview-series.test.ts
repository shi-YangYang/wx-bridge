import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockAccount, createTestApp } from './helpers.js';

test('概览 24 小时序列：按账号时区自然整点分桶，带 HH:00 标签并正确归入小时', async () => {
  const ctx = await createTestApp({ overrides: { timezone: 'Asia/Shanghai' } });
  try {
    const account = await createMockAccount(ctx);
    const now = ctx.clock.now();
    const inserted = ctx.bridge.messages.ingest(account.id, {
      conversationId: 'wxid_series_peer', conversationType: 'private', conversationName: '序列好友',
      senderId: 'wxid_series_peer', senderName: '序列好友', kind: 'text', content: '序列测试',
      externalId: 'series_in_1', timestamp: now - 2 * 3_600_000,
    });
    assert.equal(inserted.message.direction, 'in');
    const overview = await ctx.api('GET', `/api/accounts/${account.id}/overview`);
    assert.equal(overview.statusCode, 200, overview.body);
    const series = overview.json().series as Array<{ bucket: number; start: number; label: string; inbound: number; outbound: number }>;
    assert.equal(series.length, 24);
    assert.deepEqual(series.map((point) => point.bucket), Array.from({ length: 24 }, (_, index) => index));
    for (const point of series) assert.match(point.label, /^\d{2}:00$/);
    const lastLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hourCycle: 'h23' }).format(new Date(now));
    assert.equal(series[23].label, `${lastLabel.padStart(2, '0')}:00`);
    assert.equal(series[23].start % 3_600_000, 0);
    assert.equal(series.reduce((sum, point) => sum + point.inbound, 0), 1);
    const expectedBucket = Math.floor((inserted.message.createdAt - series[0].start) / 3_600_000);
    assert.equal(series[expectedBucket].inbound, 1);
  } finally {
    await ctx.close();
  }
});
