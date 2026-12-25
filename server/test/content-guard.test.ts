import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractNormalizedUrls } from '../src/services/content-guard.js';
import { createMockAccount, createTestApp } from './helpers.js';

test('链接归一化：协议/主机大小写/尾部标点与根路径斜杠不影响比较', () => {
  assert.deepEqual(extractNormalizedUrls('看 https://Example.COM/promo/?id=1。 和 www.example.com'), [
    'example.com/promo?id=1',
    'example.com',
  ]);
  assert.deepEqual(extractNormalizedUrls('无链接 https://，以及 (https://example.com/a),'), ['example.com/a']);
  assert.deepEqual(extractNormalizedUrls('纯文本内容'), []);
  assert.deepEqual(extractNormalizedUrls('http://example.com/a/ 与 HTTPS://EXAMPLE.com/a'), ['example.com/a']);
});

test('静态守卫：同一链接换文案/换大小写发往第 6 个会话时拦截，不同链接不受影响', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const send = (conversationId: string, text: string) =>
      ctx.api('POST', '/api/messages/send', { accountId: account.id, conversationId, text });
    for (let i = 1; i <= 5; i += 1) {
      const res = await send(`wxid_link_${i}`, `本周活动通知 ${i}：https://example.com/promo?id=1`);
      assert.equal(res.statusCode, 202, `link ${i}: ${res.body}`);
    }
    const sixth = await send('wxid_link_6', '换个文案，链接还是它 HTTPS://EXAMPLE.COM/promo?id=1。');
    assert.equal(sixth.statusCode, 429);
    assert.equal(sixth.json().error.code, 'link_broadcast_pattern');
    assert.equal(sixth.json().error.details.distinctConversations, 5);
    assert.ok(sixth.json().error.details.outboxId);
    const blocked = (await ctx.api('GET', `/api/outbox/${sixth.json().error.details.outboxId}`)).json().outbox;
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.reason, 'link_broadcast_pattern');
    assert.equal(blocked.meta.guard.url, 'example.com/promo?id=1');

    const different = await send('wxid_link_6', '另一个链接：https://example.com/other?id=1');
    assert.equal(different.statusCode, 202, different.body);
    // 已被 blocked 的链接请求不计入扩散计数，因此再次发送链接到新会话仍被拦截
    const seventh = await send('wxid_link_7', 'https://example.com/promo?id=1');
    assert.equal(seventh.statusCode, 429);
    assert.equal(seventh.json().error.code, 'link_broadcast_pattern');
  } finally {
    await ctx.close();
  }
});
