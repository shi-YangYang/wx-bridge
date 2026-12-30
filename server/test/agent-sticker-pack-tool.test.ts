import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWxChatTools } from '../src/agent/wx-chat-tools.js';
import type { AgentToolContext } from '../src/agent/types.js';
import type { WxToolDeps } from '../src/agent/wx-tools.js';
import type { Account } from '../src/domain/types.js';

test('wx_download_sticker_pack：导出表情包目录并安全落盘，不返回 Base64', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'wxbridge-sticker-pack-'));
  try {
    const gif = Buffer.from('GIF89apack-sticker');
    const index = Buffer.from('{"version":1,"items":[]}');
    const calls: Array<Record<string, unknown>> = [];
    const deps = {
      messages: {},
      users: {},
      outbox: {},
      adapters: {},
      config: {
        agentWorkspace: workspace,
        mediaDir: path.join(workspace, 'media'),
        mediaMaxBytes: 4096,
      },
      social: {
        async perform(accountId: string, domain: string, action: string, payload: Record<string, unknown>) {
          calls.push({ accountId, domain, action, payload });
          return {
            files: [
              { name: '001.gif', contentBase64: gif.toString('base64') },
              { name: 'index.json', contentBase64: index.toString('base64') },
            ],
            result: { packId: 'pack_1' },
          };
        },
      },
    } as unknown as WxToolDeps;
    const tools = new Map(createWxChatTools(deps).map((tool) => [tool.name, tool]));
    const tool = tools.get('wx_download_sticker_pack');
    assert.ok(tool);
    const context = {
      account: { id: 'acc-pack' } as Account,
      accountId: 'acc-pack',
      conversationId: 'room',
      conversationType: 'group',
      senderId: 'wxid_a',
      senderName: 'A',
      runId: 'run-pack',
      sessionId: 'session-pack',
    } as AgentToolContext;
    const output = await tool.execute({ pack_id: 'pack_1', resume: true, wait: 20 }, context);
    assert.deepEqual(calls.at(-1), {
      accountId: 'acc-pack',
      domain: 'native/stickers',
      action: 'packs-download',
      payload: { id: 'pack_1', resume: true, wait: 20 },
    });
    const parsed = JSON.parse(output) as Record<string, unknown>;
    assert.equal(parsed.pack_id, 'pack_1');
    assert.equal(parsed.total_size, gif.length + index.length);
    const savedPaths = parsed.saved_paths as string[];
    assert.equal(savedPaths.length, 2);
    assert.match(savedPaths[0]!, /^inbox\/sticker-pack-pack_1-/);
    assert.deepEqual(readFileSync(path.join(workspace, savedPaths[0]!)), gif);
    assert.deepEqual(readFileSync(path.join(workspace, savedPaths[1]!)), index);
    assert.equal(output.includes(gif.toString('base64')), false);
    assert.equal(output.includes(index.toString('base64')), false);

    await assert.rejects(() => tool.execute({ pack_id: '-bad' }, context), /pack_id/);
    await assert.rejects(() => tool.execute({ pack_id: 'pack 1' }, context), /pack_id/);
    await assert.rejects(() => tool.execute({ pack_id: 'pack_1', limit: 5 }, context), /不支持的参数 limit/);
    await assert.rejects(() => tool.execute({ pack_id: 'pack_1', wait: 301 }, context), /0–300/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('wx_get_prepared_sticker_preview：调用适配器预览并安全落盘 PNG', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'wxbridge-prepared-preview-'));
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('preview')]);
    const calls: Array<{ stickerId: string; options: unknown }> = [];
    const adapter = {
      async previewSticker(_account: unknown, stickerId: string, options?: { preparedId?: string; contactSheet?: boolean }) {
        calls.push({ stickerId, options });
        return { bytes: png, contentType: 'image/png', size: png.length };
      },
    };
    const deps = {
      messages: {},
      users: {},
      outbox: {},
      social: {},
      adapters: { get: () => adapter },
      config: {
        agentWorkspace: workspace,
        mediaDir: path.join(workspace, 'media'),
        mediaMaxBytes: 4096,
      },
    } as unknown as WxToolDeps;
    const tools = new Map(createWxChatTools(deps).map((tool) => [tool.name, tool]));
    const tool = tools.get('wx_get_prepared_sticker_preview');
    assert.ok(tool);
    const context = {
      account: { id: 'acc-preview', adapter: 'native-api' } as Account,
      accountId: 'acc-preview',
      conversationId: 'room',
      conversationType: 'group',
      senderId: 'wxid_a',
      senderName: 'A',
      runId: 'run-preview',
      sessionId: 'session-preview',
    } as AgentToolContext;
    const output = await tool.execute({ prepared_id: 'prep_1', contact_sheet: true }, context);
    assert.deepEqual(calls, [{ stickerId: '', options: { preparedId: 'prep_1', contactSheet: true } }]);
    const parsed = JSON.parse(output) as Record<string, unknown>;
    assert.equal(parsed.prepared_id, 'prep_1');
    assert.equal(parsed.content_type, 'image/png');
    assert.equal(parsed.size, png.length);
    assert.match(String(parsed.saved_path), /^inbox\/prepared-sticker-prep_1-/);
    assert.deepEqual(readFileSync(path.join(workspace, String(parsed.saved_path))), png);
    assert.equal(output.includes(png.toString('base64')), false);
    await assert.rejects(() => tool.execute({ prepared_id: 'prep 1' }, context), /prepared_id/);
    await assert.rejects(() => tool.execute({ prepared_id: 'prep_1', limit: 1 }, context), /不支持的参数 limit/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
