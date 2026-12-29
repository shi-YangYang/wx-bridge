import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { FakeNativeApi, createTestApp, waitFor } from './helpers.js';

test('视频消息预览：支持 Native API 入站下载、出站媒体文件与 HTTP Range 分段', async () => {
  const nativeApi = await FakeNativeApi.start();
  const videoBytes = Buffer.from('fake-mp4-video-payload-0123456789');
  nativeApi.mediaHandler = () => ({
    status: 200,
    body: {
      ok: true,
      media: {
        contentBase64: videoBytes.toString('base64'),
        contentType: 'video/mp4',
        filename: 'clip.mp4',
        size: videoBytes.length,
        sha256: 'b'.repeat(64),
      },
    },
  });
  const ctx = await createTestApp();
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '视频账号', adapter: 'native-api', adapterConfig: { baseUrl: `${nativeApi.baseUrl}/`, apiKey: 'sc-secret-key' }, profile: 'balanced', warmupStartedAt: null,
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
    nativeApi.emit('message', {
      conversationId: 'wxid_video_in', conversationName: '视频好友', conversationType: 'private',
      senderId: 'wxid_video_in', senderName: '视频好友', kind: 'video', content: '', externalId: 'sc_video_1',
    });
    let inbound: ReturnType<typeof ctx.bridge.messages.list>[number] | undefined;
    await waitFor(() => {
      inbound = ctx.bridge.messages.list({ accountId, conversationId: 'wxid_video_in', limit: 10 }).find((message) => message.externalId === 'sc_video_1');
      return Boolean(inbound);
    });
    assert.ok(inbound);
    const full = await ctx.api('GET', `/api/messages/${inbound.id}/media`);
    assert.equal(full.statusCode, 200, full.body);
    assert.equal(full.headers['content-type'], 'video/mp4');
    assert.equal(full.headers['accept-ranges'], 'bytes');
    assert.deepEqual(full.rawPayload, videoBytes);

    const part = await ctx.api('GET', `/api/messages/${inbound.id}/media`, undefined, { range: 'bytes=0-7' });
    assert.equal(part.statusCode, 206);
    assert.equal(part.headers['content-range'], `bytes 0-7/${videoBytes.length}`);
    assert.equal(part.headers['content-length'], '8');
    assert.deepEqual(part.rawPayload, videoBytes.subarray(0, 8));
    const suffix = await ctx.api('GET', `/api/messages/${inbound.id}/media`, undefined, { range: 'bytes=-4' });
    assert.equal(suffix.statusCode, 206);
    assert.deepEqual(suffix.rawPayload, videoBytes.subarray(-4));
    const invalid = await ctx.api('GET', `/api/messages/${inbound.id}/media`, undefined, { range: 'bytes=99999-' });
    assert.equal(invalid.statusCode, 416);

    // 出站视频（本地媒体目录）：由受控媒体路径读取并支持 Range
    const account = ctx.bridge.accounts.get(accountId);
    mkdirSync(ctx.config.agentWorkspace, { recursive: true });
    const localPath = path.join(ctx.config.agentWorkspace, 'outbound.mp4');
    writeFileSync(localPath, videoBytes);
    const outbound = ctx.bridge.messages.recordOutbound(account, {
      conversationId: 'wxid_video_out', conversationType: 'private', content: '[视频] outbound.mp4', kind: 'video', mediaPath: localPath,
    });
    const outResponse = await ctx.api('GET', `/api/messages/${outbound.id}/media`, undefined, { range: 'bytes=5-' });
    assert.equal(outResponse.statusCode, 206);
    assert.equal(outResponse.headers['content-type'], 'video/mp4');
    assert.deepEqual(outResponse.rawPayload, videoBytes.subarray(5));
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});
