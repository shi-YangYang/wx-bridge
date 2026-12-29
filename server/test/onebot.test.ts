import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { FakeClock } from '../src/domain/clock.js';
import { createMockAccount, createTestApp, tick, waitFor } from './helpers.js';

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
    const outboxForOneBotId = (messageId: number) => {
      const mapping = ctx.bridge.db.prepare('SELECT source_type, source_id FROM onebot_messages WHERE onebot_id = ?')
        .get(messageId) as { source_type: string; source_id: string } | undefined;
      assert.ok(mapping, `onebot_messages 缺少映射：${messageId}`);
      assert.equal(mapping.source_type, 'outbox');
      return ctx.bridge.db.prepare('SELECT * FROM outbox WHERE id = ?').get(mapping.source_id) as Record<string, unknown>;
    };
    const outboxRowIdForOneBotId = (messageId: number) => {
      const row = outboxForOneBotId(messageId);
      return Number((ctx.bridge.db.prepare('SELECT rowid AS seq FROM outbox WHERE id = ?').get(String(row.id)) as { seq: number }).seq);
    };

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
    assert.deepEqual((await call('can_send_record')).json().data, { yes: true });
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
    const outboxRow = outboxForOneBotId(privateOutboxId);
    assert.equal(outboxRow.content, '来自 OneBot 的私聊');
    assert.equal(outboxRow.source, 'api');
    assert.equal(outboxRow.conversation_id, 'wxid_friend');
    assert.equal(JSON.parse(String(outboxRow.meta_json)).onebot.action, 'send_private_msg');
    // 数值不再碰巧复用 messages/outbox 的 rowid：首条消息与首个 outbox 的 rowid 都可能是 1，但 OneBot id 必须不同。
    const inboundMapping = ctx.bridge.db.prepare(`
      SELECT om.onebot_id AS id FROM onebot_messages om
      JOIN messages m ON om.source_type = 'message' AND om.source_id = m.id
      WHERE m.content = '你好，OneBot'
    `).get() as { id: number };
    assert.ok(Number.isSafeInteger(privateOutboxId) && privateOutboxId > 0);
    assert.notEqual(privateOutboxId, inboundMapping.id);
    assert.notEqual(privateOutboxId, outboxRowIdForOneBotId(privateOutboxId));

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
    const segmentOutbox = outboxForOneBotId(segmentSend.json().data.message_id);
    assert.equal(segmentOutbox.content, '请@阿明 查收');
    const cqSend = await call('send_private_msg', {
      user_id: friendId,
      message: '普通文本 [CQ:at,qq=' + friendId + '] 结束',
    });
    assert.equal(cqSend.json().status, 'ok');
    const cqRow = outboxForOneBotId(cqSend.json().data.message_id);
    assert.equal(cqRow.content, '普通文本 @阿明 结束');

    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x6f, 0x6e, 0x65, 0x62, 0x6f, 0x74]).toString('base64');
    const imageSend = await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'image', data: { file: `base64://${pngBase64}` } }],
    });
    assert.equal(imageSend.json().status, 'ok', imageSend.body);
    const imageRow = outboxForOneBotId(imageSend.json().data.message_id);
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
    const cqImageRow = outboxForOneBotId(cqImage.json().data.message_id);
    assert.equal(cqImageRow.kind, 'image');
    mkdirSync(ctx.config.mediaDir, { recursive: true });
    const localImage = path.join(ctx.config.mediaDir, 'onebot-local.png');
    writeFileSync(localImage, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x6c, 0x6f, 0x63, 0x61, 0x6c]));
    const localSend = await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'image', data: { file: localImage } }],
    });
    assert.equal(localSend.json().status, 'ok', localSend.body);
    const localRow = outboxForOneBotId(localSend.json().data.message_id);
    assert.equal(localRow.kind, 'image');
    assert.equal(localRow.media_path, realpathSync(localImage));
    assert.equal((await call('can_send_image')).json().data.yes, true);
    const pngBase64Mixed = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x6d, 0x69, 0x78, 0x65, 0x64, 0x31]).toString('base64');
    const mixed = await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'text', data: { text: '说明' } }, { type: 'image', data: { file: `base64://${pngBase64Mixed}` } }],
    });
    assert.equal(mixed.json().status, 'ok', mixed.body);
    const mixedRows = ctx.bridge.db.prepare('SELECT * FROM outbox WHERE rowid >= ? ORDER BY rowid LIMIT 2')
      .all(outboxRowIdForOneBotId(mixed.json().data.message_id)) as Array<Record<string, unknown>>;
    assert.deepEqual(mixedRows.map((row) => row.kind), ['text', 'image']);
    assert.equal(mixedRows[0].content, '说明');
    assert.match(String(mixedRows[1].content), /^\[图片\]/);
    assert.equal(JSON.parse(String(mixedRows[0].meta_json)).onebot.parts, 2);
    const badMixed = await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'text', data: { text: '回滚文本' } }, { type: 'image', data: { file: `base64://${pngBase64Second}` } }, { type: 'text', data: { text: '长'.repeat(1900) } }],
    });
    assert.equal(badMixed.json().status, 'failed');
    const rolledBack = ctx.bridge.db.prepare("SELECT status FROM outbox WHERE conversation_id = ? AND content = '回滚文本' ORDER BY rowid DESC LIMIT 1")
      .get('wxid_friend') as { status: string };
    assert.equal(rolledBack.status, 'cancelled');
    const pngBase64MultiA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x6d, 0x75, 0x6c, 0x74, 0x69, 0x31]).toString('base64');
    const pngBase64MultiB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x6d, 0x75, 0x6c, 0x74, 0x69, 0x32]).toString('base64');
    const multiImage = await call('send_private_msg', {
      user_id: friendId,
      message: [
        { type: 'text', data: { text: '两张图' } },
        { type: 'image', data: { file: `base64://${pngBase64MultiA}` } },
        { type: 'image', data: { file: `base64://${pngBase64MultiB}` } },
      ],
    });
    assert.equal(multiImage.json().status, 'ok', multiImage.body);
    const multiRows = ctx.bridge.db.prepare('SELECT kind FROM outbox WHERE rowid >= ? ORDER BY rowid LIMIT 3')
      .all(outboxRowIdForOneBotId(multiImage.json().data.message_id)) as Array<{ kind: string }>;
    assert.deepEqual(multiRows.map((row) => row.kind), ['text', 'image', 'image']);
    const voicePath = path.join(ctx.config.mediaDir, 'onebot-voice.silk');
    const videoPath = path.join(ctx.config.mediaDir, 'onebot-video.mp4');
    const filePath = path.join(ctx.config.mediaDir, 'onebot-doc.txt');
    writeFileSync(voicePath, Buffer.from('voice-bytes'));
    writeFileSync(videoPath, Buffer.from('video-bytes'));
    writeFileSync(filePath, 'file-content');
    const voiceSend = await call('send_private_msg', { user_id: friendId, message: [{ type: 'record', data: { file: voicePath } }] });
    assert.equal(voiceSend.json().status, 'ok', voiceSend.body);
    const voiceRow = outboxForOneBotId(voiceSend.json().data.message_id);
    assert.equal(voiceRow.kind, 'voice');
    assert.match(voiceRow.content, /^\[语音\]/);
    assert.equal(voiceRow.media_path, realpathSync(voicePath));
    const videoSend = await call('send_private_msg', { user_id: friendId, message: [{ type: 'video', data: { file: videoPath } }] });
    assert.equal(videoSend.json().status, 'ok', videoSend.body);
    const videoRow = outboxForOneBotId(videoSend.json().data.message_id);
    assert.equal(videoRow.kind, 'video');
    assert.match(videoRow.content, /^\[视频\]/);
    const fileSend = await call('send_private_msg', { user_id: friendId, message: [{ type: 'file', data: { file: filePath, name: 'onebot-doc.txt' } }] });
    assert.equal(fileSend.json().status, 'ok', fileSend.body);
    const fileRow = outboxForOneBotId(fileSend.json().data.message_id);
    assert.equal(fileRow.kind, 'file');
    assert.match(fileRow.content, /^\[文件\]/);
    const fileBase64Send = await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'file', data: { name: 'onebot-note.txt', file: `base64://${Buffer.from('base64-file').toString('base64')}` } }],
    });
    assert.equal(fileBase64Send.json().status, 'ok', fileBase64Send.body);
    const fileBase64Row = outboxForOneBotId(fileBase64Send.json().data.message_id);
    assert.equal(fileBase64Row.kind, 'file');
    assert.equal((await call('send_private_msg', {
      user_id: friendId,
      message: [{ type: 'image', data: { file: 'http://127.0.0.1:9/a.png' } }],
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
    const groupOutbox = outboxForOneBotId(groupSend.json().data.message_id);
    assert.equal(groupOutbox.conversation_id, 'room@chatroom');
    assert.equal(groupOutbox.content, '来自 OneBot 的群聊');
    const sendMsg = await call('send_msg', { message_type: 'private', user_id: friendId, message: 'send_msg 私聊' });
    assert.equal(sendMsg.json().status, 'ok');

    // 入站事件的数字 message_id 来自统一映射，可被 get_msg 查询
    const inboundId = inboundMapping.id;
    const fetched = await call('get_msg', { message_id: inboundId });
    assert.equal(fetched.json().status, 'ok');
    assert.equal(fetched.json().data.message_id, inboundId);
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

      // 媒体归档/元数据更新会再发 message 事件（action=updated），但 OneBot 只广播一次 created。
      const stored = ctx.bridge.messages.list({ accountId: account.id, conversationId: 'wxid_friend' });
      const inboundMessage = stored.find((item) => item.content === 'WebSocket 入站');
      assert.ok(inboundMessage);
      const seenEvents: Array<{ action?: unknown; messageId?: string }> = [];
      const unsubscribe = ctx.bridge.events.subscribe((busEvent) => {
        if (busEvent.type !== 'message') return;
        const data = busEvent.data as { action?: unknown; message?: { content?: string; id?: string } };
        if (data.message?.content === 'WebSocket 入站') seenEvents.push({ action: data.action, messageId: data.message?.id });
      });
      try {
        ctx.bridge.messages.patchMeta(inboundMessage.id, { file: { name: 'archived.png', size: 1 } });
        ctx.bridge.messages.attachMedia(inboundMessage.id, '/tmp/archived.png', { media: { kind: 'image' } });
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(seenEvents.map((item) => item.action), ['updated', 'updated']);
        assert.equal(
          messages.filter((item) => item.post_type === 'message' && item.raw_message === 'WebSocket 入站').length,
          1,
          'updated 事件不应重复广播',
        );
      } finally {
        unsubscribe();
      }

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

test('OneBot message_id 统一映射：发送动作 id 指向 outbox，发送完成后 get_msg 使用同一映射 id', async () => {
  const ctx = await createTestApp({ overrides: { onebotToken: ONEBOT_TOKEN } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    const call = (action: string, payload: Record<string, unknown> = {}) =>
      ctx.app.inject({
        method: 'POST',
        url: `/onebot/v11/${action}`,
        payload,
        headers: { authorization: `Bearer ${ONEBOT_TOKEN}` },
      });
    const createdActions: unknown[] = [];
    ctx.bridge.events.subscribe((busEvent) => {
      if (busEvent.type !== 'message') return;
      const data = busEvent.data as { action?: unknown; message?: { content?: string } };
      if (data.message?.content === '入站映射') createdActions.push(data.action);
    });
    await ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
      kind: 'text',
      externalId: 'ob-map-1',
      conversationId: 'wxid_map',
      conversationType: 'private',
      senderId: 'wxid_map',
      senderName: '映射',
      content: '入站映射',
    });
    assert.deepEqual(createdActions, ['created']);
    const inboundId = Number((ctx.bridge.db.prepare(`
      SELECT om.onebot_id AS id FROM onebot_messages om
      JOIN messages m ON om.source_type = 'message' AND om.source_id = m.id
      WHERE m.account_id = ? AND m.content = '入站映射'
    `).get(account.id) as { id: number }).id);

    const send = await call('send_private_msg', { user_id: 'wxid_map', message: '出站映射' });
    assert.equal(send.json().status, 'ok', send.body);
    const outboxOneBotId = send.json().data.message_id as number;
    assert.notEqual(outboxOneBotId, inboundId);

    // 发送动作返回的 id 通过映射定位到对应 outbox
    const mapping = ctx.bridge.db.prepare('SELECT source_type, source_id FROM onebot_messages WHERE onebot_id = ?')
      .get(outboxOneBotId) as { source_type: string; source_id: string };
    assert.equal(mapping.source_type, 'outbox');
    const outbox = ctx.bridge.db.prepare('SELECT * FROM outbox WHERE id = ?').get(mapping.source_id) as Record<string, unknown>;
    assert.equal(outbox.content, '出站映射');

    // outbox 尚未发送完成时给出明确错误
    const pending = await call('get_msg', { message_id: outboxOneBotId });
    assert.equal(pending.json().status, 'failed');
    assert.equal(pending.json().retcode, 104);
    assert.equal(pending.json().wording, 'message_not_sent');

    await tick(ctx);
    const fetched = await call('get_msg', { message_id: outboxOneBotId });
    assert.equal(fetched.json().status, 'ok', fetched.body);
    assert.equal(fetched.json().data.message_id, outboxOneBotId);
    assert.equal(fetched.json().data.raw_message, '出站映射');
    assert.equal(fetched.json().data.message_type, 'private');
    const again = await call('get_msg', { message_id: outboxOneBotId });
    assert.equal(again.json().data.message_id, outboxOneBotId);

    // 入站与出站 id 查询互不串消息
    const inboundEvent = await call('get_msg', { message_id: inboundId });
    assert.equal(inboundEvent.json().status, 'ok', inboundEvent.body);
    assert.equal(inboundEvent.json().data.message_id, inboundId);
    assert.equal(inboundEvent.json().data.raw_message, '入站映射');

    // 新发送动作分配更大的 id（共享同一数字空间，单调递增）
    const send2 = await call('send_private_msg', { user_id: 'wxid_map', message: '第二次发送' });
    assert.equal(send2.json().status, 'ok', send2.body);
    assert.ok(Number(send2.json().data.message_id) > outboxOneBotId);
  } finally {
    await ctx.close();
  }
});

test('OneBot message_id 持久映射：重启后不复用旧 id，旧 id 仍可 get_msg', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'wxbridge-onebot-'));
  const adminToken = 'test-admin-token-0123456789';
  const boot = async () => {
    const config = loadConfig(
      { WX_BRIDGE_DATA_DIR: dataDir, WX_BRIDGE_LOG_LEVEL: 'silent' },
      {
        dataDir,
        adminToken,
        logLevel: 'silent',
        enableMock: true,
        enableDevRoutes: true,
        isProduction: false,
        tickMs: 300,
        onebotToken: ONEBOT_TOKEN,
      },
    );
    const built = await buildApp({
      config,
      clock: new FakeClock('2026-12-24T10:00:00+08:00'),
      rng: () => 0,
      startScheduler: false,
    });
    const call = (action: string, payload: Record<string, unknown> = {}) =>
      built.app.inject({
        method: 'POST',
        url: `/onebot/v11/${action}`,
        payload,
        headers: { authorization: `Bearer ${ONEBOT_TOKEN}` },
      });
    return { built, call };
  };
  try {
    const first = await boot();
    const created = await first.built.app.inject({
      method: 'POST',
      url: '/api/accounts',
      payload: { name: '持久号', adapter: 'mock', warmupStartedAt: null },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => {
      const res = await first.built.app.inject({
        method: 'GET',
        url: `/api/accounts/${accountId}`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      return res.json().account.status === 'online';
    });
    await first.built.app.inject({
      method: 'POST',
      url: `/api/dev/accounts/${accountId}/inbound`,
      payload: {
        conversationId: 'wxid_restart',
        conversationType: 'private',
        senderId: 'wxid_restart',
        senderName: '重启',
        kind: 'text',
        content: '重启前入站',
        externalId: 'ob-restart-1',
      },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const inboundId = Number((first.built.bridge.db.prepare(`
      SELECT om.onebot_id AS id FROM onebot_messages om
      JOIN messages m ON om.source_type = 'message' AND om.source_id = m.id
      WHERE m.account_id = ? AND m.content = '重启前入站'
    `).get(accountId) as { id: number }).id);
    const sent = await first.call('send_private_msg', { user_id: 'wxid_restart', message: '重启前发送' });
    assert.equal(sent.json().status, 'ok', sent.body);
    const firstOutboxId = sent.json().data.message_id as number;
    assert.ok(inboundId > 0 && firstOutboxId > inboundId);
    await first.built.app.close();

    const second = await boot();
    try {
      const oldInbound = await second.call('get_msg', { message_id: inboundId });
      assert.equal(oldInbound.json().status, 'ok', oldInbound.body);
      assert.equal(oldInbound.json().data.message_id, inboundId);
      assert.equal(oldInbound.json().data.raw_message, '重启前入站');

      const oldOutbox = await second.call('get_msg', { message_id: firstOutboxId });
      assert.equal(oldOutbox.json().status, 'failed');
      assert.equal(oldOutbox.json().wording, 'message_not_sent');

      const nextSend = await second.call('send_private_msg', { user_id: 'wxid_restart', message: '重启后发送' });
      assert.equal(nextSend.json().status, 'ok', nextSend.body);
      assert.ok(Number(nextSend.json().data.message_id) > firstOutboxId);
    } finally {
      await second.built.app.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
