import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWxBatchMediaTools } from '../src/agent/wx-batch-media-tools.js';
import type { AgentToolContext, JsonObject } from '../src/agent/types.js';
import type { WxToolDeps } from '../src/agent/wx-tools.js';
import type { Account, Message } from '../src/domain/types.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x70]);

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'wxbridge-batch-media-'));
  const workspace = path.join(root, 'workspace');
  const media = path.join(root, 'media');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(media, { recursive: true });
  const image = path.join(workspace, 'one.png');
  const video = path.join(workspace, 'two.mp4');
  writeFileSync(image, PNG);
  writeFileSync(video, Buffer.from('fake-mp4'));
  const outside = path.join(root, 'outside.png');
  writeFileSync(outside, PNG);
  const enqueued: Array<Record<string, unknown>> = [];
  const quoted: Message = {
    id: 'local-quoted',
    accountId: 'acc-batch',
    conversationId: 'room@chatroom',
    conversationName: null,
    conversationType: 'group',
    senderId: 'wxid_a',
    senderName: null,
    direction: 'in',
    kind: 'text',
    content: 'quote',
    mediaPath: null,
    externalId: 'ext-quoted',
    isSelf: false,
    role: 'user',
    meta: {},
    createdAt: 1,
  };
  const deps = {
    messages: { findById: (id: string) => (id === 'local-quoted' ? quoted : undefined) },
    users: {},
    social: {},
    adapters: {},
    config: { agentWorkspace: workspace, mediaDir: media, mediaMaxBytes: 4096 },
    outbox: {
      enqueue(input: Record<string, unknown>) {
        enqueued.push(input);
        return { id: `out-${enqueued.length}`, kind: 'text' };
      },
    },
  } as unknown as WxToolDeps;
  const tool = createWxBatchMediaTools(deps).find((item) => item.name === 'wx_send_media_batch')!;
  const context = {
    account: { id: 'acc-batch' } as Account,
    accountId: 'acc-batch',
    conversationId: 'room@chatroom',
    conversationType: 'group',
    senderId: 'wxid_a',
    senderName: 'A',
    runId: 'run-batch',
    sessionId: 'session-batch',
  } as AgentToolContext;
  const run = async (args: JsonObject) => {
    const output = await tool.execute(args, context);
    return JSON.parse(output) as Record<string, unknown>;
  };
  return {
    root,
    workspace,
    media,
    image,
    video,
    outside,
    enqueued,
    tool,
    run,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('wx_send_media_batch：入队参数、meta.nativeSend、路径与质量校验', async () => {
  const fixture = setup();
  try {
    assert.ok(fixture.tool.description.startsWith('Queue '));
    assert.equal(fixture.tool.parameters.additionalProperties, false);
    const result = await fixture.run({
      files: ['one.png', fixture.image, fixture.video],
      as_set: true,
      image_quality: 'original',
      video_quality: 'original',
      quote_message_id: 'local-quoted',
      idempotency_key: 'batch-key-1',
    });
    assert.equal(result.queued, true);
    assert.equal(result.media_count, 3);
    assert.equal(result.outbox_id, 'out-1');
    const enqueued = fixture.enqueued[0]!;
    assert.equal(enqueued.kind, 'text');
    assert.equal(enqueued.conversationId, 'room@chatroom');
    assert.equal(enqueued.idempotencyKey, 'batch-key-1');
    assert.deepEqual(enqueued.meta, {
      agent: { runId: 'run-batch', sessionId: 'session-batch', tool: 'wx_send_media_batch' },
      nativeSend: {
        action: 'media-batch',
        paths: [realpathSync(fixture.image), realpathSync(fixture.image), realpathSync(fixture.video)],
        asSet: true,
        imageQuality: 'original',
        videoQuality: 'original',
        quoteMessageId: 'ext-quoted',
      },
    });

    await fixture.run({ files: [fixture.image] });
    assert.equal(fixture.enqueued.at(-1)?.conversationId, 'room@chatroom');
    await assert.rejects(() => fixture.run({ files: [] }), /1–10/);
    await assert.rejects(() => fixture.run({ files: [fixture.image, fixture.image], as_set: true }), /至少需要 3 个/);
    await assert.rejects(() => fixture.run({ files: ['missing.png'] }), /媒体文件不存在/);
    await assert.rejects(() => fixture.run({ files: [fixture.outside] }), /不在允许的目录/);
    await assert.rejects(() => fixture.run({ files: [fixture.image], image_quality: 'huge' }), /standard 或 original/);
    await assert.rejects(() => fixture.run({ files: [fixture.image], quote_message_id: 'none' }), /引用的消息不存在/);
    await assert.rejects(() => fixture.run({ files: [fixture.image], unknown: 1 }), /未知|不支持/);
  } finally {
    fixture.cleanup();
  }
});
