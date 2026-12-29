import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FakeNativeApi, createMockAccount, createTestApp, enableAutoReplyConversations, tick, waitFor } from './helpers.js';

test('媒体外发：图片/文件校验、mock 发送、同媒体可再次排队与发往多个会话', async () => {
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'wxbridge-media-outside-'));
  const ctx = await createTestApp({ overrides: { mediaMaxBytes: 1024 } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    mkdirSync(ctx.config.mediaDir, { recursive: true });
    const img = path.join(ctx.config.mediaDir, 'pic.png');
    writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]));
    const large = path.join(ctx.config.mediaDir, 'big.txt');
    writeFileSync(large, 'x'.repeat(2048));
    const note = path.join(ctx.config.mediaDir, 'note.txt');
    writeFileSync(note, 'not an image');
    const exe = path.join(ctx.config.mediaDir, 'bad.exe');
    writeFileSync(exe, 'not really executable');
    const outside = path.join(outsideDir, 'outside.png');
    writeFileSync(outside, Buffer.from('outside'));
    const send = (body: Record<string, unknown>) => ctx.api('POST', '/api/messages/send', body);

    const created = await send({ conversationId: 'wxid_media', kind: 'image', mediaPath: img, text: '看这张图' });
    assert.equal(created.statusCode, 202, created.body);
    const item = created.json().outbox;
    assert.equal(item.kind, 'image');
    assert.equal(item.content, '[图片] pic.png');
    assert.ok(item.meta.captionOutboxId);
    const captionItem = (await ctx.api('GET', `/api/outbox/${item.meta.captionOutboxId}`)).json().outbox;
    assert.equal(captionItem.kind, 'text');
    assert.equal(captionItem.content, '看这张图');
    assert.equal(captionItem.status, 'pending');
    assert.equal(item.mediaPath, realpathSync(img));
    assert.match(item.meta.media.sha256, /^[0-9a-f]{64}$/);
    assert.equal(item.meta.media.size, 12);

    await tick(ctx);
    const sent = (await ctx.api('GET', `/api/outbox/${item.id}`)).json().outbox;
    assert.equal(sent.status, 'sent');
    const outMessages = (await ctx.api('GET', `/api/messages?accountId=${account.id}&conversationId=wxid_media&direction=out`)).json().messages;
    assert.equal(outMessages.length, 1);
    assert.equal(outMessages[0].kind, 'image');
    assert.equal(outMessages[0].content, '[图片] pic.png');
    assert.equal(outMessages[0].mediaPath, realpathSync(img));
    const outPreview = await ctx.api('GET', `/api/messages/${outMessages[0].id}/media`);
    assert.equal(outPreview.statusCode, 200, outPreview.body);
    assert.equal(outPreview.headers['content-type'], 'image/png');
    assert.equal(Buffer.from(outPreview.rawPayload).subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), true);
    ctx.clock.advance(15_000);
    await tick(ctx);
    assert.equal((await ctx.api('GET', `/api/outbox/${item.meta.captionOutboxId}`)).json().outbox.status, 'sent');
    const withCaption = (await ctx.api('GET', `/api/messages?accountId=${account.id}&conversationId=wxid_media&direction=out`)).json().messages;
    assert.equal(withCaption.some((m: { kind: string; content: string }) => m.kind === 'text' && m.content === '看这张图'), true);

    const duplicate = await send({ conversationId: 'wxid_media', kind: 'image', mediaPath: img, text: '换个说明' });
    assert.equal(duplicate.statusCode, 202, duplicate.body);
    const duplicateItem = duplicate.json().outbox;
    assert.notEqual(duplicateItem.id, item.id);
    assert.equal(duplicateItem.kind, 'image');
    assert.equal(duplicateItem.status, 'pending');
    assert.equal(duplicateItem.mediaPath, realpathSync(img));
    assert.equal(duplicateItem.meta.media.sha256, item.meta.media.sha256);

    assert.equal((await send({ conversationId: 'wxid_x', kind: 'image', mediaPath: outside })).json().error.code, 'media_path_not_allowed');
    assert.equal((await send({ conversationId: 'wxid_x', kind: 'image', mediaPath: note })).json().error.code, 'unsupported_image_type');
    assert.equal((await send({ conversationId: 'wxid_x', kind: 'file', mediaPath: exe })).json().error.code, 'unsupported_file_type');
    assert.equal((await send({ conversationId: 'wxid_x', kind: 'file', mediaPath: large })).json().error.code, 'media_too_large');
    assert.equal((await send({ conversationId: 'wxid_x', kind: 'image', mediaPath: path.join(ctx.config.mediaDir, 'missing.png') })).json().error.code, 'media_not_found');
    assert.equal((await send({ conversationId: 'wxid_x', kind: 'text', text: 'x', mediaPath: img })).statusCode, 422);
    assert.equal((await send({ conversationId: 'wxid_x', kind: 'image', text: 'x' })).statusCode, 422);
    assert.equal((await send({ conversationId: 'wxid_x', kind: 'file', mediaPath: '' })).statusCode, 422);

    // 同一媒体换标题发往多个会话 → 全部正常入队
    const broadcastImg = path.join(ctx.config.mediaDir, 'broadcast.png');
    writeFileSync(broadcastImg, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('broadcast-image-bytes')]));
    for (let i = 1; i <= 6; i += 1) {
      const result = await send({ conversationId: `wxid_b${i}`, kind: 'image', mediaPath: broadcastImg, text: `图${i}` });
      assert.equal(result.statusCode, 202, `send ${i}: ${result.body}`);
    }
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
    await ctx.close();
  }
});

test('Agent 文本格式化/分段，以及 wx_send_image / wx_send_file / wx_send_voice / wx_send_video 工具', async () => {
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    enableAutoReplyConversations(ctx, account.id, 'wxid_friend');
    mkdirSync(ctx.config.agentWorkspace, { recursive: true });
    writeFileSync(
      path.join(ctx.config.agentWorkspace, 'pic.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x61, 0x67, 0x65, 0x6e, 0x74]),
    );
    writeFileSync(path.join(ctx.config.agentWorkspace, 'report.txt'), 'agent file report');
    writeFileSync(path.join(ctx.config.agentWorkspace, 'voice.silk'), 'agent voice bytes');
    writeFileSync(path.join(ctx.config.agentWorkspace, 'clip.mp4'), 'agent video bytes');
    let seq = 0;
    const send = async (content: string) => {
      await ctx.api('POST', `/api/dev/accounts/${account.id}/inbound`, {
        conversationId: 'wxid_friend',
        conversationType: 'private',
        senderId: 'wxid_friend',
        senderName: '阿明',
        kind: 'text',
        content,
        externalId: `media-agent-${++seq}`,
      });
      await ctx.bridge.agent.waitForIdle();
    };
    const outboxRows = (where: string, ...params: unknown[]) =>
      ctx.bridge.db.prepare(`SELECT * FROM outbox WHERE account_id = ? AND ${where} ORDER BY rowid`).all(account.id, ...params) as Array<Record<string, unknown>>;

    const longMarkdown = `# 今日安排\n\n**重点** 查看下面内容：\n${'这是一段很长的内容。'.repeat(260)}`;
    await send(longMarkdown);
    const textParts = outboxRows("conversation_id = 'wxid_friend' AND kind = 'text'");
    assert.ok(textParts.length >= 2, `expected split reply, got ${textParts.length}`);
    for (const part of textParts) {
      assert.ok([...String(part.content)].length <= 1800);
      assert.equal(String(part.content).includes('**'), false);
      assert.equal(/^#{1,6}\s/m.test(String(part.content)), false);
      const meta = JSON.parse(String(part.meta_json));
      assert.equal(meta.format.parts, textParts.length);
    }
    assert.match(String(textParts[0].content), /今日安排/);
    assert.match(String(textParts[0].content), /重点 查看下面内容/);
    assert.equal(JSON.parse(String(textParts[0].meta_json)).format.part, 1);

    await send('CALL wx_send_image {"conversation_id":"wxid_media_target","image_path":"pic.png","caption":"图片说明"}');
    const imageRows = outboxRows("conversation_id = 'wxid_media_target' AND kind = 'image'");
    assert.equal(imageRows.length, 1);
    assert.equal(imageRows[0].content, '[图片] pic.png');
    assert.ok(JSON.parse(String(imageRows[0].meta_json)).captionOutboxId);
    const imageCaptionId = JSON.parse(String(imageRows[0].meta_json)).captionOutboxId as string;
    const imageCaption = ctx.bridge.outbox.get(imageCaptionId);
    assert.equal(imageCaption.kind, 'text');
    assert.equal(imageCaption.content, '图片说明');
    assert.ok(String(imageRows[0].media_path).endsWith('pic.png'));
    assert.equal(JSON.parse(String(imageRows[0].meta_json)).agent.tool, 'wx_send_image');
    assert.match(String(imageRows[0].meta_json), /"sha256"/);

    await send('CALL wx_send_file {"conversation_id":"wxid_media_target","file_path":"report.txt"}');
    const fileRows = outboxRows("conversation_id = 'wxid_media_target' AND kind = 'file'");
    assert.equal(fileRows.length, 1);
    assert.equal(fileRows[0].content, '[文件] report.txt');
    assert.ok(String(fileRows[0].media_path).endsWith('report.txt'));
    assert.equal(JSON.parse(String(fileRows[0].meta_json)).agent.tool, 'wx_send_file');
    await send('CALL wx_send_voice {"conversation_id":"wxid_media_target","voice_path":"voice.silk"}');
    const voiceRows = outboxRows("conversation_id = 'wxid_media_target' AND kind = 'voice'");
    assert.equal(voiceRows.length, 1);
    assert.equal(voiceRows[0].content, '[语音] voice.silk');
    assert.equal(JSON.parse(String(voiceRows[0].meta_json)).agent.tool, 'wx_send_voice');
    await send('CALL wx_send_video {"conversation_id":"wxid_media_target","video_path":"clip.mp4"}');
    const videoRows = outboxRows("conversation_id = 'wxid_media_target' AND kind = 'video'");
    assert.equal(videoRows.length, 1);
    assert.equal(videoRows[0].content, '[视频] clip.mp4');
    assert.equal(JSON.parse(String(videoRows[0].meta_json)).agent.tool, 'wx_send_video');

    await send('CALL wx_send_image {"conversation_id":"wxid_media_target","image_path":"../escape.png"}');
    const outsideRows = outboxRows("conversation_id = 'wxid_media_target' AND kind = 'image'");
    assert.equal(outsideRows.length, 1);
    const latestReply = ctx.bridge.db.prepare(
      "SELECT * FROM outbox WHERE account_id = ? AND conversation_id = 'wxid_friend' ORDER BY rowid DESC LIMIT 1",
    ).get(account.id) as Record<string, unknown>;
    assert.match(String(latestReply.content), /Error|只能发送 Agent 工作目录内的文件/);
  } finally {
    await ctx.bridge.agent.waitForIdle();
    await ctx.close();
  }
});

test('媒体上传 API：Base64 写入私有媒体目录并可入队；拒绝非法类型/Base64/超限/未认证', async () => {
  const ctx = await createTestApp({ overrides: { mediaMaxBytes: 1024 } });
  try {
    await createMockAccount(ctx, { profile: 'balanced' });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
    const upload = await ctx.api('POST', '/api/media', {
      fileName: '../photo.png',
      kind: 'image',
      contentBase64: `data:image/png;base64,${pngBytes.toString('base64')}`,
    });
    assert.equal(upload.statusCode, 201, upload.body);
    const media = upload.json().media;
    assert.equal(media.kind, 'image');
    assert.equal(media.name, 'photo.png');
    assert.equal(media.size, pngBytes.length);
    assert.match(media.sha256, /^[0-9a-f]{64}$/);
    const uploadsDir = realpathSync(path.join(ctx.config.mediaDir, 'uploads'));
    assert.equal(path.dirname(media.mediaPath), uploadsDir);
    assert.equal(statSync(media.mediaPath).mode & 0o777, 0o600);
    assert.equal(readdirSync(uploadsDir).length, 1);

    const queued = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_upload',
      kind: 'image',
      mediaPath: media.mediaPath,
      text: '上传的图片',
    });
    assert.equal(queued.statusCode, 202, queued.body);
    assert.equal(queued.json().outbox.kind, 'image');
    assert.equal(queued.json().outbox.meta.media.sha256, media.sha256);
    assert.equal(queued.json().outbox.content.startsWith('[图片] upl_'), true);
    const uploadedCaption = ctx.bridge.outbox.get(queued.json().outbox.meta.captionOutboxId);
    assert.equal(uploadedCaption.kind, 'text');
    assert.equal(uploadedCaption.content, '上传的图片');
    const outboxId = queued.json().outbox.id;
    const preview = await ctx.api('GET', `/api/outbox/${outboxId}/media`);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.headers['content-type'], 'image/png');
    assert.equal(Buffer.from(preview.rawPayload).equals(pngBytes), true);
    const previewUnauthorized = await ctx.app.inject({ method: 'GET', url: `/api/outbox/${outboxId}/media` });
    assert.equal(previewUnauthorized.statusCode, 401);
    const textOnly = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_preview_text', text: '没有图片的记录' });
    assert.equal(textOnly.statusCode, 202, textOnly.body);
    const noPreview = await ctx.api('GET', `/api/outbox/${textOnly.json().outbox.id}/media`);
    assert.equal(noPreview.statusCode, 404);
    const fileUpload = await ctx.api('POST', '/api/media', {
      fileName: 'notes.txt',
      kind: 'file',
      contentBase64: Buffer.from('hello attachment').toString('base64'),
    });
    assert.equal(fileUpload.statusCode, 201, fileUpload.body);
    const queuedFile = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_upload',
      kind: 'file',
      mediaPath: fileUpload.json().media.mediaPath,
      text: '附件说明',
    });
    assert.equal(queuedFile.statusCode, 202, queuedFile.body);
    const fileOutbox = queuedFile.json().outbox.id;
    const fileDownload = await ctx.api('GET', `/api/outbox/${fileOutbox}/file`);
    assert.equal(fileDownload.statusCode, 200, fileDownload.body);
    assert.match(String(fileDownload.headers['content-disposition']), /notes\.txt/);
    assert.equal(Buffer.from(fileDownload.rawPayload).toString('utf8'), 'hello attachment');
    assert.equal(queuedFile.json().outbox.content.startsWith('[文件] upl_'), true);
    assert.equal((await ctx.api('GET', `/api/outbox/${outboxId}/file`)).statusCode, 404);
    assert.equal((await ctx.app.inject({ method: 'GET', url: `/api/outbox/${fileOutbox}/file` })).statusCode, 401);
    const namedUpload = await ctx.api('POST', '/api/media', {
      fileName: '季度报告.txt',
      kind: 'file',
      contentBase64: Buffer.from('named attachment').toString('base64'),
    });
    assert.equal(namedUpload.statusCode, 201);
    const namedQueue = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_upload_named',
      kind: 'file',
      mediaPath: namedUpload.json().media.mediaPath,
      fileName: namedUpload.json().media.name,
    });
    assert.equal(namedQueue.statusCode, 202, namedQueue.body);
    assert.equal(namedQueue.json().outbox.content, '[文件] 季度报告.txt');
    assert.equal(namedQueue.json().outbox.meta.media.displayName, '季度报告.txt');
    const escapeUpload = await ctx.api('POST', '/api/media', {
      fileName: 'safe.txt', kind: 'file', contentBase64: Buffer.from('escape-path attachment').toString('base64'),
    });
    const escapeQueue = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_upload_escape', kind: 'file', mediaPath: escapeUpload.json().media.mediaPath, fileName: '../逃逸.txt',
    });
    assert.equal(escapeQueue.statusCode, 202, escapeQueue.body);
    assert.equal(escapeQueue.json().outbox.content, '[文件] 逃逸.txt');
    const voiceUpload = await ctx.api('POST', '/api/media', {
      fileName: 'voice.silk',
      kind: 'voice',
      contentBase64: Buffer.from('voice-bytes').toString('base64'),
    });
    assert.equal(voiceUpload.statusCode, 201, voiceUpload.body);
    const queuedVoice = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_upload_voice',
      kind: 'voice',
      mediaPath: voiceUpload.json().media.mediaPath,
      text: '语音说明',
    });
    assert.equal(queuedVoice.statusCode, 202, queuedVoice.body);
    assert.equal(queuedVoice.json().outbox.kind, 'voice');
    assert.equal(ctx.bridge.outbox.get(queuedVoice.json().outbox.meta.captionOutboxId).content, '语音说明');
    const videoUpload = await ctx.api('POST', '/api/media', {
      fileName: 'clip.mp4',
      kind: 'video',
      contentBase64: Buffer.from('video-bytes').toString('base64'),
    });
    assert.equal(videoUpload.statusCode, 201, videoUpload.body);
    const queuedVideo = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_upload_video',
      kind: 'video',
      mediaPath: videoUpload.json().media.mediaPath,
    });
    assert.equal(queuedVideo.statusCode, 202, queuedVideo.body);
    assert.equal(queuedVideo.json().outbox.kind, 'video');

    const badExt = await ctx.api('POST', '/api/media', { fileName: 'evil.exe', kind: 'file', contentBase64: pngBytes.toString('base64') });
    assert.equal(badExt.statusCode, 422);
    assert.equal(badExt.json().error.code, 'unsupported_file_type');
    const badImage = await ctx.api('POST', '/api/media', { fileName: 'note.txt', kind: 'image', contentBase64: pngBytes.toString('base64') });
    assert.equal(badImage.json().error.code, 'unsupported_image_type');
    const badBase64 = await ctx.api('POST', '/api/media', { fileName: 'pic.png', kind: 'image', contentBase64: 'not base64 !!!' });
    assert.equal(badBase64.json().error.code, 'invalid_media_upload');
    const tooLarge = await ctx.api('POST', '/api/media', { fileName: 'big.png', kind: 'image', contentBase64: Buffer.alloc(2000, 1).toString('base64') });
    assert.equal(tooLarge.json().error.code, 'media_too_large');
    const empty = await ctx.api('POST', '/api/media', { fileName: 'empty.png', kind: 'image', contentBase64: '' });
    assert.equal(empty.statusCode, 422);
    const unauthorized = await ctx.app.inject({
      method: 'POST',
      url: '/api/media',
      payload: { fileName: 'pic.png', kind: 'image', contentBase64: pngBytes.toString('base64') },
    });
    assert.equal(unauthorized.statusCode, 401);
    assert.equal(readdirSync(uploadsDir).length, 6);
  } finally {
    await ctx.close();
  }
});

test('媒体内容签名：伪装扩展名的图片与可执行/脚本文件被拒绝', async () => {
  const ctx = await createTestApp({ overrides: { mediaMaxBytes: 2048 } });
  try {
    await createMockAccount(ctx, { profile: 'balanced' });
    mkdirSync(ctx.config.mediaDir, { recursive: true });
    const fakeImage = path.join(ctx.config.mediaDir, 'fake.png');
    writeFileSync(fakeImage, 'this is not a png');
    const fakeMz = path.join(ctx.config.mediaDir, 'report.txt');
    writeFileSync(fakeMz, Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]));
    const fakeElf = path.join(ctx.config.mediaDir, 'data.bin');
    writeFileSync(fakeElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
    const fakeScript = path.join(ctx.config.mediaDir, 'notes.txt');
    writeFileSync(fakeScript, '#!/bin/sh\necho hi\n');
    const send = (body: Record<string, unknown>) => ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_sig', ...body });
    assert.equal((await send({ kind: 'image', mediaPath: fakeImage, text: '假图片' })).json().error.code, 'invalid_image_content');
    assert.equal((await send({ kind: 'file', mediaPath: fakeMz, text: '假文本' })).json().error.code, 'dangerous_file_signature');
    assert.equal((await send({ kind: 'file', mediaPath: fakeElf, text: '假数据' })).json().error.code, 'dangerous_file_signature');
    assert.equal((await send({ kind: 'file', mediaPath: fakeScript, text: '假笔记' })).json().error.code, 'dangerous_file_signature');
    const uploadFakeImage = await ctx.api('POST', '/api/media', {
      fileName: 'fake.png',
      kind: 'image',
      contentBase64: Buffer.from('not png bytes').toString('base64'),
    });
    assert.equal(uploadFakeImage.json().error.code, 'invalid_image_content');
    const uploadFakeMz = await ctx.api('POST', '/api/media', {
      fileName: 'readme.txt',
      kind: 'file',
      contentBase64: Buffer.from([0x4d, 0x5a, 0x90, 0x00]).toString('base64'),
    });
    assert.equal(uploadFakeMz.json().error.code, 'dangerous_file_signature');
    const fakeJpeg = path.join(ctx.config.mediaDir, 'real.jpg');
    writeFileSync(fakeJpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]));
    const jpeg = await send({ kind: 'image', mediaPath: fakeJpeg, text: '有效 JPEG 头部' });
    assert.equal(jpeg.statusCode, 202, jpeg.body);
    assert.equal(jpeg.json().outbox.kind, 'image');
  } finally {
    await ctx.close();
  }
});

test('Agent wx_get_media：经 Native API 下载非文本附件到 inbox，并可用 saved_path 再发送', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp({ overrides: { agentEnabled: true, agentProvider: 'mock' } });
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '媒体Native API',
      adapter: 'native-api',
      adapterConfig: { baseUrl: `${nativeApi.baseUrl}/`, apiKey: 'sc-secret-key' },
      profile: 'balanced',
      warmupStartedAt: null,
    });
    assert.equal(created.statusCode, 201, created.body);
    const account = created.json().account;
    await waitFor(async () => {
      const current = await ctx.api('GET', `/api/accounts/${account.id}`);
      return current.json().account.status === 'online';
    });
    nativeApi.emit('message', {
      conversationId: 'wxid_media_in',
      conversationName: '朋友',
      conversationType: 'private',
      senderId: 'wxid_media_in',
      senderName: '朋友',
      kind: 'image',
      content: '',
      externalId: 'sc_img_1',
    });
    let inbound: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    await waitFor(() => {
      inbound = ctx.bridge.messages.list({ accountId: account.id, conversationId: 'wxid_media_in', limit: 10 })
        .find((message) => message.externalId === 'sc_img_1');
      return Boolean(inbound);
    });
    assert.ok(inbound);
    const preview = await ctx.api('GET', `/api/messages/${inbound.id}/media`);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.headers['content-type'], 'image/png');
    assert.equal(Buffer.from(preview.rawPayload).subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), true);
    const textPreview = await ctx.api('GET', '/api/messages/not-a-message/media');
    assert.equal(textPreview.statusCode, 404);
    const fetched = await ctx.api('POST', '/api/agent/chat', {
      accountId: account.id,
      conversationId: 'wxid_media_in',
      senderId: 'wxid_media_in',
      senderName: '朋友',
      text: `CALL wx_get_media {"message_id":"${inbound.id}"}`,
      deliver: false,
    });
    assert.equal(fetched.statusCode, 200, fetched.body);
    const toolCall = fetched.json().result.toolCalls[0];
    assert.equal(toolCall.name, 'wx_get_media');
    assert.equal(toolCall.ok, true, toolCall.output);
    const saved = JSON.parse(toolCall.output);
    assert.match(String(saved.saved_path), /^inbox\/.+\.png$/);
    const savedFile = path.join(ctx.config.agentWorkspace, String(saved.saved_path));
    assert.equal(realpathSync(savedFile).startsWith(realpathSync(ctx.config.agentWorkspace)), true);
    assert.equal(statSync(savedFile).mode & 0o777, 0o600);
    const mediaRequest = nativeApi.requests.find((request) => request.method === 'POST' && request.path === '/media');
    assert.ok(mediaRequest);
    assert.equal(mediaRequest.json.conversationId, 'wxid_media_in');
    assert.equal(mediaRequest.json.messageId, 'sc_img_1');
    assert.equal(mediaRequest.json.maxBytes, ctx.config.mediaMaxBytes);

    const resent = await ctx.api('POST', '/api/agent/chat', {
      accountId: account.id,
      conversationId: 'wxid_media_in',
      senderId: 'wxid_media_in',
      text: `CALL wx_send_image {"conversation_id":"wxid_media_forward","image_path":"${saved.saved_path}","caption":"转发的图片"}`,
      deliver: false,
    });
    assert.equal(resent.statusCode, 200, resent.body);
    assert.equal(resent.json().result.toolCalls[0].ok, true, resent.json().result.toolCalls[0].output);
    const forwarded = ctx.bridge.db.prepare("SELECT * FROM outbox WHERE account_id = ? AND conversation_id = 'wxid_media_forward'")
      .get(account.id) as Record<string, unknown>;
    assert.equal(forwarded.kind, 'image');
    assert.equal(String(forwarded.content).startsWith('[图片] '), true);
    const forwardedMeta = JSON.parse(String(forwarded.meta_json));
    assert.ok(String(forwardedMeta.captionOutboxId));
    assert.equal(ctx.bridge.outbox.get(String(forwardedMeta.captionOutboxId)).content, '转发的图片');
    assert.ok(String(forwarded.media_path).endsWith('.png'));
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('媒体 caption 幂等键：前 180 字符相同的两个长键仍生成独立 caption', async () => {
  const ctx = await createTestApp();
  try {
    const account = await createMockAccount(ctx, { profile: 'balanced' });
    mkdirSync(ctx.config.mediaDir, { recursive: true });
    const img = path.join(ctx.config.mediaDir, 'caption-collision.png');
    writeFileSync(img, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('caption-image')]));
    const prefix = 'k'.repeat(180);
    const send = (idempotencyKey: string, text: string) => ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_caption_collision',
      kind: 'image',
      mediaPath: img,
      text,
      idempotencyKey,
    });
    const first = await send(`${prefix}A`, '第一张图的说明');
    assert.equal(first.statusCode, 202, first.body);
    const second = await send(`${prefix}B`, '第二张图的说明');
    assert.equal(second.statusCode, 202, second.body);
    const firstItem = first.json().outbox;
    const secondItem = second.json().outbox;
    assert.notEqual(firstItem.id, secondItem.id);
    const firstCaption = ctx.bridge.outbox.get(firstItem.meta.captionOutboxId);
    const secondCaption = ctx.bridge.outbox.get(secondItem.meta.captionOutboxId);
    assert.notEqual(firstCaption.id, secondCaption.id, '长幂等键不能因前 180 字符相同而复用同一条 caption');
    assert.equal(firstCaption.content, '第一张图的说明');
    assert.equal(secondCaption.content, '第二张图的说明');
    assert.notEqual(firstCaption.idempotencyKey, secondCaption.idempotencyKey);
    assert.match(String(firstCaption.idempotencyKey), /^cap:[0-9a-f]{64}$/);
    const captionRows = ctx.bridge.db.prepare(
      "SELECT id FROM outbox WHERE account_id = ? AND kind = 'text' AND json_extract(meta_json, '$.mediaCaptionOf') IS NOT NULL",
    ).all(account.id);
    assert.equal(captionRows.length, 2);
  } finally {
    await ctx.close();
  }
});
