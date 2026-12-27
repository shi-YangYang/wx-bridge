import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockAccount, createTestApp } from './helpers.js';

test('发送记录媒体预览：图片/视频/语音可内联读取，视频/语音支持 Range，文件仍走独立下载', async () => {
  const ctx = await createTestApp();
  try {
    await createMockAccount(ctx);

    // 视频：完整响应 + 首段 Range + 越界 Range
    const videoBytes = Buffer.from('video-bytes-0123456789-abcdef');
    const videoUpload = await ctx.api('POST', '/api/media', {
      fileName: 'clip.mp4', kind: 'video', contentBase64: videoBytes.toString('base64'),
    });
    assert.equal(videoUpload.statusCode, 201, videoUpload.body);
    const queuedVideo = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_outbox_media', kind: 'video', mediaPath: videoUpload.json().media.mediaPath,
    });
    assert.equal(queuedVideo.statusCode, 202, queuedVideo.body);
    const videoId = queuedVideo.json().outbox.id;
    const video = await ctx.api('GET', `/api/outbox/${videoId}/media`);
    assert.equal(video.statusCode, 200, video.body);
    assert.equal(video.headers['content-type'], 'video/mp4');
    assert.equal(video.headers['accept-ranges'], 'bytes');
    assert.equal(Buffer.from(video.rawPayload).equals(videoBytes), true);
    const videoRange = await ctx.api('GET', `/api/outbox/${videoId}/media`, undefined, { range: 'bytes=0-4' });
    assert.equal(videoRange.statusCode, 206, videoRange.body);
    assert.equal(videoRange.headers['content-type'], 'video/mp4');
    assert.equal(videoRange.headers['content-range'], `bytes 0-4/${videoBytes.length}`);
    assert.equal(videoRange.headers['content-length'], '5');
    assert.equal(Buffer.from(videoRange.rawPayload).toString('utf8'), 'video');
    const videoInvalidRange = await ctx.api('GET', `/api/outbox/${videoId}/media`, undefined, { range: 'bytes=999-1000' });
    assert.equal(videoInvalidRange.statusCode, 416);
    assert.equal(videoInvalidRange.headers['content-range'], `bytes */${videoBytes.length}`);

    // 语音：音频 MIME + 后缀 Range
    const voiceBytes = Buffer.from('ID3-voice-bytes-abcdef');
    const voiceUpload = await ctx.api('POST', '/api/media', {
      fileName: 'voice.mp3', kind: 'voice', contentBase64: voiceBytes.toString('base64'),
    });
    assert.equal(voiceUpload.statusCode, 201, voiceUpload.body);
    const queuedVoice = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_outbox_media', kind: 'voice', mediaPath: voiceUpload.json().media.mediaPath,
    });
    assert.equal(queuedVoice.statusCode, 202, queuedVoice.body);
    const voiceId = queuedVoice.json().outbox.id;
    const voice = await ctx.api('GET', `/api/outbox/${voiceId}/media`);
    assert.equal(voice.statusCode, 200, voice.body);
    assert.equal(voice.headers['content-type'], 'audio/mpeg');
    assert.equal(Buffer.from(voice.rawPayload).equals(voiceBytes), true);
    const voiceSuffix = await ctx.api('GET', `/api/outbox/${voiceId}/media`, undefined, { range: 'bytes=-2' });
    assert.equal(voiceSuffix.statusCode, 206, voiceSuffix.body);
    assert.equal(voiceSuffix.headers['content-range'], `bytes ${voiceBytes.length - 2}-${voiceBytes.length - 1}/${voiceBytes.length}`);
    assert.equal(Buffer.from(voiceSuffix.rawPayload).toString('utf8'), 'ef');

    // 文件附件不通过 /media 暴露；文本记录仍 404；未认证 401
    const fileUpload = await ctx.api('POST', '/api/media', {
      fileName: 'notes.txt', kind: 'file', contentBase64: Buffer.from('attachment').toString('base64'),
    });
    const queuedFile = await ctx.api('POST', '/api/messages/send', {
      conversationId: 'wxid_outbox_media', kind: 'file', mediaPath: fileUpload.json().media.mediaPath,
    });
    const fileId = queuedFile.json().outbox.id;
    assert.equal((await ctx.api('GET', `/api/outbox/${fileId}/media`)).statusCode, 404);
    const text = await ctx.api('POST', '/api/messages/send', { conversationId: 'wxid_outbox_media', text: '文本记录' });
    assert.equal((await ctx.api('GET', `/api/outbox/${text.json().outbox.id}/media`)).statusCode, 404);
    const unauth = await ctx.app.inject({ method: 'GET', url: `/api/outbox/${videoId}/media`, headers: { range: 'bytes=0-4' } });
    assert.equal(unauth.statusCode, 401);
  } finally {
    await ctx.close();
  }
});
