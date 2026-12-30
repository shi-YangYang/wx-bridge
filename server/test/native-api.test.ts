import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { SseParser } from '../src/adapters/native-api.js';
import {
  FakeNativeApi,
  createTestApp,
  enableAutoReplyConversations,
  sleep,
  tick,
  waitFor,
  type TestApp,
} from './helpers.js';

async function registerNativeApi(ctx: TestApp, nativeApi: FakeNativeApi, body: Record<string, unknown> = {}): Promise<{ id: string }> {
  const res = await ctx.api('POST', '/api/accounts', {
    name: 'Native API号',
    adapter: 'native-api',
    adapterConfig: { baseUrl: `${nativeApi.baseUrl}/`, apiKey: 'sc-secret-key' },
    profile: 'balanced',
    warmupStartedAt: null,
    ...body,
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().account;
}

async function accountOf(ctx: TestApp, id: string): Promise<any> {
  return (await ctx.api('GET', `/api/accounts/${id}`)).json().account;
}

async function outboxOf(ctx: TestApp, id: string): Promise<any> {
  return (await ctx.api('GET', `/api/outbox/${id}`)).json().outbox;
}

test('SseParser：跨分片、CRLF、多行 data、注释心跳', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push('event: message\r\ndata: {"a":'), []);
  assert.deepEqual(parser.push('1}\r\n\r\n'), [{ event: 'message', data: '{"a":1}' }]);
  assert.deepEqual(parser.push(': ping\n\nevent: risk\ndata: line1\ndata: line2\n\n'), [{ event: 'risk', data: 'line1\nline2' }]);
  assert.deepEqual(parser.push('data: default-event\n\n'), [{ event: 'message', data: 'default-event' }]);
  // 半截行留在缓冲区，待下一片补齐
  assert.deepEqual(parser.push('event: status\ndata: {"online":tr'), []);
  assert.deepEqual(parser.push('ue}\n\n'), [{ event: 'status', data: '{"online":true}' }]);
});

test('Native API 适配器：图片经 outbox 以 kind=image + mediaPath 发给 Native API', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp({ overrides: { mediaMaxBytes: 1024 } });
  try {
    const account = await registerNativeApi(ctx, nativeApi);
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online');
    mkdirSync(ctx.config.mediaDir, { recursive: true });
    const image = path.join(ctx.config.mediaDir, 'native-api.png');
    writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x73, 0x69, 0x64, 0x65, 0x63, 0x61, 0x72]));
    const queued = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_media',
      kind: 'image',
      mediaPath: image,
      text: '图片说明',
    });
    assert.equal(queued.statusCode, 202, queued.body);
    const captionItem = await outboxOf(ctx, queued.json().outbox.meta.captionOutboxId);
    assert.equal(captionItem.kind, 'text');
    assert.equal(captionItem.content, '图片说明');
    await tick(ctx);
    const item = await outboxOf(ctx, queued.json().outbox.id);
    assert.equal(item.status, 'sent');
    const post = nativeApi.requests.find(
      (request) => request.method === 'POST' && request.path === '/messages' && (request.json as any).kind === 'image',
    );
    assert.ok(post);
    assert.equal(post.json.kind, 'image');
    assert.equal(post.json.mediaPath, realpathSync(image));
    assert.equal(post.json.content, '[图片] native-api.png');
    const messages = (await ctx.api('GET', `/api/messages?accountId=${account.id}&conversationId=wxid_media`)).json().messages;
    const imageMessage = messages.find((message: any) => message.direction === 'out' && message.kind === 'image');
    assert.ok(imageMessage);
    assert.equal(imageMessage.content, '[图片] native-api.png');
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('真实头像接口：管理端经 Native API /avatar 读取本人/联系人头像并设置私有缓存', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    const account = await registerNativeApi(ctx, nativeApi);
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online');
    const selfAvatar = await ctx.api('GET', `/api/avatars?accountId=${account.id}&kind=self`);
    assert.equal(selfAvatar.statusCode, 200, selfAvatar.body);
    assert.equal(selfAvatar.headers['content-type'], 'image/png');
    assert.match(String(selfAvatar.headers['cache-control']), /private, max-age=86400/);
    assert.equal(Buffer.from(selfAvatar.rawPayload).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const selfRequest = nativeApi.requests.find((item) => item.method === 'POST' && item.path === '/avatar');
    assert.deepEqual(selfRequest?.json, { kind: 'self' });
    const contactAvatar = await ctx.api('GET', `/api/avatars?accountId=${account.id}&kind=contact&target=wxid_friend`);
    assert.equal(contactAvatar.statusCode, 200, contactAvatar.body);
    const contactRequest = nativeApi.requests.filter((item) => item.method === 'POST' && item.path === '/avatar').at(-1);
    assert.deepEqual(contactRequest?.json, { kind: 'contact', target: 'wxid_friend' });
    const anonymous = await ctx.app.inject({ method: 'GET', url: `/api/avatars?accountId=${account.id}&kind=self` });
    assert.equal(anonymous.statusCode, 401);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('Native API 适配器：发送重试复用同一 outbox requestId（稳定幂等键）', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  let calls = 0;
  nativeApi.sendHandler = () => {
    calls += 1;
    if (calls === 1) return { status: 200, body: { ok: false, error: { code: 'transient', message: '模拟响应超时' } } };
    return { status: 200, body: { ok: true, messageId: 'sc_retry_ok' } };
  };
  try {
    const account = await registerNativeApi(ctx, nativeApi);
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online');
    const queued = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_retry', text: '重试也只发一次' });
    assert.equal(queued.statusCode, 202, queued.body);
    const outboxId = queued.json().outbox.id;
    await tick(ctx);
    let item = await outboxOf(ctx, outboxId);
    assert.equal(item.status, 'pending');
    assert.equal(item.attempts, 1);
    ctx.clock.advance(6000);
    await tick(ctx);
    item = await outboxOf(ctx, outboxId);
    assert.equal(item.status, 'sent');
    assert.equal(item.attempts, 2);
    const posts = nativeApi.requests.filter((request) => request.method === 'POST' && request.path === '/messages');
    assert.equal(posts.length, 2);
    assert.equal(posts[0].json.requestId, outboxId);
    assert.equal(posts[1].json.requestId, outboxId);
    assert.equal(posts[0].json.requestId, posts[1].json.requestId);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('Native API 适配器：高级发送与转发 meta 透传并复用 outbox requestId', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    const account = await registerNativeApi(ctx, nativeApi);
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online');
    const link = ctx.bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: 'room_cards@chatroom',
      content: '[链接] 标题 https://example.com',
      source: 'api',
      meta: { nativeSend: { action: 'link', url: 'https://example.com', title: '标题' }, agent: { tool: 'wx_send_link' } },
    });
    await tick(ctx);
    const linkPost = nativeApi.requests.filter((request) => request.method === 'POST' && request.path === '/messages').at(-1);
    assert.ok(linkPost);
    assert.equal(linkPost.json.requestId, link.id);
    assert.equal(linkPost.json.kind, 'text');
    assert.deepEqual(linkPost.json.nativeSend, { action: 'link', url: 'https://example.com', title: '标题' });
    assert.equal((await outboxOf(ctx, link.id)).status, 'sent');

    const forward = ctx.bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: 'room_target@chatroom',
      content: '[转发] 2 条消息',
      source: 'api',
      meta: { nativeForward: { messageIds: ['m1', 'm2'], fromChat: 'room_source@chatroom', mode: 'combine', title: '记录' } },
    });
    await tick(ctx);
    const forwardPost = nativeApi.requests.filter((request) => request.method === 'POST' && request.path === '/messages').at(-1);
    assert.ok(forwardPost);
    assert.equal(forwardPost.json.requestId, forward.id);
    assert.deepEqual(forwardPost.json.nativeForward, {
      messageIds: ['m1', 'm2'], fromChat: 'room_source@chatroom', mode: 'combine', title: '记录',
    });
    assert.equal('nativeSend' in (forwardPost.json as Record<string, unknown>), false);
    assert.equal((await outboxOf(ctx, forward.id)).status, 'sent');
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('Native API 适配器：连接认证、SSE 入站、规则回复经队列发送、去重、断线离线与重连恢复', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    const account = await registerNativeApi(ctx, nativeApi);
    enableAutoReplyConversations(ctx, account.id, 'wxid_friend');
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online');
    let acc = await accountOf(ctx, account.id);
    assert.equal(acc.wxid, 'wxid_native_api_1');
    assert.equal(acc.nickname, 'Native API 号');
    assert.equal(acc.adapterConfig.baseUrl, nativeApi.baseUrl); // 规范化去掉尾部斜杠

    const health = nativeApi.requests.find((r) => r.path === '/health');
    const events = nativeApi.requests.find((r) => r.path === '/events');
    assert.ok(health && events);
    assert.equal(health.headers.authorization, 'Bearer sc-secret-key');
    assert.equal(events.headers.authorization, 'Bearer sc-secret-key');
    assert.equal(events.headers.accept, 'text/event-stream');

    // 入站 → 入库 → 规则 → 回复入队
    await ctx.api('POST', '/api/rules', { name: 'ping', matchType: 'exact', pattern: 'ping', replyText: 'pong', cooldownSec: 0, maxPerDay: 0 });
    const inboundEvent = {
      conversationId: 'wxid_friend',
      conversationName: '朋友',
      conversationType: 'private',
      senderId: 'wxid_friend',
      senderName: '朋友',
      kind: 'text',
      content: 'ping',
      externalId: 'sc_in_1',
      timestamp: ctx.clock.now(),
    };
    nativeApi.emit('message', inboundEvent);
    const reply = await waitFor(async () => {
      const items = (await ctx.api('GET', `/api/outbox?accountId=${account.id}&status=pending`)).json().items;
      return items.find((i: any) => i.source === 'rule' && i.content === 'pong');
    });
    assert.equal(reply.conversationId, 'wxid_friend');

    ctx.clock.advance(1200); // 「pong」拟人延迟 800 + 45×4 → 下限 1200
    await tick(ctx);
    const sent = await outboxOf(ctx, reply.id);
    assert.equal(sent.status, 'sent');
    const post = nativeApi.requests.find((r) => r.method === 'POST' && r.path === '/messages');
    assert.ok(post, 'nativeApi should receive POST /messages');
    assert.equal(post.headers.authorization, 'Bearer sc-secret-key');
    assert.equal(post.json.conversationId, 'wxid_friend');
    assert.equal(post.json.kind, 'text');
    assert.equal(post.json.content, 'pong');
    assert.equal(typeof post.json.requestId, 'string');

    let messages = (await ctx.api('GET', `/api/messages?accountId=${account.id}&conversationId=wxid_friend`)).json().messages;
    assert.deepEqual(messages.map((m: any) => [m.direction, m.kind, m.content]), [['in', 'text', 'ping'], ['out', 'text', 'pong']]);

    // 相同 externalId 重放 → 不重复入库、不重复触发规则
    nativeApi.emit('message', inboundEvent);
    await sleep(60);
    messages = (await ctx.api('GET', `/api/messages?accountId=${account.id}&conversationId=wxid_friend`)).json().messages;
    assert.equal(messages.length, 2);
    assert.equal((await ctx.api('GET', `/api/outbox?accountId=${account.id}`)).json().items.filter((i: any) => i.source === 'rule').length, 1);

    // SSE 断开 → 账号离线 → 新消息排队延迟；自动重连（约 1s）后唤醒并发送
    nativeApi.dropConnections();
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'offline', 3000);
    const queuedRes = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_reconnect', text: '重连后发送' });
    assert.equal(queuedRes.statusCode, 202);
    const queuedId = queuedRes.json().outbox.id;
    await tick(ctx);
    let queued = await outboxOf(ctx, queuedId);
    assert.equal(queued.status, 'pending');
    assert.equal(queued.reason, 'adapter_offline');

    ctx.clock.advance(1000); // 先越过上一条成功发送设置的全局节奏；重连时 wakeAccount 会把 nextAttemptAt 设为当时时钟
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online', 6000);
    await waitFor(async () => (await outboxOf(ctx, queuedId)).nextAttemptAt === ctx.clock.now(), 2000);
    await tick(ctx);
    queued = await outboxOf(ctx, queuedId);
    assert.equal(queued.status, 'sent');
    assert.ok(nativeApi.requests.some((r) => r.path === '/messages' && r.json?.content === '重连后发送'));

    // 禁用 → 断开 Native API 连接并离线；重新启用 → 再次连接上线
    const disabled = await ctx.api('POST', `/api/accounts/${account.id}/disable`);
    assert.equal(disabled.json().account.status, 'offline');
    assert.equal(disabled.json().account.enabled, false);
    await waitFor(() => nativeApi.connections.length === 0, 2000);
    const createdWhileDisabled = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_x', text: '停用期间不可入队' });
    assert.equal(createdWhileDisabled.statusCode, 409);

    await ctx.api('POST', `/api/accounts/${account.id}/enable`);
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online', 4000);
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.enabled, true);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('Native API 发送错误分类：risk 仅记录并按传输失败重试，不暂停账号；transient/5xx 重试，invalid/unsupported 直接失败', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    const account = await registerNativeApi(ctx, nativeApi);
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online');

    const sendAndTick = async (conversationId: string, text: string) => {
      ctx.clock.advance(2000);
      const res = await ctx.api('POST', '/api/messages/send', { conversationId, text });
      assert.equal(res.statusCode, 202, res.body);
      await tick(ctx);
      return res.json().outbox.id as string;
    };

    // risk → 不暂停账号，按普通传输失败退避重试后成功
    nativeApi.sendHandler = () => ({ status: 200, body: { ok: false, error: { code: 'risk', message: '操作频繁' } } });
    const riskJob = await sendAndTick('wxid_e1', '错误-risk');
    let acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'online');
    assert.equal(acc.riskStrikes, 0);
    assert.equal(acc.riskReason, null);
    assert.equal(acc.riskUntil, null);
    assert.equal(acc.paceUntil, 0);
    let state = await outboxOf(ctx, riskJob);
    assert.equal(state.status, 'pending');
    assert.equal(state.decision, 'retry');
    assert.equal(state.reason, 'send_retry_transient');
    assert.equal(state.attempts, 1);
    assert.equal(state.lastError, '操作频繁');
    assert.equal(state.nextAttemptAt, ctx.clock.now() + 5000);

    nativeApi.sendHandler = () => ({ status: 200, body: { ok: true, messageId: 'sc_ok_1' } });
    ctx.clock.advance(5000);
    await tick(ctx);
    state = await outboxOf(ctx, riskJob);
    assert.equal(state.status, 'sent');
    assert.equal(state.attempts, 2);
    const riskEvents = (await ctx.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
    assert.ok(riskEvents.some((event: any) => event.type === 'risk_signal'));

    // transient（HTTP 500 + error.code=transient）→ 5s 退避重试成功
    nativeApi.sendHandler = () => ({ status: 500, body: { ok: false, error: { code: 'transient', message: '系统繁忙' } } });
    const transientJob = await sendAndTick('wxid_e2', '错误-transient');
    state = await outboxOf(ctx, transientJob);
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'send_retry_transient');
    assert.equal(state.attempts, 1);
    assert.equal(state.lastError, '系统繁忙');
    assert.equal(state.nextAttemptAt, ctx.clock.now() + 5000);
    nativeApi.sendHandler = () => ({ status: 200, body: { ok: true } });
    ctx.clock.advance(5000);
    await tick(ctx);
    state = await outboxOf(ctx, transientJob);
    assert.equal(state.status, 'sent');
    assert.equal(state.attempts, 2);

    // invalid → 直接失败，不重试
    nativeApi.sendHandler = () => ({ status: 400, body: { ok: false, error: { code: 'invalid', message: '目标不存在' } } });
    const invalidJob = await sendAndTick('wxid_e3', '错误-invalid');
    state = await outboxOf(ctx, invalidJob);
    assert.equal(state.status, 'failed');
    assert.equal(state.attempts, 1);
    assert.equal(state.lastError, '目标不存在');

    // unsupported → 直接失败
    nativeApi.sendHandler = () => ({ status: 200, body: { ok: false, error: { code: 'unsupported', message: '暂不支持' } } });
    const unsupportedJob = await sendAndTick('wxid_e4', '错误-unsupported');
    state = await outboxOf(ctx, unsupportedJob);
    assert.equal(state.status, 'failed');
    assert.equal(state.lastError, '暂不支持');

    // HTTP 503 + 非 JSON 响应体 → 按状态码归类为 transient 并重试
    nativeApi.sendHandler = () => ({ status: 503, body: '<html>bad gateway</html>' });
    const gatewayJob = await sendAndTick('wxid_e5', '错误-503');
    state = await outboxOf(ctx, gatewayJob);
    assert.equal(state.status, 'pending');
    assert.equal(state.reason, 'send_retry_transient');
    assert.equal(state.lastError, 'Native API 返回 HTTP 503');
    nativeApi.sendHandler = () => ({ status: 200, body: { ok: true } });
    ctx.clock.advance(5000);
    await tick(ctx);
    state = await outboxOf(ctx, gatewayJob);
    assert.equal(state.status, 'sent');
    assert.equal(state.attempts, 2);

    // 仅成功发送的会话写入了出站消息
    const sentMessages = (await ctx.api('GET', `/api/messages?accountId=${account.id}&direction=out`)).json().messages.map((m: any) => m.conversationId).sort();
    assert.deepEqual(sentMessages, ['wxid_e1', 'wxid_e2', 'wxid_e5']);
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'online');
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('Native API 状态与风险事件：health 重试、risk 仅记录不暂停、status 离线/上线、session_expired 仅离线、非法事件忽略', async () => {
  const nativeApi = await FakeNativeApi.start();
  nativeApi.healthOk = false;
  const ctx = await createTestApp();
  try {
    const account = await registerNativeApi(ctx, nativeApi, { name: '信号号' });
    await sleep(150);
    assert.equal((await accountOf(ctx, account.id)).status, 'offline');

    // health 恢复后按退避重连成功
    nativeApi.healthOk = true;
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online', 6000);

    // risk 事件只记录审计，不暂停账号
    nativeApi.emit('risk', { type: 'environment_abnormal', message: '环境异常' });
    await waitFor(async () => {
      const events = (await ctx.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
      return events.some((event: any) => event.type === 'risk_signal' && event.meta.signalType === 'environment_abnormal');
    });
    let acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'online');
    assert.equal(acc.riskReason, null);
    assert.equal(acc.riskStrikes, 0);

    // status 离线：数据库状态离线下，队列继续延迟
    nativeApi.emit('status', { online: false });
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'offline');
    const queuedRes = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_status', text: '状态恢复测试' });
    assert.equal(queuedRes.statusCode, 202);
    const queuedId = queuedRes.json().outbox.id;
    await tick(ctx);
    assert.equal((await outboxOf(ctx, queuedId)).reason, 'adapter_offline');

    // status 上线：唤醒并发送
    nativeApi.emit('status', { online: true, wxid: 'wxid_native_api_1', nickname: 'Native API 号' });
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online');
    await waitFor(async () => (await outboxOf(ctx, queuedId)).nextAttemptAt === ctx.clock.now(), 2000);
    await tick(ctx);
    assert.equal((await outboxOf(ctx, queuedId)).status, 'sent');

    // 非法事件不会中断连接或产生脏数据
    const before = (await ctx.api('GET', `/api/messages?accountId=${account.id}`)).json().messages.length;
    nativeApi.emit('message', { garbage: true });
    nativeApi.emit('risk', { type: 'unknown-type', message: '未知类型按 other 处理' });
    await waitFor(async () => {
      const events = (await ctx.api('GET', `/api/accounts/${account.id}/risk-events`)).json().events;
      return events.some((event: any) => event.type === 'risk_signal' && event.meta.signalType === 'other');
    });
    await sleep(50);
    assert.equal((await ctx.api('GET', `/api/messages?accountId=${account.id}`)).json().messages.length, before);
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.status, 'online');
    assert.equal(acc.riskStrikes, 0);

    // session_expired：只置离线并记录原因，不增加风控次数
    const strikesBefore = (await accountOf(ctx, account.id)).riskStrikes;
    nativeApi.emit('risk', { type: 'session_expired', message: '登录已失效' });
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'offline');
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.riskReason, 'session_expired');
    assert.equal(acc.riskStrikes, strikesBefore);

    // 重新上线后清除 session_expired 原因
    nativeApi.emit('status', { online: true, wxid: 'wxid_native_api_1', nickname: 'Native API 号' });
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online');
    acc = await accountOf(ctx, account.id);
    assert.equal(acc.riskReason, null);

    // 非法 JSON 数据忽略（不抛异常）
    for (const res of nativeApi.connections) res.write('event: message\ndata: {bad json\n\n');
    nativeApi.emit('message', { conversationId: 'wxid_after_bad', senderId: 'wxid_after_bad', kind: 'text', content: '仍然可用', externalId: 'sc_after_bad' });
    await waitFor(async () => {
      const messages = (await ctx.api('GET', `/api/messages?accountId=${account.id}&conversationId=wxid_after_bad`)).json().messages;
      return messages.length === 1;
    });
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('Native API 适配器：reconnect 立即打断退避并恢复连接', async () => {
  const nativeApi = await FakeNativeApi.start();
  nativeApi.healthOk = false;
  const ctx = await createTestApp();
  try {
    const account = await registerNativeApi(ctx, nativeApi, { name: '退避唤醒号' });
    await sleep(1200);
    assert.equal((await accountOf(ctx, account.id)).status, 'offline');
    nativeApi.healthOk = true;
    const startedAt = Date.now();
    ctx.bridge.adapters.reconnect(account.id);
    await waitFor(async () => (await accountOf(ctx, account.id)).status === 'online', 1000);
    assert.ok(Date.now() - startedAt < 1200);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});
