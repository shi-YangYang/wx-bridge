import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { createMockAccount, createTestApp, waitFor } from './helpers.js';

const ONEBOT_TOKEN = 'onebot-test-token-123';

function waitForSocketMessage(messages: any[], predicate: (message: any) => boolean, timeoutMs = 3000): Promise<any> {
  return waitFor(() => messages.find(predicate), timeoutMs, 10);
}

async function waitForOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return;
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
}

test('OneBot v11 HTTP API：鉴权、身份、列表、发送动作、消息段与 get_msg', async () => {
  const ctx = await createTestApp({ overrides: { onebotToken: ONEBOT_TOKEN } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const call = (action: string, payload: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
      ctx.app.inject({
        method: 'POST',
        url: `/onebot/v11/${action}`,
        payload,
        headers: { authorization: `Bearer ${ONEBOT_TOKEN}`, ...headers },
      });
    const inbound = (payload: Record<string, unknown>) =>
      ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
        kind: 'text',
        externalId: `ob-${Math.random().toString(36).slice(2)}`,
        ...payload,
      });

    assert.equal((await ctx.app.inject({ method: 'POST', url: '/onebot/v11/get_status' })).statusCode, 401);
    assert.equal((await ctx.app.inject({
      method: 'POST',
      url: '/onebot/v11/get_status',
      headers: { authorization: 'Bearer wrong-token' },
    })).statusCode, 401);

    const login = await call('get_login_info');
    assert.equal(login.statusCode, 200);
    assert.equal(login.json().status, 'ok');
    assert.equal(login.json().retcode, 0);
    assert.equal(login.json().data.nickname, '小桥');
    const selfId = login.json().data.user_id as number;
    assert.ok(Number.isSafeInteger(selfId) && selfId > 0);

    const status = await call('get_status');
    assert.deepEqual(status.json().data, { online: true, good: true });
    const version = await call('get_version_info');
    assert.equal(version.json().data.protocol_version, 'v11');
    assert.equal(version.json().data.app_name, 'wx-bridge');
    assert.deepEqual((await call('can_send_image')).json().data, { yes: true });
    assert.deepEqual((await call('can_send_record')).json().data, { yes: false });
    assert.equal((await call('set_group_ban')).json().retcode, 1404);
    assert.equal((await ctx.app.inject({
      method: 'POST',
      url: '/onebot/v11/get_status?access_token=invalid',
    })).statusCode, 401);
    assert.equal((await ctx.app.inject({
      method: 'POST',
      url: `/onebot/v11/get_status?access_token=${ONEBOT_TOKEN}`,
    })).json().status, 'ok');
    assert.equal((await ctx.app.inject({
      method: 'POST',
      url: '/get_status',
      headers: { authorization: `Token ${ONEBOT_TOKEN}` },
    })).json().status, 'ok');

    // 私聊入站 → 数字用户 ID → 好友/陌生人/发送动作
    assert.equal((await inbound({
      conversationId: 'wxid_friend',
      conversationType: 'private',
      senderId: 'wxid_friend',
      senderName: '阿明',
      content: '你好，OneBot',
    })).statusCode, 200);
    const friends = await call('get_friend_list');
    const friend = friends.json().data.find((item: any) => item.nickname === '阿明');
    assert.ok(friend);
    assert.ok(Number.isSafeInteger(friend.user_id) && friend.user_id > 0);
    const friendId = friend.user_id as number;
    assert.equal((await call('get_stranger_info', { user_id: friendId })).json().data.nickname, '阿明');

    const privateSend = await call('send_private_msg', { user_id: friendId, message: '来自 OneBot 的私聊' });
    assert.equal(privateSend.json().status, 'ok');
    const privateOutboxId = privateSend.json().data.message_id as number;
    const outboxRow = ctx.bridge.db.prepare('SELECT * FROM outbox WHERE rowid = ?').get(privateOutboxId) as Record<string, unknown>;
    assert.equal(outboxRow.content, '来自 OneBot 的私聊');
    assert.equal(outboxRow.source, 'api');
    assert.equal(outboxRow.conversation_id, 'wxid_friend');
    assert.equal(JSON.parse(String(outboxRow.meta_json)).onebot.action, 'send_private_msg');

    const segmentSend = await call('send_private_msg', {
      user_id: friendId,
      message: [
        { type: 'text', data: { text: '请' } },
        { type: 'at', data: { qq: String(friendId) } },
        { type: 'reply', data: { id: '1' } },
        { type: 'text', data: { text: '查收' } },
      ],
    });
    assert.equal(segmentSend.json().status, 'ok');
    const segmentOutbox = ctx.bridge.db.prepare('SELECT content FROM outbox WHERE rowid = ?')
      .get(segmentSend.json().data.message_id) as { content: string };
    assert.equal(segmentOutbox.content, '请@阿明 查收');
    const cqSend = await call('send_private_msg', {
      user_id: friendId,
      message: '普通文本 [CQ:at,qq=' + friendId + '] 结束',
    });
    assert.equal(cqSend.json().status, 'ok');
    const cqRow = ctx.bridge.db.prepare('SELECT content FROM outbox WHERE rowid = ?')
      .get(cqSend.json().data.message_id) as { content: string };
    assert.equal(cqRow.content, '普通文本 @阿明 结束');

    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x6f, 0x6e, 0x65, 0x62, 0x6f, 0x74]).toString('base64');
    const imageSend = await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'image', data: { file: `base64://${pngBase64}` } }],
    });
    assert.equal(imageSend.json().status, 'ok', imageSend.body);
    const imageRow = ctx.bridge.db.prepare('SELECT * FROM outbox WHERE rowid = ?')
      .get(imageSend.json().data.message_id) as Record<string, unknown>;
    assert.equal(imageRow.kind, 'image');
    assert.match(String(imageRow.content), /^\[图片\]/);
    assert.ok(String(imageRow.media_path).includes('/uploads/upl_'));
    assert.equal(JSON.parse(String(imageRow.meta_json)).onebot.action, 'send_private_msg');
    const pngBase64Second = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x6f, 0x6e, 0x65, 0x62, 0x6f, 0x74, 0x32]).toString('base64');
    const cqImage = await call('send_private_msg', {
      user_id: friendId,
      message: `[CQ:image,file=base64://${pngBase64Second}]`,
    });
    assert.equal(cqImage.json().status, 'ok', cqImage.body);
    const cqImageRow = ctx.bridge.db.prepare('SELECT kind FROM outbox WHERE rowid = ?')
      .get(cqImage.json().data.message_id) as { kind: string };
    assert.equal(cqImageRow.kind, 'image');
    mkdirSync(ctx.config.mediaDir, { recursive: true });
    const localImage = path.join(ctx.config.mediaDir, 'onebot-local.png');
    writeFileSync(localImage, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x6c, 0x6f, 0x63, 0x61, 0x6c]));
    const localSend = await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'image', data: { file: localImage } }],
    });
    assert.equal(localSend.json().status, 'ok', localSend.body);
    const localRow = ctx.bridge.db.prepare('SELECT kind, media_path FROM outbox WHERE rowid = ?')
      .get(localSend.json().data.message_id) as { kind: string; media_path: string };
    assert.equal(localRow.kind, 'image');
    assert.equal(localRow.media_path, realpathSync(localImage));
    assert.equal((await call('can_send_image')).json().data.yes, true);
    const mixed = await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'text', data: { text: '说明' } }, { type: 'image', data: { file: `base64://${pngBase64}` } }],
    });
    assert.equal(mixed.json().status, 'failed');
    assert.equal(mixed.json().retcode, 102);
    assert.equal((await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'image', data: { file: 'https://example.com/a.png' } }],
    })).json().retcode, 102);
    assert.equal((await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'image', data: { file: 'relative.png' } }],
    })).json().retcode, 102);
    assert.equal((await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'image', data: { file: `base64://${Buffer.from('not an image').toString('base64')}` } }],
    })).json().retcode, 102);
    assert.equal((await call('send_private_msg', { user_id: 999999999, message: 'x' })).json().retcode, 104);

    // 群聊入站 → 群号映射、会员列表、发送动作
    assert.equal((await inbound({
      conversationId: 'room@chatroom',
      conversationName: '测试群',
      conversationType: 'group',
      senderId: 'wxid_member',
      senderName: '群友',
      content: '群里的消息',
    })).statusCode, 200);
    const groups = (await call('get_group_list')).json().data as Array<Record<string, unknown>>;
    const group = groups.find((item) => item.group_name === '测试群');
    assert.ok(group);
    const groupId = group.group_id as number;
    const groupInfo = await call('get_group_info', { group_id: groupId });
    assert.equal(groupInfo.json().data.group_name, '测试群');
    const members = (await call('get_group_member_list', { group_id: groupId })).json().data as Array<Record<string, unknown>>;
    const member = members.find((item) => item.nickname === '群友');
    assert.ok(member);
    assert.equal(member.role, 'member');
    assert.ok(members.some((item) => item.user_id === selfId && item.role === 'owner'));
    const memberInfo = await call('get_group_member_info', { group_id: groupId, user_id: member.user_id });
    assert.equal(memberInfo.json().data.nickname, '群友');
    assert.equal((await call('get_group_member_info', { group_id: groupId, user_id: friendId })).json().retcode, 104);

    const groupSend = await call('send_group_msg', { group_id: groupId, message: '来自 OneBot 的群聊' });
    assert.equal(groupSend.json().status, 'ok');
    const groupOutbox = ctx.bridge.db.prepare('SELECT * FROM outbox WHERE rowid = ?')
      .get(groupSend.json().data.message_id) as Record<string, unknown>;
    assert.equal(groupOutbox.conversation_id, 'room@chatroom');
    assert.equal(groupOutbox.content, '来自 OneBot 的群聊');
    const sendMsg = await call('send_msg', { message_type: 'private', user_id: friendId, message: 'send_msg 私聊' });
    assert.equal(sendMsg.json().status, 'ok');

    // 入站事件的数字 message_id 可被 get_msg 查询
    const seq = (ctx.bridge.db.prepare("SELECT rowid AS seq FROM messages WHERE content = '你好，OneBot'").get() as { seq: number }).seq;
    const fetched = await call('get_msg', { message_id: seq });
    assert.equal(fetched.json().status, 'ok');
    assert.equal(fetched.json().data.message_id, seq);
    assert.equal(fetched.json().data.raw_message, '你好，OneBot');
    assert.equal(fetched.json().data.message_type, 'private');
    assert.equal(fetched.json().data.sender.nickname, '阿明');
  } finally {
    await ctx.close();
  }
});

test('OneBot v11 正向 WebSocket：生命周期、动作 echo 与入站事件广播', async () => {
  const ctx = await createTestApp({ overrides: { onebotToken: ONEBOT_TOKEN } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (ctx.app.server.address() as AddressInfo).port;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws?access_token=${encodeURIComponent(ONEBOT_TOKEN)}`);
    const messages: any[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    await waitForOpen(socket);
    try {
      const lifecycle = await waitForSocketMessage(messages, (m) => m.post_type === 'meta_event' && m.meta_event_type === 'lifecycle');
      assert.equal(lifecycle.sub_type, 'connect');
      assert.ok(lifecycle.self_id > 0);
      socket.send(JSON.stringify({ action: 'get_login_info', params: {}, echo: 'ws-login' }));
      const login = await waitForSocketMessage(messages, (m) => m.echo === 'ws-login');
      assert.equal(login.status, 'ok');
      assert.equal(login.data.user_id, lifecycle.self_id);

      await ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
        conversationId: 'wxid_friend',
        conversationType: 'private',
        senderId: 'wxid_friend',
        senderName: '阿明',
        kind: 'text',
        content: 'WebSocket 入站',
        externalId: 'ob-ws-1',
      });
      const event = await waitForSocketMessage(messages, (m) => m.post_type === 'message' && m.raw_message === 'WebSocket 入站');
      assert.equal(event.message_type, 'private');
      assert.equal(event.sub_type, 'friend');
      assert.equal(event.self_id, lifecycle.self_id);
      assert.equal(event.sender.nickname, '阿明');
      assert.equal(event.message[0].type, 'text');
      assert.equal(event.message[0].data.text, 'WebSocket 入站');
      assert.ok(Number.isSafeInteger(event.message_id) && event.message_id > 0);

      // 群里 @机器人 → at 消息段
      await ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
        conversationId: 'room@chatroom',
        conversationName: '测试群',
        conversationType: 'group',
        senderId: 'wxid_member',
        senderName: '群友',
        kind: 'text',
        content: '@小桥 你好',
        externalId: 'ob-ws-2',
      });
      const groupEvent = await waitForSocketMessage(messages, (m) => m.post_type === 'message' && m.message_type === 'group');
      assert.equal(groupEvent.group_id > 0, true);
      assert.deepEqual(groupEvent.message[0], { type: 'at', data: { qq: String(lifecycle.self_id) } });
      assert.equal(groupEvent.raw_message, '@小桥 你好');
    } finally {
      socket.close();
    }
  } finally {
    await ctx.close();
  }
});

test('OneBot v11 反向 WebSocket：核心主动连接、握手头、动作与事件', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const reverseUrl = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  const connections: Array<{ socket: WebSocket; headers: Record<string, unknown> }> = [];
  const messages: any[] = [];
  wss.on('connection', (socket, request) => {
    connections.push({ socket, headers: request.headers as Record<string, unknown> });
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
  });
  const ctx = await createTestApp({ overrides: { onebotToken: ONEBOT_TOKEN, onebotReverseWsUrls: [reverseUrl] } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    await waitFor(() => connections.length > 0, 6000, 30);
    const connection = connections[0];
    assert.equal(connection.headers.authorization, `Bearer ${ONEBOT_TOKEN}`);
    assert.equal(connection.headers['x-client-role'], 'Universal');
    assert.ok(Number(connection.headers['x-self-id']) > 0);
    const lifecycle = await waitForSocketMessage(messages, (m) => m.post_type === 'meta_event' && m.meta_event_type === 'lifecycle');
    assert.equal(Number(connection.headers['x-self-id']), lifecycle.self_id);

    connection.socket.send(JSON.stringify({ action: 'get_status', params: {}, echo: 'reverse-status' }));
    const status = await waitForSocketMessage(messages, (m) => m.echo === 'reverse-status');
    assert.equal(status.status, 'ok');
    assert.equal(status.data.online, true);

    await ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
      conversationId: 'wxid_friend',
      conversationType: 'private',
      senderId: 'wxid_friend',
      senderName: '阿明',
      kind: 'text',
      content: '反向 WebSocket 入站',
      externalId: 'ob-rev-1',
    });
    const event = await waitForSocketMessage(messages, (m) => m.post_type === 'message' && m.raw_message === '反向 WebSocket 入站');
    assert.equal(event.message_type, 'private');
    assert.equal(event.sender.nickname, '阿明');
  } finally {
    await ctx.close();
    for (const connection of connections) connection.socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
