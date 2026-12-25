import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { FakeSidecar, createMockAccount, createTestApp, waitFor } from './helpers.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x76, 0x69, 0x73, 0x69, 0x6f, 0x6e]);

test('入站图片自动触发 Agent：sidecar 下载附件并以 image_url 发给多模态 Provider（含请求头模板）', async () => {
  const requests: Array<{ headers: Record<string, string | string[] | undefined>; body: any }> = [];
  const llm = createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      requests.push({ headers: request.headers, body: JSON.parse(raw || '{}') });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '这是一张测试图片' } }] }));
    });
  });
  await new Promise<void>((resolve) => llm.listen(0, '127.0.0.1', () => resolve()));
  const llmPort = (llm.address() as AddressInfo).port;
  const sidecar = await FakeSidecar.start();
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: `http://127.0.0.1:${llmPort}/v1`,
      agentApiKey: 'test-vision-key',
      agentModel: 'vision-test-model',
      agentHeaders: {
        'x-opencode-client': 'dsh',
        'x-opencode-session': '{sessionId}',
        'x-request-id': '{requestId}',
      },
    },
  });
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '视觉侧车',
      adapter: 'sidecar',
      adapterConfig: { baseUrl: `${sidecar.baseUrl}/`, apiKey: 'sc-secret-key' },
      profile: 'balanced',
      warmupStartedAt: null,
    });
    assert.equal(created.statusCode, 201, created.body);
    const account = created.json().account;
    await waitFor(async () => {
      const current = await ctx.api('GET', `/api/accounts/${account.id}`);
      return current.json().account.status === 'online';
    });
    sidecar.emit('message', {
      conversationId: 'wxid_img_in',
      conversationName: '朋友',
      conversationType: 'private',
      senderId: 'wxid_img_in',
      senderName: '朋友',
      kind: 'image',
      content: '',
      externalId: 'sc_img_1',
    });
    await waitFor(() => requests.length >= 1, 4000);
    await waitFor(() => {
      const run = ctx.bridge.db.prepare("SELECT status, session_id FROM agent_runs WHERE conversation_id = 'wxid_img_in' ORDER BY rowid DESC LIMIT 1")
        .get() as { status?: string; session_id?: string } | undefined;
      return run?.status === 'completed';
    }, 4000);
    const mediaRequest = sidecar.requests.find((request) => request.method === 'POST' && request.path === '/media');
    assert.ok(mediaRequest, 'inbound image should be fetched through sidecar /media');
    assert.equal(mediaRequest.json.conversationId, 'wxid_img_in');
    assert.equal(mediaRequest.json.messageId, 'sc_img_1');

    const llmRequest = requests[0];
    assert.equal(llmRequest.body.model, 'vision-test-model');
    assert.equal(llmRequest.headers['x-opencode-client'], 'dsh');
    assert.match(String(llmRequest.headers['x-opencode-session']), /^asess_/);
    assert.match(String(llmRequest.headers['x-request-id']), /^req_/);
    assert.equal(llmRequest.headers.authorization, 'Bearer test-vision-key');
    const userMessage = [...(llmRequest.body.messages as Array<{ role: string; content: unknown }>)].reverse().find((message) => message.role === 'user');
    assert.ok(userMessage);
    assert.ok(Array.isArray(userMessage.content), 'multimodal user content should be an array');
    const parts = userMessage.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    assert.equal(parts[0].type, 'text');
    assert.equal(parts[0].text, '[图片]');
    assert.equal(parts.some((part) => part.type === 'image_url' && part.image_url?.url.startsWith('data:image/png;base64,')), true);

    const run = ctx.bridge.db.prepare("SELECT status, reply, session_id FROM agent_runs WHERE conversation_id = 'wxid_img_in' ORDER BY rowid DESC LIMIT 1")
      .get() as { status: string; reply: string; session_id: string };
    assert.equal(run.status, 'completed');
    assert.equal(run.reply, '这是一张测试图片');
    assert.equal(llmRequest.headers['x-opencode-session'], run.session_id);
    const outbox = ctx.bridge.db.prepare("SELECT * FROM outbox WHERE conversation_id = 'wxid_img_in' ORDER BY rowid DESC LIMIT 1")
      .get() as Record<string, unknown>;
    assert.equal(outbox.kind, 'text');
    assert.equal(outbox.content, '这是一张测试图片');
  } finally {
    await sidecar.close();
    await ctx.close();
    await new Promise<void>((resolve) => llm.close(() => resolve()));
  }
});

test('Agent 管理 API：imageMessageIds 支持本地图片附件，Mock Provider 收到图文内容', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    mkdirSync(ctx.config.mediaDir, { recursive: true });
    const file = path.join(ctx.config.mediaDir, 'vision.png');
    writeFileSync(file, PNG_BYTES);
    const message = ctx.bridge.messages.recordOutbound(account, {
      conversationId: 'wxid_vision_local',
      conversationType: 'private',
      content: '',
      kind: 'image',
      mediaPath: realpathSync(file),
    });
    const response = await ctx.api('POST', '/api/agent/chat', {
      accountId: account.id,
      conversationId: 'wxid_vision_local',
      senderId: 'wxid_vision_local',
      text: '看看这张图',
      deliver: false,
      imageMessageIds: [message.id],
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().result.reply, '收到：[图片] 看看这张图');
    assert.equal(response.json().result.toolCalls.length, 0);
  } finally {
    await ctx.close();
  }
});
