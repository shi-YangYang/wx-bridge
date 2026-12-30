import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SocialDomain } from '../src/services/social.js';
import { createTestApp, tick, waitFor } from './helpers.js';

test('真实 Native Worker 端到端：高级发送、转发、native/chats 与准备表情预览', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wxbridge-worker-e2e-'));
  const logPath = path.join(dir, 'wx.log');
  const tokenFile = path.join(dir, 'agent.token');
  writeFileSync(tokenFile, 'fake-agent-token\n');
  const fakeWx = path.join(dir, 'fake-wx');
  const script = [
    '#!/usr/bin/env python3',
    'import json, os, sys, time',
    'args = sys.argv[1:]',
    `LOG = ${JSON.stringify(logPath)}`,
    'with open(LOG, "a", encoding="utf-8") as fh:',
    '    fh.write(json.dumps(args, ensure_ascii=False) + "\\n")',
    'if "auth" in args and "status" in args:',
    '    print(json.dumps({"authenticated": True, "connection": "online", "ownUsername": "wxid_e2e", "alias": "wxbridge"}))',
    'elif "messages" in args and "watch" in args:',
    '    time.sleep(30)',
    'elif "events" in args and "list" in args:',
    '    print(json.dumps({"items": [], "nextCursor": None}))',
    'elif "me" in args and "get" in args:',
    '    print(json.dumps({"username": "wxid_e2e", "nickname": "E2E"}))',
    'elif "messages" in args and "send" in args:',
    '    print(json.dumps({"id": "send-e2e", "state": "accepted", "serverId": "srv-e2e"}))',
    'elif "messages" in args and "forward" in args:',
    '    print(json.dumps({"id": "fwd-e2e", "state": "accepted"}))',
    'elif "chats" in args and "list" in args:',
    '    print(json.dumps({"items": [{"id": "filehelper", "displayName": "文件传输助手"}]}))',
    'elif "stickers" in args and "preview" in args:',
    '    out = args[args.index("--output") + 1]',
    '    data = b"\\x89PNG\\r\\n\\x1a\\nworker-e2e-preview"',
    '    with open(out, "wb") as fh:',
    '        fh.write(data)',
    '    print(json.dumps({"state": "completed", "output": out, "byteLength": len(data)}))',
    'else:',
    '    print(json.dumps({"ok": True, "argv": args}))',
  ].join('\n');
  writeFileSync(fakeWx, script);
  chmodSync(fakeWx, 0o755);

  const ctx = await createTestApp({
    overrides: {
      localNativeWorkerScript: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../native-worker/worker.py'),
      localNativeAccount: 'wxbridge',
      localNativeCursorFile: path.join(dir, 'primary.cursor'),
      localWxBin: fakeWx,
      localAgentUrl: 'http://127.0.0.1:19990',
      localAgentTokenFile: tokenFile,
      localPython: 'python3',
    },
  });
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: 'E2E Worker',
      adapter: 'native-api',
      adapterConfig: {
        alias: 'wxbridge',
        cursorFile: path.join(dir, 'e2e.cursor'),
        autoStart: true,
      },
      profile: 'balanced',
      warmupStartedAt: null,
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => {
      const response = await ctx.api('GET', `/api/accounts/${accountId}`);
      const account = response.json().account;
      return account.status === 'online'
        && account.adapterOnline === true
        && ctx.bridge.adapters.isConnected(accountId);
    }, 10_000, 50);
    const account = ctx.bridge.accounts.get(accountId);

    const link = ctx.bridge.outbox.enqueue({
      accountId,
      conversationId: 'filehelper',
      kind: 'text',
      content: '[链接] 标题 https://example.com',
      source: 'api',
      meta: { nativeSend: { action: 'link', url: 'https://example.com', title: '标题' } },
    });
    await tick(ctx);
    try {
      await waitFor(async () => {
        const response = await ctx.api('GET', `/api/outbox/${link.id}`);
        return response.json().outbox.status === 'sent';
      }, 6000, 30);
    } catch (error) {
      const response = await ctx.api('GET', `/api/outbox/${link.id}`);
      throw new Error(`link outbox timeout: ${JSON.stringify(response.json())}`, { cause: error });
    }

    const forward = ctx.bridge.outbox.enqueue({
      accountId,
      conversationId: 'filehelper',
      kind: 'text',
      content: '[转发] 2 条消息',
      source: 'api',
      meta: {
        nativeForward: {
          messageIds: ['m1', 'm2'],
          fromChat: 'source@chatroom',
          mode: 'combine',
          title: '记录',
          note: '附言',
        },
      },
    });
    await tick(ctx);
    await waitFor(async () => {
      const response = await ctx.api('GET', `/api/outbox/${forward.id}`);
      return response.json().outbox.status === 'sent';
    }, 6000, 30);

    const chats = await ctx.bridge.social.perform(accountId, 'native/chats' as SocialDomain, 'list', { limit: 5 });
    const chatItems = chats.items as Array<Record<string, unknown>>;
    assert.equal(chatItems[0]?.id, 'filehelper');

    const adapter = ctx.bridge.adapters.get(account.adapter);
    assert.equal(typeof adapter.previewSticker, 'function');
    const preview = await adapter.previewSticker!(account, '', { preparedId: 'prep-e2e', contactSheet: true });
    assert.equal(preview.bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(preview.contentType, 'image/png');

    const logged = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
    const has = (...needles: string[]): boolean => logged.some((args) => needles.every((needle) => args.includes(needle)));
    assert.ok(has('messages', 'send', '--share', 'https://example.com', '--title', '标题', '--idempotency-key', link.id));
    assert.ok(has('messages', 'forward', 'filehelper', 'm1', 'm2', '--from', 'source@chatroom', '--mode', 'combine', '--idempotency-key', forward.id));
    assert.ok(has('chats', 'list', '--limit', '5'));
    assert.ok(has('stickers', 'preview', '--prepared', 'prep-e2e', '--contact-sheet'));
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
