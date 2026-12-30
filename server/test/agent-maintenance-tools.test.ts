import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWxMaintenanceTools } from '../src/agent/wx-maintenance-tools.js';
import type { AgentToolContext, JsonObject } from '../src/agent/types.js';
import type { WxToolDeps } from '../src/agent/wx-tools.js';
import type { Account, Message } from '../src/domain/types.js';

const ZIP = Buffer.from('PK\x03\x04maintenance-zip');

function parseOutput(output: string): Record<string, unknown> {
  const value = JSON.parse(output) as unknown;
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function message(id: string, conversationId: string, externalId: string): Message {
  return {
    id,
    accountId: 'acc-maintenance',
    conversationId,
    conversationName: null,
    conversationType: conversationId.endsWith('@chatroom') ? 'group' : 'private',
    senderId: 'wxid_a',
    senderName: null,
    direction: 'in',
    kind: 'text',
    content: id,
    mediaPath: null,
    externalId,
    isSelf: false,
    role: 'user',
    meta: {},
    createdAt: 1,
  };
}

function setup() {
  const workspace = mkdtempSync(path.join(tmpdir(), 'wxbridge-maintenance-'));
  const messages = new Map<string, Message>([
    ['local-1', message('local-1', 'room@chatroom', 'ext-1')],
    ['local-2', message('local-2', 'room@chatroom', 'ext-2')],
    ['local-3', message('local-3', 'other@chatroom', 'ext-3')],
  ]);
  const calls: Array<{ accountId: string; domain: string; action: string; payload: Record<string, unknown> }> = [];
  let nextResult: Record<string, unknown> = {};
  const deps = {
    messages: { findById: (id: string) => messages.get(id) },
    users: {},
    outbox: {},
    adapters: {},
    config: { agentWorkspace: workspace, mediaDir: path.join(workspace, 'media'), mediaMaxBytes: 1024 * 1024 },
    social: {
      async perform(accountId: string, domain: string, action: string, payload: Record<string, unknown>) {
        calls.push({ accountId, domain, action, payload });
        return nextResult;
      },
    },
  } as unknown as WxToolDeps;
  const tools = new Map(createWxMaintenanceTools(deps).map((tool) => [tool.name, tool]));
  const context: AgentToolContext = {
    account: { id: 'acc-maintenance', name: 'Maintenance' } as Account,
    accountId: 'acc-maintenance',
    conversationId: 'room@chatroom',
    conversationType: 'group',
    senderId: 'wxid_a',
    senderName: 'A',
    runId: 'run-maintenance',
    sessionId: 'session-maintenance',
  };
  const run = async (toolName: string, args: JsonObject): Promise<Record<string, unknown>> => {
    const tool = tools.get(toolName)!;
    return parseOutput(await tool.execute(args, context));
  };
  return {
    workspace,
    calls,
    tools,
    run,
    setResult: (value: Record<string, unknown>) => { nextResult = value; },
    cleanup: () => rmSync(workspace, { recursive: true, force: true }),
  };
}

test('维护工具：注册两个工具并声明严格 schema', () => {
  const fixture = setup();
  try {
    assert.deepEqual([...fixture.tools.keys()], ['wx_manage_message_downloads', 'wx_manage_media_jobs']);
    for (const tool of fixture.tools.values()) {
      assert.equal(tool.source, 'wx-bridge');
      assert.equal(tool.parameters.additionalProperties, false);
      assert.ok(tool.description.length > 0 && tool.description.length <= 500);
    }
  } finally {
    fixture.cleanup();
  }
});

test('维护工具：消息下载 bundle 的 start/get/cancel/save 映射与二进制落盘', async () => {
  const fixture = setup();
  try {
    fixture.setResult({ id: 'bundle-1', state: 'preparing' });
    const started = await fixture.run('wx_manage_message_downloads', {
      action: 'start',
      message_ids: ['local-1', 'local-2', 'local-1'],
      standard: true,
      cached_only: false,
    });
    assert.equal(started.bundle_id, 'bundle-1');
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc-maintenance',
      domain: 'native/messages',
      action: 'download-detach',
      payload: { messageIds: ['ext-1', 'ext-2'], fromChat: 'room@chatroom', standard: true, cachedOnly: false },
    });

    fixture.setResult({ id: 'bundle-1', state: 'ready' });
    const got = await fixture.run('wx_manage_message_downloads', { action: 'get', bundle_id: 'bundle-1' });
    assert.equal(got.state, 'ready');
    assert.deepEqual(fixture.calls.at(-1)?.payload, { id: 'bundle-1' });
    await fixture.run('wx_manage_message_downloads', { action: 'cancel', bundle_id: 'bundle-1', idempotency_key: 'cancel-1' });
    assert.equal(fixture.calls.at(-1)?.action, 'downloads-cancel');
    assert.deepEqual(fixture.calls.at(-1)?.payload, { id: 'bundle-1', idempotencyKey: 'cancel-1' });

    fixture.setResult({
      media: {
        contentBase64: ZIP.toString('base64'),
        contentType: 'application/zip',
        filename: 'messages.zip',
      },
    });
    const savedZip = await fixture.run('wx_manage_message_downloads', { action: 'save', bundle_id: 'bundle-1' });
    assert.equal(fixture.calls.at(-1)?.action, 'downloads-save');
    assert.deepEqual(fixture.calls.at(-1)?.payload, { id: 'bundle-1', format: 'zip' });
    assert.equal(savedZip.format, 'zip');
    assert.match(String(savedZip.saved_path), /^inbox\/message-bundle-/);
    assert.deepEqual(readFileSync(path.join(fixture.workspace, String(savedZip.saved_path))), ZIP);
    assert.equal(JSON.stringify(savedZip).includes(ZIP.toString('base64')), false);

    fixture.setResult({
      files: [
        { name: 'nested/chat.txt', contentBase64: Buffer.from('hello').toString('base64') },
        { name: 'photo.jpg', contentBase64: Buffer.from([0xff, 0xd8, 0xff]).toString('base64') },
      ],
    });
    const savedDir = await fixture.run('wx_manage_message_downloads', { action: 'save', bundle_id: 'bundle-1', format: 'dir' });
    assert.equal(savedDir.format, 'dir');
    assert.equal(Array.isArray(savedDir.saved_paths), true);
    assert.equal((savedDir.saved_paths as string[]).length, 2);
    assert.equal(readFileSync(path.join(fixture.workspace, 'inbox', String((savedDir.saved_paths as string[])[0]).split('/').slice(1).join('/')), 'utf8'), 'hello');

    await assert.rejects(
      () => fixture.run('wx_manage_message_downloads', { action: 'start', message_ids: ['local-1', 'local-3'] }),
      /不同会话/,
    );
    await assert.rejects(
      () => fixture.run('wx_manage_message_downloads', { action: 'start', message_ids: ['local-1'], from_chat: 'other@chatroom' }),
      /不一致/,
    );
    await assert.rejects(
      () => fixture.run('wx_manage_message_downloads', { action: 'get', bundle_id: '../bad' }),
      /bundle_id/,
    );
    await assert.rejects(
      () => fixture.run('wx_manage_message_downloads', { action: 'save', bundle_id: 'bundle-1', format: 'rar' }),
      /zip.*dir/,
    );
    await assert.rejects(
      () => fixture.run('wx_manage_message_downloads', { action: 'get', bundle_id: 'bundle-1', standard: true }),
      /未知参数/,
    );
    fixture.setResult({ files: [{ name: '../escape.txt', contentBase64: Buffer.from('x').toString('base64') }] });
    await assert.rejects(
      () => fixture.run('wx_manage_message_downloads', { action: 'save', bundle_id: 'bundle-1', format: 'dir' }),
      /路径非法/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('维护工具：媒体任务 get/cancel/retry/repair-writeback 映射与参数校验', async () => {
  const fixture = setup();
  try {
    fixture.setResult({ id: 'job_1', state: 'failed' });
    await fixture.run('wx_manage_media_jobs', { action: 'get', job_id: 'job_1' });
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc-maintenance', domain: 'native/media-jobs', action: 'get', payload: { id: 'job_1' },
    });
    await fixture.run('wx_manage_media_jobs', { action: 'cancel', job_id: 'job_1', idempotency_key: 'cancel-job' });
    assert.equal(fixture.calls.at(-1)?.action, 'cancel');
    assert.deepEqual(fixture.calls.at(-1)?.payload, { id: 'job_1', idempotencyKey: 'cancel-job' });
    await fixture.run('wx_manage_media_jobs', {
      action: 'retry', job_id: 'job_1', reuse_completed_upload: true, idempotency_key: 'retry-job',
    });
    assert.equal(fixture.calls.at(-1)?.action, 'retry');
    assert.deepEqual(fixture.calls.at(-1)?.payload, {
      id: 'job_1', reuseCompletedUpload: true, idempotencyKey: 'retry-job',
    });
    await fixture.run('wx_manage_media_jobs', {
      action: 'repair-writeback', limit: 10, detach: true, wait: 20, idempotency_key: 'repair-1',
    });
    assert.equal(fixture.calls.at(-1)?.action, 'repair-writeback');
    assert.deepEqual(fixture.calls.at(-1)?.payload, { limit: 10, detach: true, wait: 20, idempotencyKey: 'repair-1' });

    await assert.rejects(() => fixture.run('wx_manage_media_jobs', { action: 'get' }), /job_id/);
    await assert.rejects(() => fixture.run('wx_manage_media_jobs', { action: 'retry', job_id: '   ' }), /job_id/);
    await assert.rejects(() => fixture.run('wx_manage_media_jobs', { action: 'repair-writeback', limit: 0 }), /1–100/);
    await assert.rejects(() => fixture.run('wx_manage_media_jobs', { action: 'get', job_id: 'job_1', limit: 5 }), /未知参数/);
    await assert.rejects(() => fixture.run('wx_manage_media_jobs', { action: 'delete', job_id: 'job_1' }), /action/);
  } finally {
    fixture.cleanup();
  }
});
