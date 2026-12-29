import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { LlmMessage } from '../src/agent/types.js';
import { createMockAccount, createTestApp, enableAutoReplyConversations, waitFor } from './helpers.js';

test('Agent 服务端运行时：入站触发 mock LLM，工具调用、会话持久化、规则/命令优先级与群聊默认接入', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'wxid_friend', 'room@chatroom');
    const fallback = await ctx.api('POST', '/api/rules', {
      name: '规则兜底',
      priority: 100,
      matchType: 'any',
      replyText: 'RULE_FALLBACK',
      scope: 'all',
      cooldownSec: 0,
      maxPerDay: 0,
      oncePerConversation: false,
    });
    assert.equal(fallback.statusCode, 201);
    let seq = 0;
    const send = (content: string, opts: Record<string, unknown> = {}) =>
      ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
        conversationId: 'wxid_friend',
        conversationType: 'private',
        senderId: 'wxid_friend',
        senderName: '阿明',
        kind: 'text',
        content,
        externalId: `agent-${++seq}`,
        ...opts,
      });
    const latestOutbox = () =>
      ctx.bridge.db.prepare('SELECT * FROM outbox WHERE account_id = ? ORDER BY rowid DESC LIMIT 1').get(account.id) as Record<string, unknown> | undefined;
    const countOutbox = () =>
      (ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM outbox WHERE account_id = ?').get(account.id) as { c: number }).c;

    const tools = await ctx.api('GET', '/api/agent/tools');
    assert.equal(tools.statusCode, 200);
    assert.equal(tools.json().enabled, true);
    assert.equal(tools.json().provider.name, 'mock');
    const toolNames = tools.json().tools.map((tool: any) => tool.name);
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'web_fetch', 'wx_send_message', 'wx_remember']) {
      assert.ok(toolNames.includes(name), `missing tool ${name}`);
    }
    assert.equal(toolNames.includes('bash'), false);

    // 入站消息 → Agent → wx_remember 工具 → 工具结果 → 最终回复经 outbox 入队；规则不参与
    assert.equal((await send('CALL wx_remember {"key":"city","content":"杭州"}')).statusCode, 200);
    await ctx.bridge.agent.waitForIdle();
    const firstOutbox = latestOutbox();
    assert.ok(firstOutbox);
    assert.equal(firstOutbox.conversation_id, 'wxid_friend');
    assert.match(String(firstOutbox.content), /^工具结果：/);
    assert.match(String(firstOutbox.content), /杭州/);
    const firstMeta = JSON.parse(String(firstOutbox.meta_json));
    assert.ok(firstMeta.agent?.runId);
    assert.equal(String(firstMeta.agent.replyToMessageId).startsWith('msg_'), true);
    const memory = ctx.bridge.db.prepare(
      'SELECT * FROM user_memories WHERE account_id = ? AND wxid = ? AND key = ?',
    ).get(account.id, 'wxid_friend', 'city') as Record<string, unknown>;
    assert.equal(memory.content, '杭州');

    const runId = firstMeta.agent.runId as string;
    const run = await ctx.api('GET', `/api/agent/runs/${runId}`);
    assert.equal(run.statusCode, 200);
    assert.equal(run.json().run.status, 'completed');
    assert.equal(run.json().run.steps, 2);
    assert.equal(run.json().run.conversationId, 'wxid_friend');
    assert.equal(run.json().run.outboxId, firstOutbox.id);

    const sessions = await ctx.api('GET', `/api/agent/sessions?accountId=${account.id}`);
    assert.equal(sessions.statusCode, 200);
    const session = sessions.json().sessions.find((item: any) => item.conversationId === 'wxid_friend');
    assert.ok(session);
    const transcript = await ctx.api('GET', `/api/agent/sessions/${session.id}/messages`);
    assert.equal(transcript.statusCode, 200);
    assert.deepEqual(transcript.json().messages.map((m: any) => m.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(transcript.json().messages[1].toolCalls[0].function.name, 'wx_remember');
    assert.equal(transcript.json().messages[2].name, 'wx_remember');
    assert.match(transcript.json().messages[3].content, /杭州/);
    const fallbackCount = ctx.bridge.db.prepare("SELECT COUNT(*) AS c FROM outbox WHERE content = 'RULE_FALLBACK'").get() as { c: number };
    assert.equal(fallbackCount.c, 0);

    // 普通文本（无工具）走最终回答
    await send('你好');
    await ctx.bridge.agent.waitForIdle();
    assert.equal(latestOutbox()?.content, '收到：你好');
    assert.equal(latestOutbox()?.conversation_id, 'wxid_friend');

    // 群聊未 @ 也默认由 Agent 接收；@ 后仍由 Agent 接收并剥离提及，且不会落入规则
    const beforeGroup = countOutbox();
    await send('群里你好', {
      conversationId: 'room@chatroom', conversationName: '测试群', conversationType: 'group',
      senderId: 'wxid_member', senderName: '群友',
    });
    await ctx.bridge.agent.waitForIdle();
    assert.equal(countOutbox(), beforeGroup + 1);
    assert.equal(latestOutbox()?.conversation_id, 'room@chatroom');
    assert.equal(latestOutbox()?.content, '收到：群里你好');
    assert.ok(JSON.parse(String(latestOutbox()?.meta_json)).agent?.runId);
    await send('@小桥 你好', {
      conversationId: 'room@chatroom', conversationName: '测试群', conversationType: 'group',
      senderId: 'wxid_member', senderName: '群友',
    });
    await ctx.bridge.agent.waitForIdle();
    assert.equal(countOutbox(), beforeGroup + 2);
    assert.equal(latestOutbox()?.conversation_id, 'room@chatroom');
    assert.equal(latestOutbox()?.content, '收到：你好');
    assert.ok(JSON.parse(String(latestOutbox()?.meta_json)).agent?.runId);
    const fallbackAfterGroup = ctx.bridge.db.prepare("SELECT COUNT(*) AS c FROM outbox WHERE content = 'RULE_FALLBACK'").get() as { c: number };
    assert.equal(fallbackAfterGroup.c, 0);

    // 内置命令优先于 Agent：/whoami 直接由命令系统回复，不创建新的 agent run
    const runsBefore = (ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM agent_runs').get() as { c: number }).c;
    await send('/whoami');
    await ctx.bridge.agent.waitForIdle();
    assert.match(String(latestOutbox()?.content), /wxid：wxid_friend/);
    assert.equal(JSON.parse(String(latestOutbox()?.meta_json)).command, 'whoami');
    const runsAfter = (ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM agent_runs').get() as { c: number }).c;
    assert.equal(runsAfter, runsBefore);

    // 管理 API：不同步发送时不入队；deliver=true 时经 outbox 入队
    const beforeApi = countOutbox();
    const apiChat = await ctx.api('POST', '/api/agent/chat', {
      conversationId: 'wxid_api', senderId: 'wxid_api', senderName: 'API 用户', text: 'API 你好', deliver: false,
    });
    assert.equal(apiChat.statusCode, 200);
    assert.equal(apiChat.json().result.reply, '收到：API 你好');
    assert.equal(apiChat.json().result.steps, 1);
    assert.equal(countOutbox(), beforeApi);
    const apiDeliver = await ctx.api('POST', '/api/agent/chat', {
      conversationId: 'wxid_api', senderId: 'wxid_api', senderName: 'API 用户', text: 'API 发货通知', deliver: true,
    });
    assert.equal(apiDeliver.statusCode, 200);
    assert.equal(apiDeliver.json().result.reply, '收到：API 发货通知');
    assert.ok(apiDeliver.json().result.outboxId);
    const delivered = ctx.bridge.db.prepare('SELECT * FROM outbox WHERE id = ?').get(apiDeliver.json().result.outboxId) as Record<string, unknown>;
    assert.equal(delivered.conversation_id, 'wxid_api');
    assert.equal(JSON.parse(String(delivered.meta_json)).agent.runId, apiDeliver.json().result.runId);

    // 会话 reset 删除会话及其消息/运行记录（级联）
    const reset = await ctx.api('POST', `/api/agent/sessions/${session.id}/reset`);
    assert.equal(reset.statusCode, 200);
    assert.equal((await ctx.api('GET', `/api/agent/sessions/${session.id}/messages`)).statusCode, 404);
  } finally {
    await ctx.bridge.agent.waitForIdle();
    await ctx.close();
  }
});

test('Agent OpenAI-compatible provider：真实 HTTP 请求形状、Authorization、工具结果回传与最终回复', async () => {
  const requests: Array<{ url: string; headers: Record<string, unknown>; body: any }> = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ url: request.url || '', headers: request.headers as Record<string, unknown>, body });
      response.writeHead(200, { 'content-type': 'application/json' });
      if (requests.length === 1) {
        response.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'call_1',
                type: 'function',
                function: { name: 'wx_remember', arguments: JSON.stringify({ key: 'drink', content: '拿铁' }) },
              }],
            },
          }],
        }));
      } else {
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '已记住你爱喝拿铁' } }] }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: `http://127.0.0.1:${port}`,
      agentApiKey: 'test-agent-key-123',
      agentModel: 'test-model',
    },
  });
  try {
    await createMockAccount(ctx, { profile: 'balanced' });
    const custom = await ctx.api('PUT', '/api/agent/settings', {
      systemPrompt: 'CUSTOM_PROMPT_测试：回答要简洁，必须使用工具保存记忆。',
      temperature: 0.25,
      maxSteps: 3,
      historyLimit: 24,
    });
    assert.equal(custom.statusCode, 200, custom.body);
    const response = await ctx.api('POST', '/api/agent/chat', {
      conversationId: 'wxid_friend',
      senderId: 'wxid_friend',
      senderName: '阿明',
      text: '请记住我喜欢拿铁',
      deliver: false,
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json().result;
    assert.equal(result.reply, '已记住你爱喝拿铁');
    assert.equal(result.steps, 2);
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, 'wx_remember');
    assert.equal(result.toolCalls[0].ok, true);
    const memory = ctx.bridge.db.prepare(
      'SELECT content FROM user_memories WHERE wxid = ? AND key = ?',
    ).get('wxid_friend', 'drink') as { content: string };
    assert.equal(memory.content, '拿铁');

    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, '/chat/completions');
    assert.equal(requests[0].headers.authorization, 'Bearer test-agent-key-123');
    assert.equal(requests[0].body.model, 'test-model');
    assert.equal(requests[0].body.messages[0].role, 'system');
    assert.match(requests[0].body.messages[0].content, /CUSTOM_PROMPT_测试/);
    assert.equal(requests[0].body.temperature, 0.25);
    const names = requests[0].body.tools.map((tool: any) => tool.function.name);
    assert.ok(names.includes('wx_remember'));
    assert.ok(names.includes('read'));
    assert.equal(requests[0].body.tool_choice, 'auto');
    const secondMessages = requests[1].body.messages;
    assert.equal(secondMessages[secondMessages.length - 1].role, 'tool');
    assert.equal(secondMessages[secondMessages.length - 1].tool_call_id, 'call_1');
    assert.match(secondMessages[secondMessages.length - 1].content, /拿铁/);
  } finally {
    await ctx.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Agent 会话串行：并发 chat 共用队列，上下文与回复顺序不会交叉', async () => {
  let active = 0;
  let maxActive = 0;
  const requests: any[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const body = JSON.parse(raw);
      requests.push(body);
      const lastUser = [...body.messages].reverse().find((message: any) => message.role === 'user');
      const text = typeof lastUser?.content === 'string' ? lastUser.content : 'unknown';
      setTimeout(() => {
        active -= 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `reply-${text}` } }] }));
      }, requests.length === 1 ? 80 : 5);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: `http://127.0.0.1:${port}`,
      agentApiKey: 'test-agent-key-serialize',
      agentModel: 'test-model',
      agentMaxRetries: 0,
    },
  });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const first = ctx.bridge.agent.chat({
      accountId: account.id, conversationId: 'wxid_serial_chat', text: 'A', deliver: false,
    });
    const second = ctx.bridge.agent.chat({
      accountId: account.id, conversationId: 'wxid_serial_chat', text: 'B', deliver: false,
    });
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.reply, 'reply-A');
    assert.equal(two.reply, 'reply-B');
    assert.equal(maxActive, 1);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].messages.at(-1).content, 'A');
    assert.equal(requests[1].messages.at(-1).content, 'B');
    assert.equal(requests[1].messages.at(-2).role, 'assistant');
    assert.equal(requests[1].messages.at(-2).content, 'reply-A');
    assert.equal(requests[1].messages.filter((message: any) => message.role === 'user').length, 2);
  } finally {
    await ctx.bridge.agent.waitForIdle();
    await ctx.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Agent 会话重置：取消在途工具产生的待发消息', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    let toolStartedResolve: (() => void) | undefined;
    const toolStarted = new Promise<void>((resolve) => { toolStartedResolve = resolve; });
    let releaseTool: (() => void) | undefined;
    const internal = ctx.bridge.agent as unknown as {
      toolMap: Map<string, { execute: (args: Record<string, unknown>, context: { accountId: string; runId: string; sessionId: string }) => Promise<string> }>;
    };
    const tool = internal.toolMap.get('wx_remember');
    assert.ok(tool);
    tool.execute = async (_args, context) => {
      toolStartedResolve?.();
      await new Promise<void>((resolve) => { releaseTool = resolve; });
      const item = ctx.bridge.outbox.enqueue({
        accountId: context.accountId,
        conversationId: 'wxid_reset_tool',
        content: '会话重置后不应发送',
        source: 'api',
        meta: { agent: { runId: context.runId, sessionId: context.sessionId, tool: 'wx_remember' } },
      });
      return `queued:${item.id}`;
    };
    const pending = ctx.bridge.agent.chat({
      accountId: account.id,
      conversationId: 'wxid_reset_tool',
      text: 'CALL wx_remember {"key":"reset","content":"reset"}',
      deliver: false,
    });
    await toolStarted;
    const session = ctx.bridge.db.prepare(
      "SELECT id FROM agent_sessions WHERE account_id = ? AND conversation_id = 'wxid_reset_tool'",
    ).get(account.id) as { id: string };
    const reset = await ctx.api('POST', `/api/agent/sessions/${session.id}/reset`, {});
    assert.equal(reset.statusCode, 200, reset.body);
    await waitFor(() => releaseTool !== undefined);
    releaseTool!();
    await assert.rejects(pending, (error: any) => error?.code === 'agent_run_cancelled');
    const rows = ctx.bridge.db.prepare(
      "SELECT status, reason FROM outbox WHERE account_id = ? AND conversation_id = 'wxid_reset_tool'",
    ).all(account.id) as Array<{ status: string; reason: string | null }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'cancelled');
    assert.equal(rows[0].reason, 'session_reset');
    assert.equal((ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM agent_sessions WHERE id = ?').get(session.id) as { c: number }).c, 0);
  } finally {
    await ctx.close();
  }
});

test('Agent 取消：账号登出时终止运行中的任务并阻止回复投递', async () => {
  let respond: (() => void) | null = null;
  let arrivedResolve: (() => void) | undefined;
  const arrived = new Promise<void>((resolve) => { arrivedResolve = resolve; });
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      void raw;
      respond = () => {
        if (response.writableEnded) return;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '登出后不应发送的回复' } }] }));
      };
      arrivedResolve?.();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: `http://127.0.0.1:${port}`,
      agentApiKey: 'test-agent-key-cancel',
      agentModel: 'test-model',
      agentMaxRetries: 0,
    },
  });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const pending = ctx.bridge.agent.chat({
      accountId: account.id,
      conversationId: 'wxid_cancel_on_logout',
      text: '运行中被取消',
      deliver: true,
    });
    await arrived;
    await waitFor(() => respond !== null);
    assert.equal(ctx.bridge.agent.cancelRunsForAccount(account.id), 1);
    respond!();
    await assert.rejects(pending, (error: any) => error?.code === 'agent_run_cancelled');
    const run = ctx.bridge.db.prepare(
      'SELECT status, error, outbox_id FROM agent_runs WHERE account_id = ? ORDER BY created_at DESC LIMIT 1',
    ).get(account.id) as { status: string; error: string | null; outbox_id: string | null };
    assert.equal(run.status, 'failed');
    assert.match(String(run.error), /账号已登出/);
    assert.equal(run.outbox_id, null);
    const outboxCount = (ctx.bridge.db.prepare(
      "SELECT COUNT(*) AS c FROM outbox WHERE account_id = ? AND conversation_id = 'wxid_cancel_on_logout'",
    ).get(account.id) as { c: number }).c;
    assert.equal(outboxCount, 0);
  } finally {
    if (respond) (respond as () => void)();
    await ctx.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Agent 取消：工具执行中途取消不留下孤立 tool_calls，后续会话可继续', async () => {
  let releaseTool: (() => void) | null = null;
  let toolArrivedResolve: (() => void) | undefined;
  const toolArrived = new Promise<void>((resolve) => { toolArrivedResolve = resolve; });
  const slowToolServer = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      releaseTool = () => {
        if (response.writableEnded) return;
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('slow-tool-response');
      };
      toolArrivedResolve?.();
    });
  });
  await new Promise<void>((resolve) => slowToolServer.listen(0, '127.0.0.1', () => resolve()));
  const toolPort = (slowToolServer.address() as AddressInfo).port;
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const pending = ctx.bridge.agent.chat({
      accountId: account.id,
      conversationId: 'wxid_cancel_tool',
      text: `CALL web_fetch {"url":"http://127.0.0.1:${toolPort}/slow"}`,
      deliver: false,
    });
    await toolArrived;
    await waitFor(() => releaseTool !== null);
    assert.equal(ctx.bridge.agent.cancelRunsForAccount(account.id), 1);
    releaseTool!();
    await assert.rejects(pending, (error: any) => error?.code === 'agent_run_cancelled');

    const session = ctx.bridge.db.prepare(
      "SELECT id FROM agent_sessions WHERE account_id = ? AND conversation_id = 'wxid_cancel_tool'",
    ).get(account.id) as { id: string };
    const afterCancel = ctx.bridge.db.prepare(
      'SELECT role, tool_calls_json FROM agent_messages WHERE session_id = ? ORDER BY rowid',
    ).all(session.id) as Array<{ role: string; tool_calls_json: string | null }>;
    assert.deepEqual(afterCancel.map((row) => row.role), ['user']);
    assert.equal(afterCancel.some((row) => Boolean(row.tool_calls_json)), false);

    const next = await ctx.bridge.agent.chat({
      accountId: account.id,
      conversationId: 'wxid_cancel_tool',
      text: '继续正常回复',
      deliver: false,
    });
    assert.equal(next.reply, '收到：继续正常回复');
    const afterNext = ctx.bridge.db.prepare(
      'SELECT role, tool_calls_json FROM agent_messages WHERE session_id = ? ORDER BY rowid',
    ).all(session.id) as Array<{ role: string; tool_calls_json: string | null }>;
    assert.deepEqual(afterNext.map((row) => row.role), ['user', 'user', 'assistant']);
    assert.equal(afterNext.some((row) => Boolean(row.tool_calls_json)), false);
  } finally {
    if (releaseTool) (releaseTool as () => void)();
    await ctx.close();
    slowToolServer.closeAllConnections?.();
    await new Promise<void>((resolve) => slowToolServer.close(() => resolve()));
  }
});

test('Agent 取消：工具在账号登出后完成入队也会清理迟到消息', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    let toolStartedResolve: (() => void) | undefined;
    const toolStarted = new Promise<void>((resolve) => { toolStartedResolve = resolve; });
    let releaseTool: (() => void) | undefined;
    const internal = ctx.bridge.agent as unknown as {
      toolMap: Map<string, { execute: (args: Record<string, unknown>, context: { accountId: string; runId: string; sessionId: string }) => Promise<string> }>;
    };
    const tool = internal.toolMap.get('wx_remember');
    assert.ok(tool);
    tool.execute = async (_args, context) => {
      toolStartedResolve?.();
      await new Promise<void>((resolve) => { releaseTool = resolve; });
      const item = ctx.bridge.outbox.enqueue({
        accountId: context.accountId,
        conversationId: 'wxid_late_tool',
        content: '工具在取消后才入队的消息',
        source: 'api',
        meta: { agent: { runId: context.runId, sessionId: context.sessionId, tool: 'wx_remember' } },
      });
      return `queued:${item.id}`;
    };
    const pending = ctx.bridge.agent.chat({
      accountId: account.id,
      conversationId: 'wxid_late_tool',
      text: 'CALL wx_remember {"key":"late","content":"late"}',
      deliver: false,
    });
    await toolStarted;
    await waitFor(() => releaseTool !== undefined);
    assert.equal(ctx.bridge.agent.cancelRunsForAccount(account.id), 1);
    releaseTool!();
    await assert.rejects(pending, (error: any) => error?.code === 'agent_run_cancelled');
    const rows = ctx.bridge.db.prepare(
      "SELECT status, reason FROM outbox WHERE account_id = ? AND conversation_id = 'wxid_late_tool'",
    ).all(account.id) as Array<{ status: string; reason: string | null }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'cancelled');
    assert.equal(rows[0].reason, 'agent_run_cancelled');
  } finally {
    await ctx.close();
  }
});

test('wx-bridge 能力工具：发送、会话/消息查询、画像读取与更新', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'wxid_friend');
    let seq = 0;
    const send = async (content: string) => {
      await ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
        conversationId: 'wxid_friend',
        conversationType: 'private',
        senderId: 'wxid_friend',
        senderName: '阿明',
        kind: 'text',
        content,
        externalId: `wx-tool-${++seq}`,
      });
      await ctx.bridge.agent.waitForIdle();
      return ctx.bridge.db.prepare('SELECT * FROM outbox WHERE account_id = ? ORDER BY rowid DESC LIMIT 1').get(account.id) as Record<string, unknown>;
    };

    let outbox = await send('CALL wx_update_profile {"note":"偏好简洁","tags":["VIP","朋友"]}');
    assert.match(String(outbox.content), /偏好简洁/);
    const profile = ctx.bridge.db.prepare('SELECT note, tags_json FROM users WHERE account_id = ? AND wxid = ?')
      .get(account.id, 'wxid_friend') as { note: string; tags_json: string };
    assert.equal(profile.note, '偏好简洁');
    assert.deepEqual(JSON.parse(profile.tags_json), ['VIP', '朋友']);

    outbox = await send('CALL wx_get_user_profile {}');
    assert.match(String(outbox.content), /偏好简洁/);
    assert.match(String(outbox.content), /VIP/);

    outbox = await send('CALL wx_list_conversations {"limit":5}');
    assert.match(String(outbox.content), /wxid_friend/);
    assert.match(String(outbox.content), /阿明/);

    outbox = await send('CALL wx_get_messages {"limit":3}');
    assert.match(String(outbox.content), /阿明/);

    outbox = await send('CALL wx_send_message {"conversation_id":"wxid_proactive","text":"主动通知测试"}');
    assert.match(String(outbox.content), /"queued":true/);
    const proactive = ctx.bridge.db.prepare(
      "SELECT * FROM outbox WHERE account_id = ? AND conversation_id = 'wxid_proactive' AND content = '主动通知测试'",
    ).get(account.id) as Record<string, unknown>;
    assert.ok(proactive);
    assert.equal(proactive.source, 'api');
    assert.equal(JSON.parse(String(proactive.meta_json)).agent.tool, 'wx_send_message');
  } finally {
    await ctx.bridge.agent.waitForIdle();
    await ctx.close();
  }
});

test('Agent 默认关闭/缺少 Key 时：工具目录显示 disabled，chat 返回 503 agent_unavailable', async () => {
  const ctx = await createTestApp();
  try {
    const tools = await ctx.api('GET', '/api/agent/tools');
    assert.equal(tools.statusCode, 200);
    assert.equal(tools.json().enabled, false);
    const chat = await ctx.api('POST', '/api/agent/chat', { conversationId: 'wxid_x', text: '你好' });
    assert.equal(chat.statusCode, 503);
    assert.equal(chat.json().error.code, 'agent_unavailable');
  } finally {
    await ctx.close();
  }
});

test('Agent LLM 重试：5xx 自动重试后成功，最终只记录一次回复', async () => {
  let calls = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      calls += 1;
      if (calls === 1) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'temporary provider failure' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '重试后成功' } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: `http://127.0.0.1:${port}`,
      agentApiKey: 'retry-test-key',
      agentModel: 'test-model',
      agentMaxRetries: 2,
    },
  });
  try {
    await createMockAccount(ctx, { profile: 'balanced' });
    const response = await ctx.api('POST', '/api/agent/chat', {
      conversationId: 'wxid_retry',
      senderId: 'wxid_retry',
      text: '请回答',
      deliver: false,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().result.reply, '重试后成功');
    assert.equal(calls, 2);
    const run = await ctx.api('GET', `/api/agent/runs/${response.json().result.runId}`);
    assert.equal(run.json().run.status, 'completed');
    assert.equal(run.json().run.steps, 1);
  } finally {
    await ctx.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Agent 发送者白名单：未列入的 wxid 不入队，命中白名单后才触发', async () => {
  const ctx = await createTestApp({
    overrides: { agentEnabled: true, agentProvider: 'mock', agentAllowedWxids: ['wxid_allowed'] },
  });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'wxid_other', 'wxid_allowed');
    let seq = 0;
    const send = async (senderId: string) => {
      await ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
        conversationId: senderId,
        conversationType: 'private',
        senderId,
        senderName: senderId,
        kind: 'text',
        content: '白名单测试',
        externalId: `allow-${++seq}`,
      });
      await ctx.bridge.agent.waitForIdle();
    };
    await send('wxid_other');
    assert.equal((ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM outbox').get() as { c: number }).c, 0);
    assert.equal((ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM agent_runs').get() as { c: number }).c, 0);
    await send('wxid_allowed');
    const outbox = ctx.bridge.db.prepare('SELECT * FROM outbox WHERE conversation_id = ?').get('wxid_allowed') as Record<string, unknown>;
    assert.equal(outbox.content, '收到：白名单测试');
    assert.equal((ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM agent_runs').get() as { c: number }).c, 1);
  } finally {
    await ctx.bridge.agent.waitForIdle();
    await ctx.close();
  }
});

test('Agent runs API：按账号/会话过滤，返回状态、回复、steps 与投递错误', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'wxid_runs_a');
    const first = await ctx.api('POST', '/api/dev/accounts/' + account.id + '/inbound', {
      conversationId: 'wxid_runs_a',
      conversationType: 'private',
      senderId: 'wxid_runs_a',
      senderName: '运行测试',
      kind: 'text',
      content: '你好',
      externalId: 'runs-in-1',
    });
    assert.equal(first.statusCode, 200, first.body);
    await ctx.bridge.agent.waitForIdle();
    const second = await ctx.api('POST', '/api/agent/chat', {
      accountId: account.id,
      conversationId: 'wxid_runs_b',
      senderId: 'wxid_runs_b',
      senderName: '手动运行',
      text: '第二次运行',
      deliver: false,
    });
    assert.equal(second.statusCode, 200, second.body);
    const sessionId = second.json().result.sessionId;
    const all = await ctx.api('GET', `/api/agent/runs?accountId=${account.id}&limit=20`);
    assert.equal(all.statusCode, 200, all.body);
    const runs = all.json().runs as Array<Record<string, unknown>>;
    assert.equal(runs.length, 2);
    assert.equal(runs[0].conversationId, 'wxid_runs_b');
    assert.equal(runs[0].status, 'completed');
    assert.equal(runs[0].deliver, false);
    assert.equal(runs[0].outboxId, null);
    assert.equal(runs[1].sessionId, runs[1].sessionId);
    const filtered = await ctx.api('GET', `/api/agent/runs?sessionId=${encodeURIComponent(sessionId)}&limit=20`);
    assert.equal(filtered.statusCode, 200, filtered.body);
    assert.equal(filtered.json().runs.length, 1);
    assert.equal(filtered.json().runs[0].conversationId, 'wxid_runs_b');
    const byConversation = await ctx.api('GET', `/api/agent/runs?accountId=${account.id}&conversationId=wxid_runs_a&limit=20`);
    assert.equal(byConversation.statusCode, 200, byConversation.body);
    assert.equal(byConversation.json().runs.length, 1);
    assert.equal(byConversation.json().runs[0].conversationId, 'wxid_runs_a');
    const missing = await ctx.api('GET', '/api/agent/runs?accountId=missing-account');
    assert.equal(missing.statusCode, 404);
  } finally {
    await ctx.bridge.agent.waitForIdle();
    await ctx.close();
  }
});

test('Agent 投递失败：账号暂停导致最终回复未入队时运行标为失败并保留回复', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const paused = await ctx.api('POST', `/api/accounts/${account.id}/pause`);
    assert.equal(paused.statusCode, 200, paused.body);
    const response = await ctx.api('POST', '/api/agent/chat', {
      accountId: account.id,
      conversationId: 'wxid_paused_delivery',
      senderId: 'wxid_paused_delivery',
      text: '暂停时生成的回复',
      deliver: true,
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json().result;
    assert.match(result.reply, /暂停时生成的回复/);
    assert.match(result.deliveryError, /暂停/);
    const run = (await ctx.api('GET', `/api/agent/runs/${result.runId}`)).json().run;
    assert.equal(run.status, 'failed');
    assert.match(run.error, /暂停/);
    assert.match(run.deliveryError, /暂停/);
    assert.match(run.reply, /暂停时生成的回复/);
    assert.equal(run.outboxId, null);
    const stillPaused = await ctx.api('POST', `/api/agent/runs/${result.runId}/retry-delivery`);
    assert.equal(stillPaused.statusCode, 200, stillPaused.body);
    assert.match(stillPaused.json().deliveryError, /暂停/);
    assert.equal(stillPaused.json().outboxIds.length, 0);

    await ctx.api('POST', `/api/accounts/${account.id}/resume`);
    const retried = await ctx.api('POST', `/api/agent/runs/${result.runId}/retry-delivery`);
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(retried.json().deliveryError, undefined);
    assert.equal(retried.json().outboxIds.length, 1);
    assert.equal(retried.json().run.status, 'completed');
    assert.equal(retried.json().run.deliveryError, null);
    assert.equal(retried.json().run.error, null);
    assert.ok(retried.json().run.outboxId);
    const outboxItems = (await ctx.api('GET', `/api/outbox?accountId=${account.id}&conversationId=wxid_paused_delivery`)).json().items;
    assert.equal(outboxItems.length, 1);
    assert.equal(outboxItems[0].id, retried.json().run.outboxId);
    const duplicate = await ctx.api('POST', `/api/agent/runs/${result.runId}/retry-delivery`);
    assert.equal(duplicate.statusCode, 409);
  } finally {
    await ctx.close();
  }
});

test('Agent 上下文身份：群聊历史 user 前缀区分成员，当前消息保持原文', async () => {
  const requests: any[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      requests.push(JSON.parse(raw || '{}'));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: `reply-${requests.length}` } }],
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: `http://127.0.0.1:${port}`,
      agentApiKey: 'ctx-identity-key',
      agentModel: 'test-model',
      agentMaxRetries: 0,
    },
  });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'room_ctx_identity@chatroom');
    const send = async (senderId: string, senderName: string, content: string, externalId: string) => {
      const response = await ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
        conversationId: 'room_ctx_identity@chatroom',
        conversationType: 'group',
        conversationName: '上下文群',
        senderId,
        senderName,
        kind: 'text',
        content,
        externalId,
      });
      assert.equal(response.statusCode, 200, response.body);
      await ctx.bridge.agent.waitForIdle();
    };
    await send('wxid_member_a', '成员甲', '第一句', 'ctx-group-1');
    await send('wxid_member_b', '成员乙', '第二句', 'ctx-group-2');
    assert.equal(requests.length, 2);
    const secondMessages = requests[1].messages as any[];
    const oldUser = secondMessages.find(
      (message: any) => message.role === 'user' && typeof message.content === 'string' && message.content.includes('第一句'),
    );
    assert.ok(oldUser);
    assert.equal(oldUser.content, '[群成员：成员甲（wxid_member_a）]\n第一句');
    assert.ok(secondMessages.some((message: any) => message.role === 'assistant' && message.content === 'reply-1'));
    const userMessages = secondMessages.filter((message: any) => message.role === 'user');
    assert.equal(userMessages.at(-1).content, '第二句');
    assert.match(secondMessages[0].content, /\[上下文说明\]/);
  } finally {
    await ctx.bridge.agent.waitForIdle();
    await ctx.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Agent 上下文身份：本人手机消息按 self 导入且去重，Agent 外发不重复进入上下文', async () => {
  const requests: any[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      requests.push(JSON.parse(raw || '{}'));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: `reply-${requests.length}` } }],
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: `http://127.0.0.1:${port}`,
      agentApiKey: 'ctx-self-key',
      agentModel: 'test-model',
      agentMaxRetries: 0,
    },
  });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const fullAccount = ctx.bridge.accounts.get(account.id);
    assert.ok(fullAccount.wxid);
    const selfMessage = ctx.bridge.messages.recordOutbound(fullAccount, {
      conversationId: 'wxid_self_ctx',
      conversationType: 'private',
      content: '手机端本人消息',
      kind: 'text',
      role: 'user',
    });
    ctx.bridge.messages.recordOutbound(fullAccount, {
      conversationId: 'wxid_self_ctx',
      conversationType: 'private',
      content: 'AGENT_OUTBOUND_EXCLUDED',
      kind: 'text',
      role: 'agent',
    });
    const first = await ctx.bridge.agent.chat({
      accountId: account.id,
      conversationId: 'wxid_self_ctx',
      senderId: 'wxid_peer_ctx',
      senderName: '对方',
      text: '请回复',
      deliver: false,
    });
    assert.equal(first.reply, 'reply-1');
    const firstMessages = requests[0].messages as any[];
    const imported = firstMessages.find(
      (message: any) => message.role === 'user' && typeof message.content === 'string' && message.content.includes('手机端本人消息'),
    );
    assert.ok(imported);
    assert.equal(
      imported.content,
      `[账号本人/其他设备：${fullAccount.nickname || fullAccount.name}（${fullAccount.wxid}）]\n手机端本人消息`,
    );
    assert.equal(JSON.stringify(firstMessages).includes('AGENT_OUTBOUND_EXCLUDED'), false);
    assert.equal(firstMessages.filter((message: any) => message.role === 'user').at(-1).content, '请回复');
    const syncedCount = () => (ctx.bridge.db.prepare(
      'SELECT COUNT(*) AS c FROM agent_messages WHERE session_id = ? AND source_message_id = ?',
    ).get(first.sessionId, selfMessage.id) as { c: number }).c;
    assert.equal(syncedCount(), 1);
    const synced = ctx.bridge.db.prepare(
      'SELECT role, sender_id, sender_name, sender_kind, source_message_id FROM agent_messages WHERE session_id = ? AND source_message_id = ?',
    ).get(first.sessionId, selfMessage.id) as Record<string, unknown>;
    assert.equal(synced.role, 'user');
    assert.equal(synced.sender_id, fullAccount.wxid);
    assert.equal(synced.sender_kind, 'self');
    assert.equal(synced.source_message_id, selfMessage.id);

    const second = await ctx.bridge.agent.chat({
      accountId: account.id,
      conversationId: 'wxid_self_ctx',
      senderId: 'wxid_peer_ctx',
      senderName: '对方',
      text: '第二轮',
      deliver: false,
    });
    assert.equal(second.reply, 'reply-2');
    assert.equal(syncedCount(), 1);
    const secondMessages = requests[1].messages as any[];
    assert.equal(secondMessages.filter(
      (message: any) => message.role === 'user' && typeof message.content === 'string' && message.content.includes('手机端本人消息'),
    ).length, 1);
    assert.equal(JSON.stringify(secondMessages).includes('AGENT_OUTBOUND_EXCLUDED'), false);
  } finally {
    await ctx.bridge.agent.waitForIdle();
    await ctx.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Agent 上下文容量：超预算时摘要旧历史、保留当前消息与工具配对并截断超长内容', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const internal = ctx.bridge.agent as unknown as {
      buildContext: (system: string, history: LlmMessage[], budget: number) => LlmMessage[];
    };
    const history: LlmMessage[] = [
      { role: 'user', content: `早期问题-ALPHA-${'旧'.repeat(1400)}` },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_old',
          type: 'function',
          function: { name: 'wx_get_messages', arguments: JSON.stringify({ limit: 5, padding: 'x'.repeat(900) }) },
        }],
      },
      { role: 'tool', tool_call_id: 'call_old', name: 'wx_get_messages', content: `早期工具结果-OLD-TOOL-${'y'.repeat(2000)}` },
      { role: 'assistant', content: `早期回答-OLD-ANSWER-${'z'.repeat(800)}` },
      { role: 'user', content: '最近问题-BETA' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_recent',
          type: 'function',
          function: { name: 'wx_remember', arguments: JSON.stringify({ key: 'k', content: 'v' }) },
        }],
      },
      { role: 'tool', tool_call_id: 'call_recent', name: 'wx_remember', content: '最近工具结果-KEEP' },
      { role: 'assistant', content: '最近回答-KEEP-ANSWER' },
      { role: 'user', content: '当前问题-CURRENT' },
    ];
    const estimate = (messages: LlmMessage[]) => messages.reduce((total, message) => {
      let size = 24;
      if (typeof message.content === 'string') size += message.content.length;
      else if (Array.isArray(message.content)) {
        for (const part of message.content) size += part.type === 'text' ? part.text.length : 1600;
      }
      if (message.tool_calls) size += JSON.stringify(message.tool_calls).length;
      return total + size;
    }, 0);
    const out = internal.buildContext('SYS_PROMPT_ONLY', history, 4000);
    assert.ok(estimate(out) <= 4000, `context estimate ${estimate(out)} exceeds budget`);
    assert.equal(out[0].role, 'system');
    assert.equal(out[0].content, 'SYS_PROMPT_ONLY');
    const summary = out.find(
      (message) => message.role === 'system' && typeof message.content === 'string' && message.content.includes('[较早对话压缩摘要]'),
    );
    assert.ok(summary);
    assert.match(String(summary?.content), /ALPHA/);
    assert.match(String(summary?.content), /wx_get_messages/);
    assert.equal(out.at(-1)?.role, 'user');
    assert.equal(out.at(-1)?.content, '当前问题-CURRENT');
    const assistantCallIds = new Set(out.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? []));
    const toolCallIds = out.filter((message) => message.role === 'tool').map((message) => message.tool_call_id);
    for (const id of toolCallIds) assert.ok(assistantCallIds.has(id), `orphan tool result ${id}`);
    assert.equal(toolCallIds.includes('call_recent'), true);
    assert.equal(assistantCallIds.has('call_recent'), true);

    const huge = internal.buildContext('SYS_PROMPT_ONLY', [
      { role: 'user', content: `当前超长消息-HEAD-${'长'.repeat(10000)}-TAIL` },
    ], 4000);
    assert.equal(huge.at(-1)?.role, 'user');
    assert.ok(String(huge.at(-1)?.content).includes('当前超长消息-HEAD-'));
    assert.ok(String(huge.at(-1)?.content).includes('上下文已截断'));
    assert.ok(estimate(huge) <= 4000);
  } finally {
    await ctx.close();
  }
});

test('Agent 上下文容量：工具结果进入模型前按预算截断，落库仍保留完整审计文本', async () => {
  const requests: any[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw || '{}');
      requests.push(body);
      response.writeHead(200, { 'content-type': 'application/json' });
      if (requests.length === 1) {
        response.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'call_long',
                type: 'function',
                function: { name: 'wx_remember', arguments: JSON.stringify({ key: 'big', content: 'big' }) },
              }],
            },
          }],
        }));
      } else {
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '长结果已处理' } }] }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: `http://127.0.0.1:${port}`,
      agentApiKey: 'ctx-tool-budget-key',
      agentModel: 'test-model',
      agentMaxRetries: 0,
    },
  });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const settings = await ctx.api('PUT', '/api/agent/settings', { contextMaxChars: 4000, maxSteps: 2 });
    assert.equal(settings.statusCode, 200, settings.body);
    assert.equal(settings.json().contextMaxChars, 4000);
    const internal = ctx.bridge.agent as unknown as {
      toolMap: Map<string, { execute: (...args: any[]) => Promise<string> }>;
    };
    const tool = internal.toolMap.get('wx_remember');
    assert.ok(tool);
    tool.execute = async () => `TOOL_LONG_HEAD_${'x'.repeat(6000)}_TOOL_LONG_TAIL`;
    const result = await ctx.bridge.agent.chat({
      accountId: account.id,
      conversationId: 'wxid_tool_budget',
      senderId: 'wxid_tool_budget',
      text: '调用工具',
      deliver: false,
    });
    assert.equal(result.reply, '长结果已处理');
    assert.equal(requests.length, 2);
    const toolMessage = requests[1].messages.at(-1);
    assert.equal(toolMessage.role, 'tool');
    assert.ok(toolMessage.content.length <= 500, `tool context length ${toolMessage.content.length}`);
    assert.match(toolMessage.content, /上下文已截断/);
    const stored = ctx.bridge.db.prepare(
      "SELECT content FROM agent_messages WHERE session_id = ? AND role = 'tool'",
    ).get(result.sessionId) as { content: string };
    assert.ok(stored.content.length > toolMessage.content.length);
    assert.ok(stored.content.includes('TOOL_LONG_HEAD_'));
  } finally {
    await ctx.bridge.agent.waitForIdle();
    await ctx.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Agent 步数上限：0 表示无上限，可连续超过旧 12 步限制后完成', async () => {
  let calls = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      calls += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      if (calls <= 13) {
        response.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: `call_${calls}`,
                type: 'function',
                function: {
                  name: 'wx_remember',
                  arguments: JSON.stringify({ key: `loop_${calls}`, content: `第 ${calls} 步` }),
                },
              }],
            },
          }],
        }));
      } else {
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '循环结束' } }] }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const ctx = await createTestApp({
    overrides: {
      agentEnabled: true,
      agentProvider: 'openai',
      agentBaseUrl: `http://127.0.0.1:${port}`,
      agentApiKey: 'ctx-step-limit-key',
      agentModel: 'test-model',
      agentMaxRetries: 0,
    },
  });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const settings = await ctx.api('PUT', '/api/agent/settings', { maxSteps: 0 });
    assert.equal(settings.statusCode, 200, settings.body);
    assert.equal(settings.json().maxSteps, 0);
    const result = await ctx.bridge.agent.chat({
      accountId: account.id,
      conversationId: 'wxid_unlimited_steps',
      senderId: 'wxid_unlimited_steps',
      text: '无限步数测试',
      deliver: false,
    });
    assert.equal(result.reply, '循环结束');
    assert.equal(result.steps, 14);
    assert.equal(result.toolCalls.length, 13);
    assert.equal(calls, 14);
  } finally {
    await ctx.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Agent 上下文容量：0 表示无上限，不压缩、不截断、不生成摘要', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const internal = ctx.bridge.agent as unknown as {
      buildContext: (system: string, history: LlmMessage[], budget: number) => LlmMessage[];
    };
    const huge = '长'.repeat(1_200_000);
    const history: LlmMessage[] = [
      { role: 'user', content: `历史-${huge}` },
      { role: 'assistant', content: `答复-${huge}` },
      { role: 'user', content: '当前消息' },
    ];
    const out = internal.buildContext('完整系统提示', history, 0);
    assert.equal(out.length, 4);
    assert.equal(out[0].content, '完整系统提示');
    assert.equal(out[1].content, history[0].content);
    assert.equal(out[2].content, history[1].content);
    assert.equal(out[3].content, '当前消息');
    assert.equal(out.some((message) => typeof message.content === 'string' && message.content.includes('较早对话压缩摘要')), false);
    const unlimited = await ctx.api('PUT', '/api/agent/settings', { contextMaxChars: 0 });
    assert.equal(unlimited.statusCode, 200, unlimited.body);
    const internalLimit = ctx.bridge.agent as unknown as { contextToolResultLimit: (system: string) => number };
    assert.equal(internalLimit.contextToolResultLimit('完整系统提示'), Number.POSITIVE_INFINITY);
  } finally {
    await ctx.close();
  }
});
