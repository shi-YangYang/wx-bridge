import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildAgentTools } from '../src/agent/registry.js';
import type { AgentToolContext } from '../src/agent/types.js';
import type { WxToolDeps } from '../src/agent/wx-tools.js';
import type { Account } from '../src/domain/types.js';

test('wx_native_protocol：本地文件路径限制在 Agent 工作区/媒体目录并可安全解析', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wxbridge-native-paths-'));
  const workspace = path.join(root, 'workspace');
  const mediaDir = path.join(root, 'media');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(mediaDir, { recursive: true });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('path-test')]);
  writeFileSync(path.join(workspace, 'image.png'), png);
  writeFileSync(path.join(workspace, 'clip.mp4'), Buffer.from('fake-mp4'));
  writeFileSync(path.join(workspace, 'clip.mov'), Buffer.from('fake-mov'));
  writeFileSync(path.join(workspace, 'note.txt'), Buffer.from('note'));
  writeFileSync(path.join(root, 'outside.png'), png);
  const calls: Array<Record<string, unknown>> = [];
  const deps = {
    messages: {},
    users: {},
    outbox: {},
    adapters: {},
    social: {
      async perform(accountId: string, domain: string, action: string, payload: Record<string, unknown>) {
        calls.push({ accountId, domain, action, payload });
        return { ok: true };
      },
    },
    config: {
      agentWorkspace: workspace,
      mediaDir,
      mediaMaxBytes: 4096,
      timezone: 'Asia/Shanghai',
    },
  } as unknown as WxToolDeps;
  try {
    const tool = buildAgentTools(workspace, deps).find((item) => item.name === 'wx_native_protocol')!;
    const context = {
      account: { id: 'acc-paths' } as Account,
      accountId: 'acc-paths',
      conversationId: 'room',
      conversationType: 'group',
      senderId: 'wxid_a',
      senderName: 'A',
      runId: 'run-paths',
      sessionId: 'session-paths',
    } as AgentToolContext;

    await tool.execute({ domain: 'me', action: 'avatar-set', payload: { path: 'image.png' } }, context);
    assert.equal((calls.at(-1)?.payload as Record<string, unknown>).path, realpathSync(path.join(workspace, 'image.png')));
    await tool.execute({ domain: 'favorites', action: 'add-note', payload: { images: ['image.png'], files: ['note.txt'] } }, context);
    const favoritePayload = calls.at(-1)?.payload as Record<string, unknown>;
    assert.deepEqual(favoritePayload.images, [realpathSync(path.join(workspace, 'image.png'))]);
    assert.deepEqual(favoritePayload.files, [realpathSync(path.join(workspace, 'note.txt'))]);
    await tool.execute({ domain: 'stickers', action: 'prepare', payload: { file: 'clip.mov' } }, context);
    assert.equal((calls.at(-1)?.payload as Record<string, unknown>).file, realpathSync(path.join(workspace, 'clip.mov')));
    await tool.execute({ domain: 'stickers', action: 'add', payload: { path: 'clip.mp4' } }, context);
    assert.equal((calls.at(-1)?.payload as Record<string, unknown>).path, realpathSync(path.join(workspace, 'clip.mp4')));

    const before = calls.length;
    for (const args of [
      { domain: 'me', action: 'cover-set', payload: { path: path.join(root, 'outside.png') } },
      { domain: 'favorites', action: 'add-note', payload: { images: ['../outside.png'] } },
      { domain: 'favorites', action: 'edit-note', payload: { id: 'fav-1', files: [path.join(root, 'outside.png')] } },
      { domain: 'stickers', action: 'prepare', payload: { path: '/etc/hosts' } },
      { domain: 'stickers', action: 'add', payload: { file: '../outside.png' } },
    ]) {
      await assert.rejects(() => tool.execute(args, context), /不在允许的目录内|媒体文件不存在/);
    }
    assert.equal(calls.length, before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
