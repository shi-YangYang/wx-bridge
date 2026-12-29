import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockAccount, createTestApp } from './helpers.js';

test('发送队列 API：服务端状态筛选与游标分页可完整访问旧记录', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      ctx.clock.advance(1000);
      const item = ctx.bridge.outbox.enqueue({
        accountId: account.id,
        conversationId: `wxid_page_${index}`,
        content: `分页消息 ${index}`,
        source: 'api',
      });
      ids.push(item.id);
    }
    await ctx.api('POST', `/api/outbox/${ids[0]}/cancel`);
    const now = ctx.clock.now();
    assert.equal(ctx.bridge.outbox.markSending(ids[1], now), true);
    ctx.bridge.outbox.markFailed(ids[1], now, '分页失败样本');

    const first = await ctx.api('GET', `/api/outbox?accountId=${account.id}&limit=2`);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().items.length, 2);
    assert.equal(first.json().items[0].content, '分页消息 4');
    assert.equal(first.json().hasMore, true);
    assert.ok(first.json().nextCursor);
    const cursor = first.json().nextCursor as { createdAt: number; id: string };

    const second = await ctx.api('GET', `/api/outbox?accountId=${account.id}&limit=2&beforeAt=${cursor.createdAt}&beforeId=${encodeURIComponent(cursor.id)}`);
    assert.equal(second.statusCode, 200, second.body);
    assert.deepEqual(second.json().items.map((item: any) => item.content), ['分页消息 2', '分页消息 1']);
    assert.equal(second.json().hasMore, true);
    const cursor2 = second.json().nextCursor as { createdAt: number; id: string };
    const third = await ctx.api('GET', `/api/outbox?accountId=${account.id}&limit=2&beforeAt=${cursor2.createdAt}&beforeId=${encodeURIComponent(cursor2.id)}`);
    assert.equal(third.statusCode, 200, third.body);
    assert.deepEqual(third.json().items.map((item: any) => item.content), ['分页消息 0']);
    assert.equal(third.json().hasMore, false);
    assert.equal(third.json().nextCursor, null);
    assert.equal(third.json().counts.pending, 3);
    assert.equal(third.json().counts.cancelled, 1);
    assert.equal(third.json().counts.failed, 1);

    const failedGroup = await ctx.api('GET', `/api/outbox?accountId=${account.id}&limit=20&statuses=failed,cancelled`);
    assert.equal(failedGroup.statusCode, 200, failedGroup.body);
    assert.deepEqual(new Set(failedGroup.json().items.map((item: any) => item.status)), new Set(['failed', 'cancelled']));
    assert.equal(failedGroup.json().items.length, 2);
    const byConversation = await ctx.api('GET', `/api/outbox?accountId=${account.id}&conversationId=wxid_page_4&limit=20`);
    assert.equal(byConversation.statusCode, 200, byConversation.body);
    assert.deepEqual(byConversation.json().items.map((item: any) => item.content), ['分页消息 4']);
    const invalidStatuses = await ctx.api('GET', `/api/outbox?accountId=${account.id}&statuses=pending,bogus`);
    assert.equal(invalidStatuses.statusCode, 400);
    const invalidCursor = await ctx.api('GET', `/api/outbox?accountId=${account.id}&beforeAt=abc&beforeId=x`);
    assert.equal(invalidCursor.statusCode, 400);
  } finally {
    await ctx.close();
  }
});
