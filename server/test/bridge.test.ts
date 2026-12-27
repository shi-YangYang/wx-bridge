import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MINUTE, createMockAccount, createTestApp, inbound, listMessages, listOutbox, tick, waitFor } from './helpers.js';

test('端到端：外发经队列 → 节奏延迟 → 发送成功并记录消息', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const t0 = ctx.clock.now();

    const sent = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_alice', text: '  你好，wx-bridge  ' });
    assert.equal(sent.statusCode, 202);
    const item = sent.json().outbox;
    assert.equal(item.status, 'pending');
    assert.equal(item.content, '你好，wx-bridge');
    assert.equal(item.source, 'dashboard');
    assert.equal(item.notBefore, t0);
    assert.equal(item.attempts, 0);

    await tick(ctx);
    const after = (await ctx.api('GET', `/api/outbox/${item.id}`)).json().outbox;
    assert.equal(after.status, 'sent');
    assert.equal(after.attempts, 1);
    assert.equal(after.sentAt, t0);
    assert.equal(after.reason, 'proactive');
    assert.ok(after.messageId);

    const messages = await listMessages(ctx, account.id, 'wxid_alice');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].direction, 'out');
    assert.equal(messages[0].content, '你好，wx-bridge');
    assert.equal(messages[0].id, after.messageId);

    const stored = ctx.bridge.accounts.get(account.id);
    assert.equal(stored.paceUntil, t0 + 1000); // balanced: minGap 1000ms + jitter(0)

    // 立即再发往另一会话 → 被全局节奏推迟，而不是直接发送
    const second = (await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_bob', text: '第二条消息' })).json().outbox;
    await tick(ctx);
    let deferred = (await ctx.api('GET', `/api/outbox/${second.id}`)).json().outbox;
    assert.equal(deferred.status, 'pending');
    assert.equal(deferred.decision, 'defer');
    assert.equal(deferred.reason, 'global_pace');
    assert.equal(deferred.nextAttemptAt, t0 + 1000);

    ctx.clock.advance(999);
    await tick(ctx);
    deferred = (await ctx.api('GET', `/api/outbox/${second.id}`)).json().outbox;
    assert.equal(deferred.status, 'pending');

    ctx.clock.advance(1);
    await tick(ctx);
    deferred = (await ctx.api('GET', `/api/outbox/${second.id}`)).json().outbox;
    assert.equal(deferred.status, 'sent');
    assert.equal(deferred.sentAt, t0 + 1000);
  } finally {
    await ctx.close();
  }
});

test('端到端：幂等键生效，相同内容可再次排队并可发往多个会话', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });

    const first = await ctx.api('POST', '/api/v1/messages', { accountId: account.id, conversationId: 'wxid_idem', text: '幂等消息', idempotencyKey: 'key-1' });
    assert.equal(first.statusCode, 202);
    const again = await ctx.api('POST', '/api/v1/messages', { accountId: account.id, conversationId: 'wxid_idem', text: '幂等消息', idempotencyKey: 'key-1' });
    assert.equal(again.statusCode, 202);
    assert.equal(again.json().outbox.id, first.json().outbox.id);
    // 通过请求头传递幂等键同样生效
    const viaHeader = await ctx.api('POST', '/api/v1/messages', { accountId: account.id, conversationId: 'wxid_idem', text: '幂等消息 header' }, { 'idempotency-key': 'key-2' });
    const viaHeaderAgain = await ctx.api('POST', '/api/v1/messages', { accountId: account.id, conversationId: 'wxid_idem', text: '幂等消息 header' }, { 'idempotency-key': 'key-2' });
    assert.equal(viaHeader.json().outbox.id, viaHeaderAgain.json().outbox.id);
    assert.notEqual(viaHeader.json().outbox.id, first.json().outbox.id);
    assert.equal((await listOutbox(ctx, `accountId=${account.id}`)).items.filter((i: any) => i.content === '幂等消息 header').length, 1);

    // 同会话相同内容不再被拦截，各自生成 pending 记录
    const dup1 = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_dup', text: '相同内容' });
    assert.equal(dup1.statusCode, 202);
    const dup2 = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_dup', text: '相同内容' });
    assert.equal(dup2.statusCode, 202, dup2.body);
    assert.notEqual(dup2.json().outbox.id, dup1.json().outbox.id);
    assert.equal(dup2.json().outbox.status, 'pending');

    // 相同文案发往多个不同会话也正常入队
    for (let i = 1; i <= 6; i += 1) {
      const res = await ctx.api('POST', '/api/messages/send', { conversationId: `wxid_bc_${i}`, text: '统一公告' });
      assert.equal(res.statusCode, 202, `broadcast ${i}: ${res.body}`);
    }
    const pending = (await listOutbox(ctx, `accountId=${account.id}&status=pending&limit=100`)).items;
    assert.equal(pending.filter((item: any) => item.content === '统一公告').length, 6);
  } finally {
    await ctx.close();
  }
});

test('端到端：暂停/恢复、离线排队与重连、取消、失败重试', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    ctx.clock.advance(MINUTE);

    // 暂停：已排队任务延迟，暂停期间新请求 409；恢复后立即被唤醒并发送
    const pausedItem = (await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_pause', text: '暂停测试' })).json().outbox;
    const paused = await ctx.api('POST', `/api/accounts/${account.id}/pause`);
    assert.equal(paused.statusCode, 200);
    assert.equal(paused.json().account.status, 'paused');
    await tick(ctx);
    let state = (await ctx.api('GET', `/api/outbox/${pausedItem.id}`)).json().outbox;
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'account_paused');
    const rejected = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_pause', text: '暂停期间不允许入队' });
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.json().error.code, 'account_paused');

    const resumed = await ctx.api('POST', `/api/accounts/${account.id}/resume`);
    assert.equal(resumed.json().account.status, 'online');
    await tick(ctx);
    state = (await ctx.api('GET', `/api/outbox/${pausedItem.id}`)).json().outbox;
    assert.equal(state.status, 'sent');

    // 离线：入队允许，但发送被延迟；重连后被唤醒发送
    ctx.clock.advance(MINUTE);
    ctx.bridge.mock.disconnect(account.id);
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account.status === 'offline');
    const offlineItem = (await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_offline', text: '离线排队' })).json().outbox;
    await tick(ctx);
    state = (await ctx.api('GET', `/api/outbox/${offlineItem.id}`)).json().outbox;
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'adapter_offline');
    assert.equal(state.nextAttemptAt, ctx.clock.now() + 30_000);

    ctx.bridge.mock.connect(account.id);
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account.status === 'online');
    await waitFor(async () => (await ctx.api('GET', `/api/outbox/${offlineItem.id}`)).json().outbox.nextAttemptAt === ctx.clock.now());
    await tick(ctx);
    assert.equal((await ctx.api('GET', `/api/outbox/${offlineItem.id}`)).json().outbox.status, 'sent');

    // 取消：仅 pending 可取消，取消后不会被发送
    ctx.clock.advance(MINUTE);
    ctx.bridge.mock.disconnect(account.id);
    await waitFor(async () => ctx.bridge.accounts.get(account.id).status === 'offline');
    const cancelItem = (await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_cancel', text: '取消测试' })).json().outbox;
    const cancelled = await ctx.api('POST', `/api/outbox/${cancelItem.id}/cancel`);
    assert.equal(cancelled.statusCode, 200);
    assert.equal(cancelled.json().outbox.status, 'cancelled');
    assert.equal((await ctx.api('POST', `/api/outbox/${cancelItem.id}/cancel`)).statusCode, 409);
    ctx.bridge.mock.connect(account.id);
    await waitFor(async () => ctx.bridge.accounts.get(account.id).status === 'online');
    await tick(ctx);
    assert.equal((await ctx.api('GET', `/api/outbox/${cancelItem.id}`)).json().outbox.status, 'cancelled');
    assert.equal((await listMessages(ctx, account.id, 'wxid_cancel')).length, 0);

    // 失败重试：invalid 直接 failed，重试后重置并发送成功
    ctx.clock.advance(MINUTE);
    ctx.bridge.mock.setFaults(account.id, ['invalid']);
    const retryItem = (await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_retry', text: '需要重试' })).json().outbox;
    await tick(ctx);
    state = (await ctx.api('GET', `/api/outbox/${retryItem.id}`)).json().outbox;
    assert.equal(state.status, 'failed');
    assert.equal(state.attempts, 1);
    assert.match(state.lastError, /invalid/);
    assert.equal((await ctx.api('POST', `/api/outbox/${retryItem.id}/retry`)).json().outbox.status, 'pending');
    await tick(ctx);
    state = (await ctx.api('GET', `/api/outbox/${retryItem.id}`)).json().outbox;
    assert.equal(state.status, 'sent');
    assert.equal(state.attempts, 1);
    assert.equal(state.lastError, null);

    // 成功发送的消息都会写入 outbound 记录
    const allMessages = await listMessages(ctx, account.id);
    assert.deepEqual(
      allMessages.filter((m) => m.direction === 'out').map((m) => m.content).sort(),
      ['取消测试', '离线排队', '暂停测试', '需要重试'].filter((c) => c !== '取消测试').sort(),
    );
  } finally {
    await ctx.close();
  }
});

test('端到端：会话列表与消息搜索', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    ctx.bridge.mock.setFaults(account.id, []);
    await inbound(ctx, account.id, { conversationId: 'wxid_conv', conversationName: '小明', senderName: '小明', content: '在吗？' });
    ctx.clock.advance(1000);
    await inbound(ctx, account.id, { conversationId: 'wxid_conv', conversationName: '小明', senderName: '小明', content: '明天见' });

    const convs = (await ctx.api('GET', `/api/conversations?accountId=${account.id}`)).json().conversations;
    assert.equal(convs.length, 1);
    assert.equal(convs[0].conversationId, 'wxid_conv');
    assert.equal(convs[0].name, '小明');
    assert.equal(convs[0].lastMessage.content, '明天见');

    const search = (await ctx.api('GET', `/api/messages?accountId=${account.id}&search=${encodeURIComponent('明天')}`)).json().messages;
    assert.equal(search.length, 1);
    assert.equal(search[0].content, '明天见');

    const filtered = (await ctx.api('GET', `/api/messages?accountId=${account.id}&direction=in`)).json().messages;
    assert.equal(filtered.length, 2);
    const urlEncoded = await ctx.api('GET', `/api/messages?accountId=${account.id}&search=${encodeURIComponent('%_')}`);
    assert.equal(urlEncoded.json().messages.length, 0);
  } finally {
    await ctx.close();
  }
});
