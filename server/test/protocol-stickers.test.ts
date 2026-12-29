import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { test } from 'node:test';
import { FakeNativeApi, createTestApp, enableAutoReplyConversations, tick, waitFor } from './helpers.js';

test('表情包与扩展协议：sticker 入站/预览、列表/预览/发送、引用提及、会话状态、群成员、撤回与 Agent 工具', async () => {
  const nativeApi = await FakeNativeApi.start();
  const stickerBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake-sticker-jpeg')]);
  const previewBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('preview')]);
  const fileBytes = Buffer.from('%PDF-1.4 fake-protocol-file');
  const protocolCalls: Array<{ method: string; path: string; body: any }> = [];
  let recalledImageUnavailable = false;
  nativeApi.mediaHandler = (body) => {
    assert.ok(['sc_sticker_1', 'sc_sticker_2', 'sc_file_1', 'sc_recall_img_1'].includes(body.messageId));
    if (body.messageId === 'sc_recall_img_1') {
      if (recalledImageUnavailable) {
        return { status: 410, body: { error: { code: 'message_recalled', message: 'daemon request failed (410 Gone): message_recalled' } } };
      }
      return {
        status: 200,
        body: {
          ok: true,
          media: {
            contentBase64: stickerBytes.toString('base64'), contentType: 'image/jpeg', filename: 'photo.jpg',
            size: stickerBytes.length, sha256: 'e'.repeat(64),
          },
        },
      };
    }
    if (body.messageId === 'sc_file_1') {
      return {
        status: 200,
        body: { ok: true, media: { contentBase64: fileBytes.toString('base64'), contentType: 'application/pdf', filename: 'report.pdf', size: fileBytes.length, sha256: 'd'.repeat(64) } },
      };
    }
    return {
      status: 200,
      body: {
        ok: true,
        media: {
          contentBase64: stickerBytes.toString('base64'),
          contentType: body.messageId === 'sc_sticker_2' ? 'image/gif' : 'image/jpeg',
          filename: body.messageId === 'sc_sticker_2' ? 'animated.gif' : 'sticker.jpg',
          size: stickerBytes.length, sha256: 'c'.repeat(64),
        },
      },
    };
  };
  nativeApi.sendHandler = (body) => ({ status: 200, body: { ok: true, messageId: `sc_msg_${body.kind}_${nativeApi.requests.length}` } });
  nativeApi.protocolHandler = (method, path, body) => {
    protocolCalls.push({ method, path, body });
    if (method === 'GET' && path === '/stickers') {
      return { status: 200, body: { ok: true, items: [{ id: 'stk_a', caption: '笑脸' }, { id: 'stk_b' }] } };
    }
    if (method === 'POST' && path === '/stickers/preview') {
      return { status: 200, body: { ok: true, preview: { contentBase64: previewBytes.toString('base64'), contentType: 'image/png', size: previewBytes.length } } };
    }
    if (method === 'POST' && path === '/chats') {
      if (body.action === 'get') {
        return { status: 200, body: { ok: true, action: 'get', chat: { id: body.conversationId, displayName: '测试群', unreadCount: 2, muted: false } } };
      }
      return { status: 200, body: { ok: true, action: body.action, result: { state: 'completed' } } };
    }
    if (method === 'POST' && path === '/group-members') {
      return { status: 200, body: { ok: true, items: [{ id: 'wxid_m1', displayName: '群友', mentionName: '群友' }] } };
    }
    if (method === 'POST' && path === '/messages/recall') {
      return { status: 200, body: { ok: true, recalled: true, messageId: body.messageId, state: 'completed' } };
    }
    return null;
  };

  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '协议账号', adapter: 'native-api', adapterConfig: { baseUrl: `${nativeApi.baseUrl}/`, apiKey: 'sc-secret-key' },
      profile: 'balanced', warmupStartedAt: null,
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { autoReply: false })).statusCode, 200);

    // 表情包入站：Native API kind=sticker → 入库 + 预览由 /media 按需下载
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_in', conversationName: '表情好友', conversationType: 'private',
      senderId: 'wxid_sticker_in', senderName: '表情好友', kind: 'sticker', content: '[表情]', externalId: 'sc_sticker_1',
    });
    let inbound: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    await waitFor(() => {
      inbound = ctx.bridge.messages.list({ accountId, conversationId: 'wxid_sticker_in', limit: 10 }).find((message) => message.externalId === 'sc_sticker_1');
      return Boolean(inbound);
    });
    assert.ok(inbound);
    assert.equal(inbound.kind, 'sticker');
    assert.equal(inbound.content, '[表情]');
    const preview = await ctx.api('GET', `/api/messages/${inbound.id}/media`);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.headers['content-type'], 'image/jpeg');
    assert.deepEqual(preview.rawPayload, stickerBytes);
    const archivedSticker = await waitFor(() => ctx.bridge.messages.findById(inbound!.id)?.mediaPath || null);
    assert.ok(archivedSticker.startsWith(realpathSync(ctx.config.mediaDir) + '/inbound/'));
    assert.deepEqual(readFileSync(archivedSticker), stickerBytes);

    // 分享卡片：新Native API类型化为 link；入站媒体在到达时即归档，微信端撤回后原消息与附件仍完整保留。
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_in', conversationName: '表情好友', conversationType: 'private',
      senderId: 'wxid_sticker_in', senderName: '表情好友', kind: 'link', content: '[链接] 测试分享卡片',
      externalId: 'sc_link_1', meta: { link: { title: '测试分享卡片', url: 'https://example.com/article?id=1', sourceName: '示例来源' } },
    });
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_in', conversationName: '表情好友', conversationType: 'private',
      senderId: 'wxid_sticker_in', senderName: '表情好友', kind: 'image', content: '',
      externalId: 'sc_recall_img_1',
    });
    let linkRow: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    let recallImage: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    await waitFor(() => {
      const rows = ctx.bridge.messages.list({ accountId, conversationId: 'wxid_sticker_in', limit: 30 });
      linkRow = rows.find((message) => message.externalId === 'sc_link_1');
      recallImage = rows.find((message) => message.externalId === 'sc_recall_img_1' && Boolean(message.mediaPath));
      return Boolean(linkRow && recallImage);
    });
    assert.equal(linkRow!.kind, 'link');
    assert.deepEqual(linkRow!.meta.link, { title: '测试分享卡片', url: 'https://example.com/article?id=1', sourceName: '示例来源' });
    const recallArchivePath = recallImage!.mediaPath!;
    assert.equal(existsSync(recallArchivePath), true);
    assert.deepEqual(readFileSync(recallArchivePath), stickerBytes);
    recalledImageUnavailable = true;
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_in', conversationName: '表情好友', conversationType: 'private',
      senderId: 'wxid_sticker_in', senderName: '表情好友', kind: 'system', content: '"表情好友" 撤回了一条消息',
      externalId: 'sc_recall_img_1',
      meta: { recall: { targetExternalId: 'sc_recall_img_1', replacementText: '"表情好友" 撤回了一条消息', observedAt: '2026-12-26T05:00:00Z', source: 'wx' } },
    });
    const recalled = await waitFor(() => {
      const row = ctx.bridge.messages.findById(recallImage!.id);
      return row?.meta.recall ? row : null;
    });
    assert.equal(recalled.id, recallImage!.id);
    assert.equal(recalled.kind, 'image');
    assert.equal(recalled.content, '');
    assert.equal(recalled.mediaPath, recallArchivePath);
    assert.equal((recalled.meta.recall as Record<string, unknown>).targetExternalId, 'sc_recall_img_1');
    assert.equal((recalled.meta.recall as Record<string, unknown>).replacementText, '"表情好友" 撤回了一条消息');
    assert.equal(ctx.bridge.messages.list({ accountId, conversationId: 'wxid_sticker_in', limit: 50 })
      .filter((message) => message.externalId === 'sc_recall_img_1').length, 1);
    const afterRecallPreview = await ctx.api('GET', `/api/messages/${recalled.id}/media`);
    assert.equal(afterRecallPreview.statusCode, 200, afterRecallPreview.body);
    assert.equal(afterRecallPreview.headers['content-type'], 'image/jpeg');
    assert.deepEqual(afterRecallPreview.rawPayload, stickerBytes);

    // 引用回复：正文作为 text 入库，引用块保存在 meta_json；文件与合并聊天记录分别类型化并保留结构
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_in', conversationName: '表情好友', conversationType: 'private',
      senderId: 'wxid_sticker_in', senderName: '表情好友', kind: 'text', content: '我也觉得',
      externalId: 'sc_quote_1', meta: { quote: { senderName: '阿明', text: '[图片]', state: 'embedded' } },
    });
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_in', conversationName: '表情好友', conversationType: 'private',
      senderId: 'wxid_sticker_in', senderName: '表情好友', kind: 'file', content: '[文件]',
      externalId: 'sc_file_1',
    });
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_in', conversationName: '表情好友', conversationType: 'private',
      senderId: 'wxid_sticker_in', senderName: '表情好友', kind: 'chat_history', content: '[聊天记录] 群聊记录',
      externalId: 'sc_history_1',
      meta: { chatHistory: { title: '群聊记录', items: [{ kind: 'text', senderName: '阿明', text: '你好' }, { kind: 'image', senderName: '小红', text: '[图片]' }], truncated: false } },
    });
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_in', conversationName: '表情好友', conversationType: 'private',
      senderId: 'system', senderName: '系统', kind: 'system', content: '你已添加了测试好友，以上是打招呼的消息。',
      externalId: 'sc_system_1',
    });
    let quoteRow: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    let fileRow: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    let historyRow: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    let systemRow: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    await waitFor(() => {
      const listMessages = ctx.bridge.messages.list({ accountId, conversationId: 'wxid_sticker_in', limit: 20 });
      quoteRow = listMessages.find((message) => message.externalId === 'sc_quote_1');
      fileRow = listMessages.find((message) => message.externalId === 'sc_file_1');
      historyRow = listMessages.find((message) => message.externalId === 'sc_history_1');
      systemRow = listMessages.find((message) => message.externalId === 'sc_system_1');
      return Boolean(quoteRow && fileRow && historyRow && systemRow);
    });
    assert.equal(quoteRow!.kind, 'text');
    assert.equal(quoteRow!.role, 'user');
    assert.deepEqual(quoteRow!.meta.quote, { senderName: '阿明', text: '[图片]', state: 'embedded' });
    assert.equal(fileRow!.kind, 'file');
    assert.equal(historyRow!.kind, 'chat_history');
    assert.deepEqual(historyRow!.meta.chatHistory, { title: '群聊记录', items: [{ kind: 'text', senderName: '阿明', text: '你好' }, { kind: 'image', senderName: '小红', text: '[图片]' }], truncated: false });
    assert.equal(systemRow!.kind, 'system');
    assert.equal(systemRow!.content, '你已添加了测试好友，以上是打招呼的消息。');
    assert.equal(systemRow!.role, 'user');
    const fileDownload = await ctx.api('GET', `/api/messages/${fileRow!.id}/media`);
    assert.equal(fileDownload.statusCode, 200, fileDownload.body);
    assert.equal(fileDownload.headers['content-type'], 'application/pdf');
    assert.match(String(fileDownload.headers['content-disposition']), /attachment; filename\*=UTF-8''report\.pdf/);
    assert.deepEqual(fileDownload.rawPayload, fileBytes);
    const refreshedFile = ctx.bridge.messages.findById(fileRow!.id)!;
    assert.equal((refreshedFile.meta.file as Record<string, unknown>).name, 'report.pdf');
    assert.equal((refreshedFile.meta.file as Record<string, unknown>).size, fileBytes.length);

    // 已保存表情列表 / PNG 预览
    const list = await ctx.api('GET', `/api/stickers?accountId=${accountId}`);
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().supported, true);
    assert.deepEqual(list.json().items.map((item: any) => item.id), ['stk_a', 'stk_b']);
    const thumb = await ctx.api('GET', `/api/stickers/stk_a/preview?accountId=${accountId}`);
    assert.equal(thumb.statusCode, 200, thumb.body);
    assert.equal(thumb.headers['content-type'], 'image/png');
    assert.deepEqual(thumb.rawPayload, previewBytes);

    // 表情包外发：outbox kind=sticker + 防重 + 经适配器协议发送
    const sendSticker = await ctx.api('POST', '/api/stickers/send', {
      accountId, conversationId: 'wxid_sticker_in', stickerId: 'stk_a', stickerPack: 'pack_1',
    });
    assert.equal(sendSticker.statusCode, 202, sendSticker.body);
    const stickerItem = sendSticker.json().outbox;
    assert.equal(stickerItem.kind, 'sticker');
    assert.equal(stickerItem.content, '[表情]');
    assert.deepEqual(stickerItem.meta.sticker, { id: 'stk_a', pack: 'pack_1' });
    assert.equal(stickerItem.mediaPath, null);
    const duplicate = await ctx.api('POST', '/api/stickers/send', { accountId, conversationId: 'wxid_sticker_in', stickerId: 'stk_a' });
    assert.equal(duplicate.statusCode, 202, duplicate.body);
    assert.notEqual(duplicate.json().outbox.id, stickerItem.id);
    // 只为验证重复表情正常入队；取消这份副本，保留下方原发送链路的断言
    ctx.bridge.outbox.cancel(duplicate.json().outbox.id);
    ctx.clock.advance(120_000);
    await tick(ctx);
    const sentSticker = (await ctx.api('GET', `/api/outbox/${stickerItem.id}`)).json().outbox;
    assert.equal(sentSticker.status, 'sent');
    const stickerSendRequest = nativeApi.requests.find((req) => req.path === '/messages' && req.json?.kind === 'sticker');
    assert.ok(stickerSendRequest);
    assert.equal(stickerSendRequest.json.stickerId, 'stk_a');
    assert.equal(stickerSendRequest.json.stickerPack, 'pack_1');
    assert.equal(stickerSendRequest.json.conversationId, 'wxid_sticker_in');

    // 引用回复 + @提及 + mentionAll：参数进入 outbox meta 并传给 Native API /messages
    const quote = await ctx.api('POST', '/api/messages/send', {
      accountId, conversationId: 'wxid_sticker_in', text: '引用回复', replyToMessageId: inbound.id,
      mentions: ['wxid_m1'], mentionAll: true,
    });
    assert.equal(quote.statusCode, 202, quote.body);
    const quoteItem = quote.json().outbox;
    assert.deepEqual(quoteItem.meta.sendOptions, { quoteMessageId: 'sc_sticker_1', mentions: ['wxid_m1'], mentionAll: true });
    const wrongTarget = await ctx.api('POST', '/api/messages/send', {
      accountId, conversationId: 'other_chat', text: '错误引用', replyToMessageId: inbound.id,
    });
    assert.equal(wrongTarget.statusCode, 422);
    assert.equal(wrongTarget.json().error.code, 'reply_target_invalid');
    ctx.clock.advance(120_000);
    await tick(ctx);
    const quoteSendRequest = nativeApi.requests.find((req) => req.path === '/messages' && req.json?.kind === 'text' && req.json?.content === '引用回复');
    assert.ok(quoteSendRequest);
    assert.equal(quoteSendRequest.json.quoteMessageId, 'sc_sticker_1');
    assert.deepEqual(quoteSendRequest.json.mentions, ['wxid_m1']);
    assert.equal(quoteSendRequest.json.mentionAll, true);

    // 会话信息/状态、群成员、撤回 API
    const chatInfo = await ctx.api('GET', `/api/chats/info?accountId=${accountId}&conversationId=room_protocol%40chatroom`);
    assert.equal(chatInfo.statusCode, 200, chatInfo.body);
    assert.equal(chatInfo.json().chat.displayName, '测试群');
    const read = await ctx.api('POST', '/api/chats/action', { accountId, conversationId: 'room_protocol@chatroom', action: 'read' });
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().action, 'read');
    const mute = await ctx.api('POST', '/api/chats/action', { accountId, conversationId: 'room_protocol@chatroom', action: 'mute' });
    assert.equal(mute.json().result.state, 'completed');
    const members = await ctx.api('GET', `/api/groups/members?accountId=${accountId}&conversationId=room_protocol%40chatroom`);
    assert.equal(members.statusCode, 200, members.body);
    assert.equal(members.json().items[0].id, 'wxid_m1');
    assert.ok(protocolCalls.some((call) => call.path === '/chats' && call.body.action === 'read'));
    assert.ok(protocolCalls.some((call) => call.path === '/chats' && call.body.action === 'mute'));

    // 构造一条自己发出的回声消息，测试撤回（只允许自己的消息）
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_in', conversationName: '表情好友', conversationType: 'private',
      senderId: 'wxid_bot', senderName: '我', kind: 'text', content: '可撤回消息', externalId: 'sc_own_1', isSelf: true,
    });
    let own: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    await waitFor(() => {
      own = ctx.bridge.messages.list({ accountId, conversationId: 'wxid_sticker_in', limit: 20 }).find((message) => message.externalId === 'sc_own_1');
      return Boolean(own);
    });
    assert.ok(own);
    const recallBlocked = await ctx.api('POST', '/api/messages/recall', { accountId, messageId: inbound.id });
    assert.equal(recallBlocked.statusCode, 422);
    assert.equal(recallBlocked.json().error.code, 'recall_not_self');
    const recall = await ctx.api('POST', '/api/messages/recall', { accountId, messageId: own.id });
    assert.equal(recall.statusCode, 200, recall.body);
    assert.equal(recall.json().recalled, true);
    assert.ok(protocolCalls.some((call) => call.path === '/messages/recall' && call.body.messageId === 'sc_own_1'));

    // Agent 新工具：mock LLM CALL → 真实工具执行
    const toolChat = (text: string) => ctx.api('POST', '/api/agent/chat', {
      accountId, conversationId: 'wxid_sticker_in', senderId: 'wxid_sticker_in', senderName: '表情好友', text, deliver: false,
    });
    const listTool = await toolChat('CALL wx_list_stickers {"limit":1}');
    assert.equal(listTool.statusCode, 200, listTool.body);
    assert.equal(listTool.json().result.toolCalls[0].name, 'wx_list_stickers');
    assert.equal(listTool.json().result.toolCalls[0].ok, true, JSON.stringify(listTool.json().result.toolCalls[0]));
    assert.match(listTool.json().result.toolCalls[0].output, /stk_a/);

    const stickerTool = await toolChat('CALL wx_send_sticker {"sticker_id":"stk_b","conversation_id":"filehelper"}');
    assert.equal(stickerTool.statusCode, 200, stickerTool.body);
    assert.equal(stickerTool.json().result.toolCalls[0].ok, true);
    const toolSticker = ctx.bridge.db.prepare("SELECT * FROM outbox WHERE account_id = ? AND kind = 'sticker' AND conversation_id = 'filehelper' ORDER BY rowid DESC LIMIT 1").get(accountId) as Record<string, unknown>;
    assert.ok(toolSticker);
    assert.equal(JSON.parse(String(toolSticker.meta_json)).sticker.id, 'stk_b');

    const chatTool = await toolChat('CALL wx_get_chat_info {}');
    assert.equal(chatTool.statusCode, 200, chatTool.body);
    assert.equal(chatTool.json().result.toolCalls[0].name, 'wx_get_chat_info');
    assert.match(chatTool.json().result.toolCalls[0].output, /测试群/);
    const stateTool = await toolChat('CALL wx_set_chat_state {"action":"mute"}');
    assert.equal(stateTool.statusCode, 200, stateTool.body);
    assert.equal(stateTool.json().result.toolCalls[0].ok, true);
    assert.match(stateTool.json().result.toolCalls[0].output, /completed/);
    const memberTool = await toolChat('CALL wx_get_group_members {"limit":10}');
    assert.equal(memberTool.statusCode, 200, memberTool.body);
    assert.equal(memberTool.json().result.toolCalls[0].ok, true);
    assert.match(memberTool.json().result.toolCalls[0].output, /wxid_m1/);
    const replyTool = await toolChat(`CALL wx_reply_message {"message_id":"${inbound.id}","text":"工具引用回复"}`);
    assert.equal(replyTool.statusCode, 200, replyTool.body);
    assert.equal(replyTool.json().result.toolCalls[0].ok, true);
    const replyOutbox = ctx.bridge.db.prepare("SELECT * FROM outbox WHERE account_id = ? AND content = '工具引用回复' ORDER BY rowid DESC LIMIT 1").get(accountId) as Record<string, unknown>;
    assert.ok(replyOutbox);
    assert.equal(JSON.parse(String(replyOutbox.meta_json)).sendOptions.quoteMessageId, 'sc_sticker_1');
    const recallTool = await toolChat(`CALL wx_recall_message {"message_id":"${own.id}"}`);
    assert.equal(recallTool.statusCode, 200, recallTool.body);
    assert.equal(recallTool.json().result.toolCalls[0].ok, true);
    assert.equal(protocolCalls.filter((call) => call.path === '/messages/recall').length, 2);

    // 显式开启该会话的自动回复后，新入站表情包会触发 Agent（附件保存到 inbox 后生成受治理回复）
    assert.equal((await ctx.api('PUT', '/api/agent/settings', { autoReply: true })).statusCode, 200);
    enableAutoReplyConversations(ctx, accountId, 'wxid_sticker_auto');
    nativeApi.emit('message', {
      conversationId: 'wxid_sticker_auto', conversationName: '表情好友', conversationType: 'private',
      senderId: 'wxid_sticker_auto', senderName: '表情好友', kind: 'sticker', content: '[表情]', externalId: 'sc_sticker_2',
    });
    const autoReply = await waitFor(async () => {
      const row = await ctx.bridge.db.prepare("SELECT * FROM outbox WHERE account_id = ? AND conversation_id = 'wxid_sticker_auto' AND source = 'api' ORDER BY rowid DESC LIMIT 1").get(accountId) as Record<string, unknown> | undefined;
      return row ? row : null;
    }, 5000);
    assert.ok(autoReply);
    assert.equal(JSON.parse(String(autoReply.meta_json)).agent !== undefined, true);
    assert.ok(nativeApi.requests.some((req) => req.path === '/media' && req.json?.messageId === 'sc_sticker_2'));
    ctx.clock.advance(120_000);
    await tick(ctx);
    const autoReplyMessage = ctx.bridge.messages.list({ accountId, conversationId: 'wxid_sticker_auto', limit: 10 })
      .find((message) => message.direction === 'out' && message.content.includes('收到：[表情]'));
    assert.ok(autoReplyMessage, 'Agent 回复应写入统一消息时间线');
    assert.equal(autoReplyMessage!.role, 'agent');
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});
