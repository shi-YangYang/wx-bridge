import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { signWebhook } from '../src/services/webhooks.js';
import { sha256Hex } from '../src/services/tokens.js';
import {
  WebhookReceiver,
  createMockAccount,
  createTestApp,
  inbound,
  sleep,
  tick,
  waitFor,
} from './helpers.js';

test('Bot 令牌：明文仅返回一次、库内只存哈希、/api/v1 鉴权与发送查询', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const created = await ctx.api('POST', '/api/tokens', { name: 'n8n 机器人' });
    assert.equal(created.statusCode, 201);
    const { token, secret } = created.json();
    assert.match(secret, /^wxbr_[A-Za-z0-9_-]{20,}$/);
    assert.equal(token.prefix, secret.slice(0, 12));
    assert.equal(token.name, 'n8n 机器人');
    assert.equal('secret' in token, false);
    assert.equal('tokenHash' in token, false);

    const listed = await ctx.api('GET', '/api/tokens');
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.body.includes(secret), false);
    assert.equal(listed.body.includes('tokenHash'), false);
    const row = ctx.bridge.db.prepare('SELECT token_hash, prefix FROM api_tokens').get() as { token_hash: string; prefix: string };
    assert.equal(row.token_hash, sha256Hex(secret));
    assert.notEqual(row.token_hash, secret);

    const bot = (method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = {}) =>
      ctx.app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${secret}`, ...headers } });

    // 管理接口不接受 Bot 令牌
    assert.equal((await bot('GET', '/api/accounts')).statusCode, 401);
    assert.equal((await bot('GET', '/api/rules')).statusCode, 401);

    // Bot API
    const accounts = await bot('GET', '/api/v1/accounts');
    assert.equal(accounts.statusCode, 200);
    assert.deepEqual(accounts.json().accounts.map((a: any) => a.id), [account.id]);
    assert.equal(accounts.json().accounts[0].status, 'online');
    assert.equal('adapterConfig' in accounts.json().accounts[0], false);

    const sent = await bot('POST', '/api/v1/messages', { conversationId: 'wxid_bot', text: '来自外部机器人' });
    assert.equal(sent.statusCode, 202);
    const outbox = sent.json().outbox;
    assert.equal(outbox.source, 'api');
    assert.equal(outbox.status, 'pending');
    assert.equal(outbox.accountId, account.id);

    await tick(ctx);
    assert.equal((await bot('GET', `/api/v1/outbox/${outbox.id}`)).json().outbox.status, 'sent');

    // Idempotency-Key 请求头
    ctx.clock.advance(1000); // 越过 balanced 的全局最小间隔
    const idem1 = await bot('POST', '/api/v1/messages', { conversationId: 'wxid_idem', text: '幂等消息' }, { 'idempotency-key': 'bot-key-1' });
    const idem2 = await bot('POST', '/api/v1/messages', { conversationId: 'wxid_idem', text: '幂等消息' }, { 'idempotency-key': 'bot-key-1' });
    assert.equal(idem1.json().outbox.id, idem2.json().outbox.id);
    const messages = (await bot('GET', `/api/v1/messages?conversationId=wxid_bot`)).json().messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].direction, 'out');
    assert.equal(messages[0].content, '来自外部机器人');

    // since 过滤（严格大于）
    const createdAt = messages[0].createdAt;
    assert.equal((await bot('GET', `/api/v1/messages?conversationId=wxid_bot&since=${createdAt}`)).json().messages.length, 0);
    assert.equal((await bot('GET', `/api/v1/messages?conversationId=wxid_bot&since=${createdAt - 1}`)).json().messages.length, 1);

    // 令牌使用时间被记录
    const afterUse = (await ctx.api('GET', '/api/tokens')).json().tokens[0];
    assert.equal(typeof afterUse.lastUsedAt, 'number');

    // 无效令牌
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/v1/accounts', headers: { authorization: 'Bearer wxbr_invalid' } })).statusCode, 401);
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/v1/accounts', headers: { authorization: `Bearer ${secret}x` } })).statusCode, 401);
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/v1/accounts', headers: { authorization: 'Basic abc' } })).statusCode, 401);

    // 多账号时必须显式指定 accountId
    const second = await createMockAccount(ctx, { name: '小桥二号', profile: 'balanced' });
    const missingAccount = await bot('POST', '/api/v1/messages', { conversationId: 'wxid_no_account', text: '未指定账号' });
    assert.equal(missingAccount.statusCode, 400);
    assert.equal(missingAccount.json().error.code, 'account_required');
    const withAccount = await bot('POST', '/api/v1/messages', { accountId: second.id, conversationId: 'wxid_no_account', text: '指定账号' });
    assert.equal(withAccount.statusCode, 202);
    assert.equal(withAccount.json().outbox.accountId, second.id);

    // 删除令牌后立即失效
    assert.equal((await ctx.api('DELETE', `/api/tokens/${token.id}`)).statusCode, 200);
    assert.equal((await bot('GET', '/api/v1/accounts')).statusCode, 401);
    assert.equal((await ctx.api('DELETE', `/api/tokens/${token.id}`)).statusCode, 404);
  } finally {
    await ctx.close();
  }
});

test('Webhook：签名可验证、非 2xx 自动重试、投递记录持久化；风控事件订阅；禁用后不再投递', async () => {
  const ctx = await createTestApp({ overrides: { webhookRetryDelaysMs: [15, 30, 60] } });
  const receiver = await WebhookReceiver.start();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const created = await ctx.api('POST', '/api/webhooks', { url: receiver.url, events: ['message.inbound'] });
    assert.equal(created.statusCode, 201, created.body);
    const hook = created.json().webhook;
    assert.match(hook.secret, /^whsec_/);
    assert.deepEqual(hook.events, ['message.inbound']);

    // 首次投递返回 500 → 自动重试 → 改为 200 后成功
    receiver.status = 500;
    await inbound(ctx, account.id, { conversationId: 'wxid_hook', senderId: 'wxid_hook', senderName: '小明', content: '触发 Webhook' });
    await waitFor(() => receiver.requests.length >= 1);
    receiver.status = 200;
    await waitFor(async () => {
      const deliveries = (await ctx.api('GET', `/api/webhooks/${hook.id}/deliveries`)).json().deliveries;
      return deliveries[0]?.status === 'delivered';
    });

    assert.equal(receiver.requests.length, 2);
    const [failedAttempt, okAttempt] = receiver.requests;
    for (const req of receiver.requests) {
      const timestamp = String(req.headers['x-wxbridge-timestamp']);
      const expected = signWebhook(hook.secret, timestamp, req.rawBody);
      assert.equal(req.headers['x-wxbridge-signature'], expected);
      // 独立用 createHmac 重算，确保文档中的签名公式一致
      const manual = `sha256=${createHmac('sha256', hook.secret).update(`${timestamp}.${req.rawBody}`).digest('hex')}`;
      assert.equal(expected, manual);
      assert.equal(req.headers['x-wxbridge-event'], 'message.inbound');
      assert.equal(req.json.event, 'message.inbound');
      assert.equal(req.json.data.accountId, account.id);
      assert.equal(req.json.data.message.content, '触发 Webhook');
      assert.equal(req.headers['x-wxbridge-delivery'], failedAttempt.headers['x-wxbridge-delivery']);
    }
    const deliveries = (await ctx.api('GET', `/api/webhooks/${hook.id}/deliveries`)).json().deliveries;
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].status, 'delivered');
    assert.equal(deliveries[0].attempts, 2);
    assert.equal(deliveries[0].lastStatusCode, 200);
    assert.equal(deliveries[0].payload.event, 'message.inbound');
    assert.equal(okAttempt.headers['x-wxbridge-delivery'], deliveries[0].id);

    // 风控事件订阅
    const riskHook = (await ctx.api('POST', '/api/webhooks', { url: receiver.url, events: ['risk.triggered'] })).json().webhook;
    const beforeRisk = receiver.requests.length;
    await ctx.bridge.mock.simulateRisk(account.id, { type: 'rate_limited', message: '模拟频率限制' });
    await waitFor(() => receiver.requests.length > beforeRisk);
    const riskRequest = receiver.requests[receiver.requests.length - 1];
    assert.equal(riskRequest.json.event, 'risk.triggered');
    assert.equal(riskRequest.json.data.signalType, 'rate_limited');
    assert.equal(riskRequest.headers['x-wxbridge-signature'], signWebhook(riskHook.secret, String(riskRequest.headers['x-wxbridge-timestamp']), riskRequest.rawBody));
    await waitFor(async () => {
      const list = (await ctx.api('GET', `/api/webhooks/${riskHook.id}/deliveries`)).json().deliveries;
      return list[0]?.status === 'delivered';
    });

    // 禁用后不再投递（账号已风控暂停，但入站消息仍会入库并触发 message.inbound）
    assert.equal((await ctx.api('PATCH', `/api/webhooks/${hook.id}`, { enabled: false })).json().webhook.enabled, false);
    const countBefore = receiver.requests.length;
    await inbound(ctx, account.id, { conversationId: 'wxid_hook_2', senderId: 'wxid_hook_2', senderName: '小红', content: '禁用后不投递' });
    await sleep(80);
    assert.equal(receiver.requests.length, countBefore);

    // 校验
    assert.equal((await ctx.api('POST', '/api/webhooks', { url: 'ftp://example.com/hook' })).statusCode, 422);
    assert.equal((await ctx.api('POST', '/api/webhooks', { url: receiver.url, events: ['bad.event'] })).statusCode, 422);
    assert.equal((await ctx.api('PATCH', `/api/webhooks/${riskHook.id}`, {})).statusCode, 422);

    // 删除
    assert.equal((await ctx.api('DELETE', `/api/webhooks/${hook.id}`)).statusCode, 200);
    assert.equal((await ctx.api('GET', `/api/webhooks/${hook.id}/deliveries`)).statusCode, 404);
  } finally {
    await receiver.close();
    await ctx.close();
  }
});

test('Webhook：全部重试失败后标记 failed，最多 1 次首次 + 3 次重试', async () => {
  const ctx = await createTestApp({ overrides: { webhookRetryDelaysMs: [10, 20, 30] } });
  const receiver = await WebhookReceiver.start();
  try {
    receiver.status = 500;
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const hook = (await ctx.api('POST', '/api/webhooks', { url: receiver.url })).json().webhook;
    assert.deepEqual(hook.events, ['message.inbound']); // 默认订阅
    await inbound(ctx, account.id, { conversationId: 'wxid_fail_hook', senderId: 'wxid_fail_hook', senderName: '小明', content: '全部失败' });
    const failed = await waitFor(async () => {
      const deliveries = (await ctx.api('GET', `/api/webhooks/${hook.id}/deliveries`)).json().deliveries;
      return deliveries[0]?.status === 'failed' ? deliveries[0] : null;
    }, 3000);
    assert.equal(failed.attempts, 4);
    assert.equal(receiver.requests.length, 4);
    assert.equal(failed.lastStatusCode, 500);
    assert.equal(failed.lastError, 'HTTP 500');
    assert.equal(failed.deliveredAt, null);
  } finally {
    await receiver.close();
    await ctx.close();
  }
});
