import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createMockAccount, createTestApp } from './helpers.js';
import { isOpenRouterBase, maskApiKey, parseModelsPayload, presetHeaders, testApiConnection } from '../src/agent/api-catalog.js';
import { OpenAiProvider } from '../src/agent/provider.js';

test('Agent API Key 配置：脱敏、测试连接、自动解析 OpenRouter 模型/思考强度、动态 provider 与工具白名单', async () => {
  const upstreamRequests: Array<{ method: string; url: string; authorization?: string; headers: Record<string, unknown>; body: any }> = [];
  const upstream = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      upstreamRequests.push({ method: request.method || '', url: request.url || '', authorization: String(request.headers.authorization || ''), headers: request.headers as Record<string, unknown>, body });
      response.setHeader('content-type', 'application/json');
      if (request.headers.authorization !== 'Bearer sk-local-secret-123456') {
        response.writeHead(401);
        response.end(JSON.stringify({ error: { message: 'invalid api key' } }));
        return;
      }
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200);
        response.end(JSON.stringify({
          data: [
            {
              id: 'reasoner-model',
              name: 'Reasoner Model',
              context_length: 128000,
              supported_parameters: ['reasoning', 'reasoning_effort', 'max_tokens', 'tools'],
              reasoning: { supported_efforts: ['high', 'medium', 'low'], default_effort: 'high' },
            },
            { id: 'plain-model', name: 'Plain Model', context_length: 32000 },
          ],
        }));
        return;
      }
      if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        response.writeHead(200);
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '已连接动态供应商' } }] }));
        return;
      }
      response.writeHead(404);
      response.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const port = (upstream.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: 'http://127.0.0.1:1/v1',
      agentApiKey: 'env-key-should-not-leak',
      agentModel: 'env-model',
    },
  });
  try {
    // 解析器：OpenRouter 模型元数据里直接读取思考强度，无需用户再点一次获取
    const parsed = parseModelsPayload({
      data: [{
        id: 'openrouter/reasoner',
        name: 'OpenRouter Reasoner',
        context_length: 256000,
        supported_parameters: ['reasoning', 'reasoning_effort'],
        reasoning: { supported_efforts: ['max', 'high', 'low'], default_effort: 'max' },
      }, { id: 'plain', name: 'Plain' }],
    });
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].reasoning, true);
    assert.deepEqual(parsed[0].reasoningEfforts, ['max', 'high', 'low']);
    assert.equal(parsed[0].defaultReasoningEffort, 'max');
    assert.equal(parsed[0].contextLength, 256000);
    assert.equal(parsed[1].reasoning, false);
    assert.deepEqual(parsed[1].reasoningEfforts, []);
    const opencodeModels = parseModelsPayload({
      data: [{
        id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash',
        limit: { context: 1000000, output: 384000 },
        capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] }, tools: { supported: true } },
      }],
    });
    assert.equal(opencodeModels[0].reasoning, true);
    assert.deepEqual(opencodeModels[0].reasoningEfforts, ['low', 'high', 'max']);
    assert.equal(opencodeModels[0].defaultReasoningEffort, 'high');
    assert.equal(opencodeModels[0].contextLength, 1000000);
    const opencodeHeaders = presetHeaders('opencode-go');
    assert.equal(opencodeHeaders?.['User-Agent'], 'opencode/1.18.29');
    assert.equal(opencodeHeaders?.['x-opencode-client'], 'dsh');
    assert.equal(isOpenRouterBase('https://openrouter.ai/api/v1'), true);
    assert.equal(isOpenRouterBase(baseUrl), false);
    assert.equal(maskApiKey('sk-local-secret-123456').includes('secret'), false);

    await createMockAccount(ctx, { profile: 'balanced' });
    const created = await ctx.api('POST', '/api/agent/api-keys', { name: '本地测试服务', baseUrl, apiKey: 'sk-local-secret-123456', presetId: 'opencode-go' });
    assert.equal(created.statusCode, 200, created.body);
    const createdBody = created.json();
    assert.equal(createdBody.profiles.length, 1);
    const profileId = createdBody.profiles[0].id as string;
    assert.equal(createdBody.profiles[0].active, true);
    assert.equal(createdBody.profiles[0].presetId, 'opencode-go');
    assert.equal(createdBody.profiles[0].keyPreview, 'sk-••••••3456');
    assert.equal(createdBody.activeId, profileId);
    assert.equal(createdBody.savedProfileId, profileId);
    assert.equal(created.body.includes('sk-local-secret-123456'), false, 'API 响应不得回显明文 Key');
    const settingsAfterSave = (await ctx.api('GET', '/api/agent/settings')).json();
    assert.equal(settingsAfterSave.provider.name, 'openai');
    assert.equal(settingsAfterSave.provider.baseUrl, baseUrl);

    // 测试连接：已保存配置可复用密钥；错误密钥返回结构化失败，不泄露上游响应细节中的密钥
    const okTest = await ctx.api('POST', '/api/agent/api-keys/test', { id: profileId, baseUrl });
    assert.equal(okTest.statusCode, 200, okTest.body);
    assert.equal(okTest.json().ok, true);
    assert.equal(okTest.json().status, 200);
    assert.equal(typeof okTest.json().latencyMs, 'number');
    const modelTestRequest = upstreamRequests.find((item) => item.url === '/v1/models');
    assert.ok(modelTestRequest);
    assert.equal(modelTestRequest.headers['user-agent'], 'opencode/1.18.29');
    assert.equal(modelTestRequest.headers['x-opencode-client'], 'dsh');
    const badTest = await ctx.api('POST', '/api/agent/api-keys/test', { id: profileId, baseUrl, apiKey: 'wrong-key' });
    assert.equal(badTest.statusCode, 200, badTest.body);
    assert.equal(badTest.json().ok, false);
    assert.equal(badTest.json().status, 401);
    assert.match(badTest.json().message, /invalid api key/);
    assert.equal(badTest.body.includes('wrong-key'), false);

    // 获取模型 ID，并隐式返回 reasoning.supported_efforts
    const fetched = await ctx.api('POST', `/api/agent/api-keys/${profileId}/models`, {});
    assert.equal(fetched.statusCode, 200, fetched.body);
    const models = fetched.json().models;
    assert.equal(fetched.json().implicitReasoning, undefined);
    assert.deepEqual(models.map((model: any) => model.id), ['reasoner-model', 'plain-model']);
    assert.equal(models[0].reasoning, true);
    assert.deepEqual(models[0].reasoningEfforts, ['high', 'medium', 'low']);
    assert.equal(models[0].defaultReasoningEffort, 'high');
    assert.equal(models[1].reasoning, false);
    const cached = await ctx.api('GET', `/api/agent/api-keys/${profileId}/models`);
    assert.equal(cached.statusCode, 200, cached.body);
    assert.equal(cached.json().models.length, 2);
    assert.ok(cached.json().fetchedAt);

    // Agent 自定义：模型、思考强度、输出上限、工具白名单
    const updated = await ctx.api('PUT', '/api/agent/settings', {
      model: 'reasoner-model',
      reasoningEffort: 'high',
      maxTokens: 1200,
      enabledTools: ['read', 'wx_remember', 'not-a-real-tool'],
    });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json().model, 'reasoner-model');
    assert.equal(updated.json().reasoningEffort, 'high');
    assert.equal(updated.json().maxTokens, 1200);
    assert.deepEqual(updated.json().enabledTools, ['read', 'wx_remember']);
    assert.equal(updated.json().provider.model, 'reasoner-model');
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { maxTokens: 99999 })).statusCode, 422);
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { enabledTools: 'read' })).statusCode, 422);

    // 保存的 API 覆盖环境变量配置；请求体使用所选模型、max_tokens 与工具白名单
    const chat = await ctx.api('POST', '/api/agent/chat', { conversationId: 'wxid_friend', senderId: 'wxid_friend', text: '你好', deliver: false });
    assert.equal(chat.statusCode, 200, chat.body);
    assert.equal(chat.json().result.reply, '已连接动态供应商');
    const chatRequest = upstreamRequests.find((item) => item.url === '/v1/chat/completions');
    assert.ok(chatRequest);
    assert.equal(chatRequest.authorization, 'Bearer sk-local-secret-123456');
    assert.equal(chatRequest.body.model, 'reasoner-model');
    assert.equal(chatRequest.body.max_tokens, 1200);
    assert.equal(chatRequest.headers['x-opencode-session'], chat.json().result.sessionId);
    assert.match(String(chatRequest.headers['x-opencode-request'] ?? ''), /^req_/);
    assert.deepEqual(chatRequest.body.tools.map((tool: any) => tool.function.name), ['read', 'wx_remember']);

    // OpenRouter 兼容 provider 在请求体里透传 reasoning.effort 与 max_tokens
    const direct = new OpenAiProvider({
      baseUrl, apiKey: 'sk-local-secret-123456', model: 'reasoner-model', timeoutMs: 3000,
      reasoningEffort: 'high', maxTokens: 321, openRouterCompatible: true,
    });
    const completion = await direct.complete({ messages: [{ role: 'user', content: 'ping' }], tools: [] });
    assert.equal(completion.content, '已连接动态供应商');
    const openrouterStyleRequest = upstreamRequests[upstreamRequests.length - 1];
    assert.equal(openrouterStyleRequest.body.reasoning.effort, 'high');
    assert.equal(openrouterStyleRequest.body.max_tokens, 321);

    // 校验：重复保存不丢失原 Key，非法地址拒绝
    const edited = await ctx.api('POST', '/api/agent/api-keys', { id: profileId, name: '更名后的服务', baseUrl });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().profiles[0].name, '更名后的服务');
    assert.equal(edited.json().profiles[0].keyPreview, 'sk-••••••3456');
    assert.equal((await ctx.api('POST', '/api/agent/api-keys', { name: 'bad', baseUrl: 'ftp://example.com', apiKey: 'x' })).statusCode, 422);

    // 删除后回到环境变量备用配置
    const removed = await ctx.api('DELETE', `/api/agent/api-keys/${profileId}`);
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(removed.json().profiles.length, 0);
    assert.equal(removed.json().activeId, null);
    assert.equal((await ctx.api('GET', '/api/agent/settings')).json().provider.baseUrl, 'http://127.0.0.1:1/v1');
    assert.equal((await ctx.api('GET', '/api/agent/settings')).json().model, 'env-model');
  } finally {
    await ctx.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('Agent 配置流程：控制台保存 API 并应用到 Agent 后无需重启即可启用，API 与模型原子切换', async () => {
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: false,
      agentProvider: 'openai',
      agentBaseUrl: 'http://127.0.0.1:1/v1',
      agentApiKey: undefined,
    },
  });
  try {
    const before = (await ctx.api('GET', '/api/agent/settings')).json();
    assert.equal(before.available, false);
    assert.equal(before.configured, false);

    const first = await ctx.api('POST', '/api/agent/api-keys', {
      name: '第一服务', baseUrl: 'http://127.0.0.1:2/v1', apiKey: 'sk-first-123456', presetId: 'opencode-go',
    });
    assert.equal(first.statusCode, 200, first.body);
    const firstId = first.json().savedProfileId as string;
    const afterSave = (await ctx.api('GET', '/api/agent/settings')).json();
    assert.equal(afterSave.available, false, '仅保存 API 尚未应用到 Agent 时不应自动开启');
    assert.equal(afterSave.configured, true);

    const applied = await ctx.api('PUT', '/api/agent/settings', {
      profileId: firstId,
      model: 'model-first',
      reasoningEffort: 'high',
    });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal(applied.json().available, true);
    assert.equal(applied.json().model, 'model-first');
    assert.equal(applied.json().reasoningEffort, 'high');
    assert.equal(applied.json().provider.baseUrl, 'http://127.0.0.1:2/v1');
    const tools = (await ctx.api('GET', '/api/agent/tools')).json();
    assert.equal(tools.enabled, true);

    const second = await ctx.api('POST', '/api/agent/api-keys', {
      name: '第二服务', baseUrl: 'http://127.0.0.1:3/v1', apiKey: 'sk-second-123456', presetId: 'opencode-go',
    });
    assert.equal(second.statusCode, 200, second.body);
    const secondId = second.json().savedProfileId as string;
    assert.equal(second.json().activeId, firstId, '新增第二个 API 不应自动切换当前 API');

    const switched = await ctx.api('PUT', '/api/agent/settings', {
      profileId: secondId,
      model: 'model-second',
      reasoningEffort: '',
    });
    assert.equal(switched.statusCode, 200, switched.body);
    assert.equal(switched.json().provider.baseUrl, 'http://127.0.0.1:3/v1');
    assert.equal(switched.json().model, 'model-second');
    const keys = (await ctx.api('GET', '/api/agent/api-keys')).json();
    assert.equal(keys.activeId, secondId);
  } finally {
    await ctx.close();
  }
});

test('API 连通性测试：HTTP 200 但没有模型列表时判定失败', async () => {
  const upstream = createServer((request, response) => {
    request.resume();
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><html><body>login page</body></html>');
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const port = (upstream.address() as AddressInfo).port;
  try {
    const result = await testApiConnection(`http://127.0.0.1:${port}/v1`, 'sk-test-123456');
    assert.equal(result.ok, false);
    assert.equal(result.status, 200);
    assert.match(result.message, /没有返回可用的模型列表/);
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('Agent 环境变量显式禁用时不可被控制台配置重新启用', async () => {
  const ctx = await createTestApp({
    env: { WX_BRIDGE_AGENT_ENABLED: '0' },
    overrides: { agentEnabled: false, agentProvider: 'openai', agentApiKey: undefined },
  });
  try {
    const saved = await ctx.api('POST', '/api/agent/api-keys', {
      name: '禁用环境测试', baseUrl: 'http://127.0.0.1:2/v1', apiKey: 'sk-disabled-123456',
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const profileId = saved.json().savedProfileId as string;
    const applied = await ctx.api('PUT', '/api/agent/settings', { profileId, model: 'test-model' });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal(applied.json().available, false);
    assert.equal((await ctx.api('GET', '/api/agent/tools')).json().enabled, false);
  } finally {
    await ctx.close();
  }
});
