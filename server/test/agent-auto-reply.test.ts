import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockAccount, createTestApp, enableAutoReplyConversations, inbound, listOutbox, waitFor } from './helpers.js';

test('Agent 自动回复：新会话默认关闭；显式开启的会话群聊无需 @；关闭全局后 Agent 与规则都不再自动回复', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx);
    const tools = await ctx.api('GET', '/api/agent/tools');
    assert.equal(tools.statusCode, 200);
    assert.equal(tools.json().autoReply, true);
    const settings = await ctx.api('GET', '/api/agent/settings');
    assert.equal(settings.json().autoReply, true);
    assert.equal(settings.json().available, true);
    assert.equal(settings.json().systemPrompt, '');
    assert.equal(settings.json().temperature, 0.7);
    assert.equal(settings.json().maxSteps, 6);
    assert.equal(settings.json().historyLimit, 30);
    assert.equal(settings.json().contextMaxChars, 20000);

    // 新群聊默认关闭：即使全局默认开启，新群首条消息也不会触发 Agent 或规则
    const newGroup = await inbound(ctx, account.id, {
      conversationId: 'room_auto@chatroom', conversationType: 'group', conversationName: '自动群',
      senderId: 'wxid_member_auto', senderName: '群友', content: '新群默认不自动回复',
    });
    assert.ok(newGroup.statusCode >= 200 && newGroup.statusCode < 300, newGroup.body);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await listOutbox(ctx, `?accountId=${account.id}`)).items.some((item: any) => item.conversationId === 'room_auto@chatroom'), false);
    const newPolicy = (await ctx.api('GET', `/api/agent/conversation-replies?accountId=${account.id}`)).json()
      .items.find((item: any) => item.conversationId === 'room_auto@chatroom');
    assert.equal(newPolicy.mode, 'off');
    assert.equal(newPolicy.effective, false);

    // 在回复管理中显式开启该群后，不带 @ 也会自动接入 Agent 并生成待发送回复
    enableAutoReplyConversations(ctx, account.id, 'room_auto@chatroom');
    const group = await inbound(ctx, account.id, {
      conversationId: 'room_auto@chatroom', conversationType: 'group', conversationName: '自动群',
      senderId: 'wxid_member_auto', senderName: '群友', content: '不@也要自动回复',
    });
    assert.ok(group.statusCode >= 200 && group.statusCode < 300, group.body);
    const groupReply = await waitFor(async () => {
      const { items } = await listOutbox(ctx, `?accountId=${account.id}&status=pending`);
      return items.find((item: any) => item.conversationId === 'room_auto@chatroom' && item.source === 'api');
    }, 5000);
    assert.ok(groupReply.content.length > 0);
    const sessions = (await ctx.api('GET', `/api/agent/sessions?accountId=${account.id}`)).json().sessions;
    assert.ok(sessions.some((session: any) => session.conversationId === 'room_auto@chatroom'));

    // 关闭全局自动回复；规则仍然存在，但两者都不应再自动回复
    const off = await ctx.api('PUT', '/api/agent/settings', { autoReply: false });
    assert.equal(off.statusCode, 200);
    assert.equal(off.json().autoReply, false);
    assert.equal((await ctx.api('GET', '/api/agent/settings')).json().autoReply, false);

    // 自定义系统提示词与运行参数持久化；修改自定义项不改变自动回复开关
    const custom = await ctx.api('PUT', '/api/agent/settings', {
      systemPrompt: '  你是测试自定义助手，回复保持简洁。  ',
      temperature: 0.2,
      maxSteps: 8,
      historyLimit: 40,
      contextMaxChars: 40000,
    });
    assert.equal(custom.statusCode, 200, custom.body);
    assert.equal(custom.json().systemPrompt, '你是测试自定义助手，回复保持简洁。');
    assert.equal(custom.json().temperature, 0.2);
    assert.equal(custom.json().maxSteps, 8);
    assert.equal(custom.json().historyLimit, 40);
    assert.equal(custom.json().contextMaxChars, 40000);
    assert.equal(custom.json().autoReply, false);
    const customReload = (await ctx.api('GET', '/api/agent/settings')).json();
    assert.equal(customReload.systemPrompt, '你是测试自定义助手，回复保持简洁。');
    assert.equal(customReload.temperature, 0.2);
    assert.equal(customReload.maxSteps, 8);
    assert.equal(customReload.historyLimit, 40);
    assert.equal(customReload.contextMaxChars, 40000);
    assert.equal(customReload.autoReply, false);
    assert.equal((await ctx.api('PUT', '/api/agent/settings', {})).statusCode, 422);
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { temperature: 3 })).statusCode, 422);
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { maxSteps: 201 })).statusCode, 422);
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { maxSteps: -1 })).statusCode, 422);
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { historyLimit: 201 })).statusCode, 422);
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { contextMaxChars: -1 })).statusCode, 422);
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { contextMaxChars: 1_000_001 })).statusCode, 422);
    const unlimited = await ctx.api('PUT', '/api/agent/settings', { maxSteps: 0, contextMaxChars: 0 });
    assert.equal(unlimited.statusCode, 200, unlimited.body);
    assert.equal(unlimited.json().maxSteps, 0);
    assert.equal(unlimited.json().contextMaxChars, 0);
    const maxed = await ctx.api('PUT', '/api/agent/settings', { maxSteps: 200, contextMaxChars: 1_000_000 });
    assert.equal(maxed.statusCode, 200, maxed.body);
    assert.equal(maxed.json().maxSteps, 200);
    assert.equal(maxed.json().contextMaxChars, 1_000_000);
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { systemPrompt: 'x'.repeat(12001) })).statusCode, 422);
    assert.equal((await ctx.api('GET', '/api/agent/tools')).json().autoReply, false);
    const rule = await ctx.api('POST', '/api/rules', { name: '全局开关测试', matchType: 'any', replyText: '规则不应回复', scope: 'all' });
    assert.equal(rule.statusCode, 201, rule.body);

    const before = (await listOutbox(ctx, `?accountId=${account.id}`)).items.length;
    await inbound(ctx, account.id, {
      conversationId: 'wxid_private_auto', conversationType: 'private', conversationName: '朋友',
      senderId: 'wxid_private_auto', senderName: '朋友', content: '关闭后不要自动回复',
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const afterOff = (await listOutbox(ctx, `?accountId=${account.id}`)).items;
    assert.equal(afterOff.length, before);
    assert.equal(afterOff.some((item: any) => item.conversationId === 'wxid_private_auto'), false);

    // 关闭自动回复不影响管理端手动和 Agent 对话（deliver=false 不进入外发队列）
    const manual = await ctx.api('POST', '/api/agent/chat', {
      accountId: account.id, conversationId: 'filehelper', text: '控制台手动测试', deliver: false,
    });
    assert.equal(manual.statusCode, 200, manual.body);
    assert.equal((await listOutbox(ctx, `?accountId=${account.id}`)).items.length, before);

    // 重新开启全局后，将私聊显式恢复为跟随全局：自动接入 Agent 并生成回复
    const on = await ctx.api('PUT', '/api/agent/settings', { autoReply: true });
    assert.equal(on.json().autoReply, true);
    const followGlobal = await ctx.api('PUT', '/api/agent/conversation-replies', {
      accountId: account.id, conversationId: 'wxid_private_auto', mode: 'inherit',
    });
    assert.equal(followGlobal.statusCode, 200, followGlobal.body);
    assert.equal(followGlobal.json().effective, true);
    await inbound(ctx, account.id, {
      conversationId: 'wxid_private_auto', conversationType: 'private', conversationName: '朋友',
      senderId: 'wxid_private_auto', senderName: '朋友', content: '开启后自动回复',
    });
    await waitFor(async () => {
      const { items } = await listOutbox(ctx, `?accountId=${account.id}&status=pending`);
      return items.some((item: any) => item.conversationId === 'wxid_private_auto' && item.source === 'api');
    }, 5000);

    const invalid = await ctx.api('PUT', '/api/agent/settings', { autoReply: 'yes' });
    assert.equal(invalid.statusCode, 422);
  } finally {
    await ctx.close();
  }
});
