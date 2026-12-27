import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockAccount, createTestApp, inbound, listOutbox, waitFor } from './helpers.js';

test('回复管理：新会话默认关闭、全局默认、单会话覆盖、优先级与批量设置', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx);
    const off = await ctx.api('PUT', '/api/agent/settings', { autoReply: false });
    assert.equal(off.statusCode, 200, off.body);

    const room1 = 'room_policy1@chatroom';
    const room2 = 'room_policy2@chatroom';
    const privateId = 'wxid_policy_private';
    await inbound(ctx, account.id, { conversationId: room1, conversationType: 'group', conversationName: '策略群一', senderId: 'wxid_m1', senderName: '甲', content: '全局关闭时默认不回复' });
    await inbound(ctx, account.id, { conversationId: room2, conversationType: 'group', conversationName: '策略群二', senderId: 'wxid_m2', senderName: '乙', content: '关闭群不发' });
    await inbound(ctx, account.id, { conversationId: privateId, conversationType: 'private', conversationName: '策略好友', senderId: privateId, senderName: '丙', content: '默认跟随全局' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const initialOutbox = (await listOutbox(ctx, `?accountId=${account.id}`)).items;
    assert.equal(initialOutbox.length, 0);

    const initial = await ctx.api('GET', `/api/agent/conversation-replies?accountId=${account.id}`);
    assert.equal(initial.statusCode, 200, initial.body);
    assert.equal(initial.json().globalAutoReply, false);
    const initialItems = initial.json().items as any[];
    assert.equal(initialItems.length >= 3, true);
    for (const id of [room1, room2, privateId]) {
      const item = initialItems.find((entry) => entry.conversationId === id);
      assert.ok(item, `缺少会话 ${id}`);
      // v15：新会话/群聊首次出现即写入 off，不再默认跟随全局自动回复
      assert.equal(item.mode, 'off');
      assert.equal(item.effective, false);
    }
    assert.equal(initialItems.find((entry) => entry.conversationId === room1).conversationType, 'group');
    assert.equal(initialItems.find((entry) => entry.conversationId === room1).name, '策略群一');
    assert.equal(initialItems.find((entry) => entry.conversationId === privateId).conversationType, 'private');

    // 全局关闭时单独开启某个群：仅该群自动回复
    const enableRoom1 = await ctx.api('PUT', '/api/agent/conversation-replies', { accountId: account.id, conversationId: room1, mode: 'on' });
    assert.equal(enableRoom1.statusCode, 200, enableRoom1.body);
    assert.equal(enableRoom1.json().mode, 'on');
    assert.equal(enableRoom1.json().effective, true);
    await inbound(ctx, account.id, { conversationId: room1, conversationType: 'group', conversationName: '策略群一', senderId: 'wxid_m1', senderName: '甲', content: '单独开启回复' });
    await inbound(ctx, account.id, { conversationId: room2, conversationType: 'group', conversationName: '策略群二', senderId: 'wxid_m2', senderName: '乙', content: '仍然是关闭的' });
    const room1Reply = await waitFor(async () => {
      const { items } = await listOutbox(ctx, `?accountId=${account.id}&status=pending`);
      return items.find((item: any) => item.conversationId === room1 && item.source === 'api');
    }, 5000);
    assert.ok(room1Reply);
    assert.equal((await listOutbox(ctx, `?accountId=${account.id}`)).items.some((item: any) => item.conversationId === room2), false);

    // 全局开启后单独关闭某个群：将私聊显式设为跟随全局，验证全局默认仍对已有会话生效
    await ctx.api('PUT', '/api/agent/conversation-replies', { accountId: account.id, conversationId: room2, mode: 'off' });
    await ctx.api('PUT', '/api/agent/conversation-replies', { accountId: account.id, conversationId: privateId, mode: 'inherit' });
    await ctx.api('PUT', '/api/agent/settings', { autoReply: true });
    const afterGlobalOn = (await ctx.api('GET', `/api/agent/conversation-replies?accountId=${account.id}`)).json();
    assert.equal(afterGlobalOn.globalAutoReply, true);
    assert.equal(afterGlobalOn.items.find((item: any) => item.conversationId === room1).effective, true);
    assert.equal(afterGlobalOn.items.find((item: any) => item.conversationId === room1).mode, 'on');
    assert.equal(afterGlobalOn.items.find((item: any) => item.conversationId === room2).effective, false);
    assert.equal(afterGlobalOn.items.find((item: any) => item.conversationId === room2).mode, 'off');
    assert.equal(afterGlobalOn.items.find((item: any) => item.conversationId === privateId).effective, true);
    assert.equal(afterGlobalOn.items.find((item: any) => item.conversationId === privateId).mode, 'inherit');
    await inbound(ctx, account.id, { conversationId: room2, conversationType: 'group', conversationName: '策略群二', senderId: 'wxid_m2', senderName: '乙', content: '单独关闭不回复' });
    await inbound(ctx, account.id, { conversationId: privateId, conversationType: 'private', conversationName: '策略好友', senderId: privateId, senderName: '丙', content: '跟随全局自动回复' });
    await waitFor(async () => {
      const { items } = await listOutbox(ctx, `?accountId=${account.id}&status=pending`);
      return items.some((item: any) => item.conversationId === privateId && item.source === 'api');
    }, 5000);
    assert.equal((await listOutbox(ctx, `?accountId=${account.id}`)).items.some((item: any) => item.conversationId === room2), false);

    // 全局开启后的全新私聊与群聊仍默认关闭；手动开启后才回复
    const newGroup = 'room_policy_new@chatroom';
    const newPrivate = 'wxid_policy_new_private';
    await inbound(ctx, account.id, { conversationId: newGroup, conversationType: 'group', conversationName: '新策略群', senderId: 'wxid_new_g', senderName: '新群友', content: '新群默认关' });
    await inbound(ctx, account.id, { conversationId: newPrivate, conversationType: 'private', conversationName: '新策略好友', senderId: newPrivate, senderName: '新好友', content: '新私聊默认关' });
    await new Promise((resolve) => setTimeout(resolve, 160));
    const afterNewConversations = (await listOutbox(ctx, `?accountId=${account.id}`)).items;
    assert.equal(afterNewConversations.some((item: any) => item.conversationId === newGroup || item.conversationId === newPrivate), false);
    const newConversationPolicies = (await ctx.api('GET', `/api/agent/conversation-replies?accountId=${account.id}`)).json().items;
    assert.equal(newConversationPolicies.find((item: any) => item.conversationId === newGroup).mode, 'off');
    assert.equal(newConversationPolicies.find((item: any) => item.conversationId === newPrivate).mode, 'off');
    await ctx.api('PUT', '/api/agent/conversation-replies', { accountId: account.id, conversationId: newPrivate, mode: 'on' });
    await inbound(ctx, account.id, { conversationId: newPrivate, conversationType: 'private', conversationName: '新策略好友', senderId: newPrivate, senderName: '新好友', content: '手动开启后回复' });
    await waitFor(async () => {
      const { items } = await listOutbox(ctx, `?accountId=${account.id}&status=pending`);
      return items.some((item: any) => item.conversationId === newPrivate && item.source === 'api');
    }, 5000);
    assert.equal((await listOutbox(ctx, `?accountId=${account.id}`)).items.some((item: any) => item.conversationId === newGroup), false);

    // 一键全部关闭 / 全部开启 / 全部跟随全局
    const bulkOff = await ctx.api('PUT', '/api/agent/conversation-replies/bulk', { accountId: account.id, mode: 'off' });
    assert.equal(bulkOff.statusCode, 200, bulkOff.body);
    assert.equal(bulkOff.json().globalAutoReply, true);
    assert.equal(bulkOff.json().items.length >= 3, true);
    for (const item of bulkOff.json().items) {
      assert.equal(item.mode, 'off');
      assert.equal(item.effective, false);
    }
    const overrideCount = () => (ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM agent_reply_overrides WHERE account_id = ?').get(account.id) as { c: number }).c;
    assert.equal(overrideCount(), bulkOff.json().items.length);

    const bulkOn = await ctx.api('PUT', '/api/agent/conversation-replies/bulk', { accountId: account.id, mode: 'on' });
    assert.equal(bulkOn.statusCode, 200, bulkOn.body);
    for (const item of bulkOn.json().items) {
      assert.equal(item.mode, 'on');
      assert.equal(item.effective, true);
    }

    const bulkInherit = await ctx.api('PUT', '/api/agent/conversation-replies/bulk', { accountId: account.id, mode: 'inherit' });
    assert.equal(bulkInherit.statusCode, 200, bulkInherit.body);
    for (const item of bulkInherit.json().items) {
      assert.equal(item.mode, 'inherit');
      assert.equal(item.effective, true);
    }
    assert.equal(overrideCount(), 0);

    // 单会话恢复跟随全局 + 参数校验
    await ctx.api('PUT', '/api/agent/conversation-replies', { accountId: account.id, conversationId: room1, mode: 'off' });
    assert.equal(overrideCount(), 1);
    const inherit = await ctx.api('PUT', '/api/agent/conversation-replies', { accountId: account.id, conversationId: room1, mode: 'inherit' });
    assert.equal(inherit.statusCode, 200, inherit.body);
    assert.equal(inherit.json().mode, 'inherit');
    assert.equal(inherit.json().effective, true);
    assert.equal(overrideCount(), 0);

    assert.equal((await ctx.api('PUT', '/api/agent/conversation-replies', { accountId: account.id, conversationId: room1, mode: 'maybe' })).statusCode, 422);
    assert.equal((await ctx.api('PUT', '/api/agent/conversation-replies/bulk', { accountId: account.id, mode: 'maybe' })).statusCode, 422);
    assert.equal((await ctx.api('GET', '/api/agent/conversation-replies')).statusCode, 400);
    assert.equal((await ctx.api('GET', '/api/agent/conversation-replies?accountId=missing_account')).statusCode, 404);

    // 账号删除时单独策略随外键级联清理
    await ctx.api('PUT', '/api/agent/conversation-replies', { accountId: account.id, conversationId: room1, mode: 'on' });
    ctx.bridge.accounts.delete(account.id);
    assert.equal((ctx.bridge.db.prepare('SELECT COUNT(*) AS c FROM agent_reply_overrides').get() as { c: number }).c, 0);
  } finally {
    await ctx.close();
  }
});

test('回复管理：Agent 不可用时规则回复同样遵循会话策略', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: false, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx);
    await ctx.api('PUT', '/api/agent/settings', { autoReply: false });
    const rule = await ctx.api('POST', '/api/rules', { name: '会话策略规则', matchType: 'any', replyText: '规则按会话策略回复', scope: 'all' });
    assert.equal(rule.statusCode, 201, rule.body);
    const room = 'wxid_policy_rule';

    await inbound(ctx, account.id, { conversationId: room, conversationType: 'private', conversationName: '规则好友', senderId: room, senderName: '规则好友', content: '默认关闭不回复' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await listOutbox(ctx, `?accountId=${account.id}`)).items.length, 0);

    await ctx.api('PUT', '/api/agent/conversation-replies', { accountId: account.id, conversationId: room, mode: 'on' });
    await inbound(ctx, account.id, { conversationId: room, conversationType: 'private', conversationName: '规则好友', senderId: room, senderName: '规则好友', content: '单独开启后规则回复' });
    const reply = await waitFor(async () => {
      const { items } = await listOutbox(ctx, `?accountId=${account.id}`);
      return items.find((item: any) => item.conversationId === room && item.source === 'rule');
    }, 5000);
    assert.ok(reply);
    assert.equal(reply.content, '规则按会话策略回复');
  } finally {
    await ctx.close();
  }
});
