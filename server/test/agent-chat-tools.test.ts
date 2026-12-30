import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentToolContext, AgentToolDefinition, JsonObject } from '../src/agent/types.js';
import { createWxChatTools } from '../src/agent/wx-chat-tools.js';
import type { WxToolDeps } from '../src/agent/wx-tools.js';
import { loadConfig } from '../src/config.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('chat-tool-png'),
]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from('chat-tool-gif')]);

interface SocialCall {
  accountId: string;
  domain: string;
  action: string;
  payload: Record<string, unknown>;
}

type SocialResult =
  | Record<string, unknown>
  | ((call: Omit<SocialCall, 'accountId'>) => Record<string, unknown> | Promise<Record<string, unknown>>);

function createFixture(options: { mediaMaxBytes?: number; result?: SocialResult } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'wxbridge-chat-tools-'));
  const config = loadConfig(
    { WX_BRIDGE_DATA_DIR: root, WX_BRIDGE_LOG_LEVEL: 'silent' },
    { mediaMaxBytes: options.mediaMaxBytes ?? 1024 * 1024 },
  );
  mkdirSync(config.agentWorkspace, { recursive: true });
  const calls: SocialCall[] = [];
  const result = options.result ?? {};
  const social = {
    async perform(accountId: string, domain: string, action: string, payload: Record<string, unknown> = {}) {
      const call = { accountId, domain, action, payload: { ...payload } };
      calls.push(call);
      return typeof result === 'function'
        ? await result({ domain, action, payload: { ...payload } })
        : result;
    },
  };
  const deps = { social, config } as unknown as WxToolDeps;
  const tools = new Map(createWxChatTools(deps).map((tool) => [tool.name, tool]));
  const context = {
    account: { id: 'acc_chat_tools' },
    accountId: 'acc_chat_tools',
    conversationId: 'wxid_chat_tools',
    conversationType: 'private',
    senderId: 'wxid_chat_tools',
    senderName: '会话工具测试',
    runId: 'run_chat_tools',
    sessionId: 'session_chat_tools',
  } as unknown as AgentToolContext;
  const tool = (name: string): AgentToolDefinition => {
    const found = tools.get(name);
    assert.ok(found, `missing tool ${name}`);
    return found;
  };
  return {
    root,
    config,
    calls,
    tools,
    context,
    tool,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function parseOutput(output: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(output);
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  return parsed as Record<string, unknown>;
}

test('Agent 会话工具：注册六个工具并声明严格 schema', () => {
  const fixture = createFixture();
  try {
    assert.deepEqual(
      [...fixture.tools.keys()],
      [
        'wx_manage_chats', 'wx_manage_stickers', 'wx_download_sticker',
        'wx_download_sticker_pack', 'wx_get_prepared_sticker_preview', 'wx_manage_calls',
      ],
    );
    for (const tool of fixture.tools.values()) {
      assert.equal(tool.source, 'wx-bridge');
      assert.equal(tool.parameters.type, 'object');
      assert.equal(tool.parameters.additionalProperties, false);
      assert.ok(tool.description.length > 20);
    }

    const chats = fixture.tool('wx_manage_chats');
    const chatProps = chats.parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(chats.parameters.required, ['action']);
    assert.deepEqual(chatProps.action.enum, ['list', 'find', 'typing', 'fold', 'unfold']);
    assert.equal(chatProps.limit.type, 'integer');
    assert.equal(chatProps.limit.minimum, 1);
    assert.equal(chatProps.limit.maximum, 200);
    assert.deepEqual(chatProps.kind.enum, ['direct', 'group', 'system']);
    assert.equal(chatProps.folded.type, 'boolean');
    assert.deepEqual(chatProps.mode.enum, ['typing', 'recording']);
    assert.match(chats.description, /real WeChat conversation directory/i);
    assert.match(chats.description, /input status/i);
    assert.match(chats.description, /fold/i);

    const stickers = fixture.tool('wx_manage_stickers');
    const stickerProps = stickers.parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(stickers.parameters.required, ['action']);
    assert.deepEqual(stickerProps.action.enum, [
      'list', 'show', 'prepare', 'add', 'remove', 'move', 'sync',
      'packs-list', 'packs-browse', 'packs-show', 'packs-items', 'packs-add', 'packs-remove',
    ]);
    assert.equal(stickerProps.max_edge.minimum, 16);
    assert.equal(stickerProps.max_edge.maximum, 1024);
    assert.equal(stickerProps.fps.minimum, 1);
    assert.equal(stickerProps.fps.maximum, 30);
    assert.equal(stickerProps.wait.minimum, 0);
    assert.equal(stickerProps.wait.maximum, 300);
    assert.deepEqual(stickerProps.scope.enum, ['saved', 'added', 'all']);
    assert.match(stickers.description, /preview/i);
    assert.match(stickers.description, /add/i);
    assert.match(stickers.description, /do not retry blindly/i);

    const download = fixture.tool('wx_download_sticker');
    const downloadProps = download.parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(download.parameters.required, ['sticker_id']);
    assert.equal(downloadProps.resume.type, 'boolean');
    assert.match(download.description, /saved_path/i);
    assert.match(download.description, /never returned inline/i);

    const packDownload = fixture.tool('wx_download_sticker_pack');
    const packProps = packDownload.parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(packDownload.parameters.required, ['pack_id']);
    assert.equal(packProps.wait.minimum, 0);
    assert.equal(packProps.wait.maximum, 300);
    assert.match(packDownload.description, /numbered GIF/i);
    assert.match(packDownload.description, /never returns base64 bytes/i);

    const preparedPreview = fixture.tool('wx_get_prepared_sticker_preview');
    const preparedProps = preparedPreview.parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(preparedPreview.parameters.required, ['prepared_id']);
    assert.equal(preparedProps.contact_sheet.type, 'boolean');
    assert.match(preparedPreview.description, /prepared sticker ID/i);
    assert.match(preparedPreview.description, /never returns inline bytes/i);

    const calls = fixture.tool('wx_manage_calls');
    const callProps = calls.parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(calls.parameters.required, ['action']);
    assert.deepEqual(callProps.action.enum, ['status', 'devices']);
    assert.match(calls.description, /read-only/i);
    assert.match(calls.description, /microphone/i);
    assert.match(calls.description, /persistent audio\/video session/i);
  } finally {
    fixture.cleanup();
  }
});

test('Agent 会话工具：wx_manage_chats 动作载荷映射与严格校验', async () => {
  const fixture = createFixture({
    result: (call) => ({ domain: call.domain, action: call.action, echoed: call.payload }),
  });
  try {
    const chats = fixture.tool('wx_manage_chats');
    const run = async (args: JsonObject) => parseOutput(await chats.execute(args, fixture.context));

    assert.deepEqual(await run({ action: 'list' }), { domain: 'native/chats', action: 'list', echoed: {} });
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc_chat_tools',
      domain: 'native/chats',
      action: 'list',
      payload: {},
    });

    await run({ action: 'list', limit: 50, cursor: ' c1 ', kind: 'group', folded: false });
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc_chat_tools',
      domain: 'native/chats',
      action: 'list',
      payload: { limit: 50, cursor: 'c1', kind: 'group', folded: false },
    });

    await run({ action: 'find', query: ' 项目群 ', kind: 'system' });
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc_chat_tools',
      domain: 'native/chats',
      action: 'find',
      payload: { query: '项目群', kind: 'system' },
    });

    await run({ action: 'typing', conversation_id: 'wxid_friend' });
    assert.deepEqual(fixture.calls.at(-1)?.payload, { id: 'wxid_friend' });
    await run({ action: 'typing', conversation_id: 'wxid_friend', mode: 'recording' });
    assert.deepEqual(fixture.calls.at(-1)?.payload, { id: 'wxid_friend', mode: 'recording' });
    await run({ action: 'typing', conversation_id: 'wxid_friend', stop: true });
    assert.deepEqual(fixture.calls.at(-1)?.payload, { id: 'wxid_friend', stop: true });

    await run({ action: 'fold', conversation_id: 'room_a@chatroom' });
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc_chat_tools',
      domain: 'native/chats',
      action: 'fold',
      payload: { id: 'room_a@chatroom' },
    });
    await run({ action: 'unfold', conversation_id: 'room_a@chatroom' });
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc_chat_tools',
      domain: 'native/chats',
      action: 'unfold',
      payload: { id: 'room_a@chatroom' },
    });

    const beforeInvalid = fixture.calls.length;
    await assert.rejects(() => chats.execute({}, fixture.context), /缺少参数 action/);
    await assert.rejects(() => chats.execute({ action: 'delete' }, fixture.context), /action 必须是/);
    await assert.rejects(() => chats.execute({ action: 'list', unsupported: true }, fixture.context), /不支持的参数 unsupported/);
    await assert.rejects(() => chats.execute({ action: 'list', limit: 0 }, fixture.context), /1–200/);
    await assert.rejects(() => chats.execute({ action: 'list', limit: 201 }, fixture.context), /1–200/);
    await assert.rejects(() => chats.execute({ action: 'list', limit: 1.5 }, fixture.context), /必须是整数/);
    await assert.rejects(() => chats.execute({ action: 'list', limit: '20' }, fixture.context), /必须是整数/);
    await assert.rejects(() => chats.execute({ action: 'list', folded: 'true' }, fixture.context), /布尔值/);
    await assert.rejects(() => chats.execute({ action: 'list', kind: 'private' }, fixture.context), /kind 必须是/);
    await assert.rejects(() => chats.execute({ action: 'list', cursor: '   ' }, fixture.context), /cursor 不能为空/);
    await assert.rejects(() => chats.execute({ action: 'list', query: 'x' }, fixture.context), /不支持的参数 query/);
    await assert.rejects(() => chats.execute({ action: 'find' }, fixture.context), /缺少参数 query/);
    await assert.rejects(() => chats.execute({ action: 'find', query: '   ' }, fixture.context), /query 不能为空/);
    await assert.rejects(() => chats.execute({ action: 'find', query: 'x', kind: 'room' }, fixture.context), /kind 必须是/);
    await assert.rejects(() => chats.execute({ action: 'find', query: 'x', limit: 10 }, fixture.context), /不支持的参数 limit/);
    await assert.rejects(() => chats.execute({ action: 'typing' }, fixture.context), /缺少参数 conversation_id/);
    await assert.rejects(
      () => chats.execute({ action: 'typing', conversation_id: 'wxid_1', stop: true, mode: 'typing' }, fixture.context),
      /stop 与 mode 不能同时提供/,
    );
    await assert.rejects(
      () => chats.execute({ action: 'typing', conversation_id: 'wxid_1', stop: 'yes' }, fixture.context),
      /布尔值/,
    );
    await assert.rejects(
      () => chats.execute({ action: 'typing', conversation_id: 'wxid_1', mode: 'voice' }, fixture.context),
      /mode 必须是/,
    );
    await assert.rejects(
      () => chats.execute({ action: 'typing', conversation_id: 'wxid bad' }, fixture.context),
      /conversation_id 格式不合法/,
    );
    await assert.rejects(() => chats.execute({ action: 'fold' }, fixture.context), /缺少参数 conversation_id/);
    await assert.rejects(() => chats.execute({ action: 'unfold', conversation_id: '' }, fixture.context), /conversation_id 不能为空/);
    await assert.rejects(
      () => chats.execute({ action: 'fold', conversation_id: 'wxid_1', query: 'x' }, fixture.context),
      /不支持的参数 query/,
    );
    assert.equal(fixture.calls.length, beforeInvalid);
  } finally {
    fixture.cleanup();
  }
});

test('Agent 会话工具：wx_manage_stickers 全部动作载荷、文件校验与 move 互斥', async () => {
  const fixture = createFixture({
    result: (call) => ({ action: call.action, payload: call.payload }),
  });
  try {
    const workspace = fixture.config.agentWorkspace;
    const pngPath = path.join(workspace, 'emoji.png');
    writeFileSync(pngPath, PNG);
    const mp4Path = path.join(workspace, 'clip.mp4');
    writeFileSync(mp4Path, Buffer.from('mp4-bytes'));
    const movPath = path.join(workspace, 'clip.mov');
    writeFileSync(movPath, Buffer.from('mov-bytes'));
    writeFileSync(path.join(workspace, 'fake.png'), Buffer.from('not-an-image'));
    const outsidePath = path.join(fixture.root, 'outside.png');
    writeFileSync(outsidePath, PNG);
    const realPng = realpathSync(pngPath);
    const realMp4 = realpathSync(mp4Path);

    const stickers = fixture.tool('wx_manage_stickers');
    const run = async (args: JsonObject) => parseOutput(await stickers.execute(args, fixture.context));
    const payload = () => {
      const last = fixture.calls.at(-1);
      assert.ok(last);
      assert.equal(last.accountId, 'acc_chat_tools');
      assert.equal(last.domain, 'native/stickers');
      return last.payload;
    };

    await run({ action: 'list' });
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc_chat_tools',
      domain: 'native/stickers',
      action: 'list',
      payload: {},
    });

    await run({ action: 'show', id: 'stk_show' });
    assert.deepEqual(payload(), { id: 'stk_show' });
    assert.equal(fixture.calls.at(-1)?.action, 'show');

    await run({ action: 'prepare', file: 'emoji.png', fit: true, max_edge: 512, fps: 12, wait: 30, idempotency_key: 'prep-1' });
    assert.deepEqual(payload(), {
      path: realPng,
      fit: true,
      maxEdge: 512,
      fps: 12,
      wait: 30,
      idempotencyKey: 'prep-1',
    });
    assert.equal(fixture.calls.at(-1)?.action, 'prepare');

    await run({ action: 'prepare', file: 'clip.mp4', fit: false, max_edge: 16, fps: 1, wait: 0 });
    assert.deepEqual(payload(), { path: realMp4, fit: false, maxEdge: 16, fps: 1, wait: 0 });

    await run({ action: 'prepare', file: 'clip.mov' });
    assert.deepEqual(payload(), { path: realpathSync(movPath) });

    await run({ action: 'prepare' });
    assert.deepEqual(payload(), {});

    await run({ action: 'add', file: 'emoji.png' });
    assert.deepEqual(payload(), { path: realPng });
    assert.equal(fixture.calls.at(-1)?.action, 'add');

    await run({
      action: 'add',
      prepared: 'prep_1',
      message_id: 'm_1',
      asset_id: 'a_1',
      fit: true,
      max_edge: 256,
      fps: 20,
      wait: 45,
      idempotency_key: 'add-1',
    });
    assert.deepEqual(payload(), {
      prepared: 'prep_1',
      messageId: 'm_1',
      assetId: 'a_1',
      fit: true,
      maxEdge: 256,
      fps: 20,
      wait: 45,
      idempotencyKey: 'add-1',
    });

    await run({ action: 'add', message_id: 'm_2' });
    assert.deepEqual(payload(), { messageId: 'm_2' });

    await run({ action: 'remove', id: 'stk_rm', wait: 60, idempotency_key: 'rm-1' });
    assert.deepEqual(payload(), { id: 'stk_rm', wait: 60, idempotencyKey: 'rm-1' });
    assert.equal(fixture.calls.at(-1)?.action, 'remove');

    await run({ action: 'move', id: 'stk_move', after: 'stk_anchor', wait: 10, idempotency_key: 'mv-1' });
    assert.deepEqual(payload(), {
      id: 'stk_move',
      after: 'stk_anchor',
      wait: 10,
      idempotencyKey: 'mv-1',
    });
    await run({ action: 'move', id: 'stk_move', first: true });
    assert.deepEqual(payload(), { id: 'stk_move', first: true });
    await run({ action: 'move', id: 'stk_move', last: true });
    assert.deepEqual(payload(), { id: 'stk_move', last: true });
    await run({ action: 'move', id: 'stk_move', first: false, last: true });
    assert.deepEqual(payload(), { id: 'stk_move', last: true });

    await run({ action: 'sync', scope: 'saved', wait: 120, idempotency_key: 'sync-1' });
    assert.deepEqual(payload(), { scope: 'saved', wait: 120, idempotencyKey: 'sync-1' });
    await run({ action: 'sync' });
    assert.deepEqual(payload(), {});

    await run({ action: 'packs-list' });
    assert.deepEqual(payload(), {});
    assert.equal(fixture.calls.at(-1)?.action, 'packs-list');

    await run({ action: 'packs-browse', cursor: ' cursor-1 ' });
    assert.deepEqual(payload(), { cursor: 'cursor-1' });
    await run({ action: 'packs-browse' });
    assert.deepEqual(payload(), {});

    await run({ action: 'packs-show', pack_id: 'pack_1' });
    assert.deepEqual(payload(), { id: 'pack_1' });
    await run({ action: 'packs-show', id: 'pack_2' });
    assert.deepEqual(payload(), { id: 'pack_2' });

    await run({ action: 'packs-items', id: 'pack_1', language: 'zh' });
    assert.deepEqual(payload(), { id: 'pack_1', language: 'zh' });
    await run({ action: 'packs-items', pack_id: 'pack_2' });
    assert.deepEqual(payload(), { id: 'pack_2' });

    await run({ action: 'packs-add', pack_id: 'pack_1', wait: 15, idempotency_key: 'pa-1' });
    assert.deepEqual(payload(), { id: 'pack_1', wait: 15, idempotencyKey: 'pa-1' });
    assert.equal(fixture.calls.at(-1)?.action, 'packs-add');

    await run({ action: 'packs-remove', id: 'pack_1', wait: 0 });
    assert.deepEqual(payload(), { id: 'pack_1', wait: 0 });
    assert.equal(fixture.calls.at(-1)?.action, 'packs-remove');

    const beforeInvalid = fixture.calls.length;
    await assert.rejects(() => stickers.execute({}, fixture.context), /缺少参数 action/);
    await assert.rejects(() => stickers.execute({ action: 'download' }, fixture.context), /action 必须是/);
    await assert.rejects(() => stickers.execute({ action: 'list', wait: 10 }, fixture.context), /不支持的参数 wait/);
    await assert.rejects(() => stickers.execute({ action: 'list', idempotency_key: 'x' }, fixture.context), /不支持的参数 idempotency_key/);
    await assert.rejects(() => stickers.execute({ action: 'show' }, fixture.context), /缺少参数 id/);
    await assert.rejects(() => stickers.execute({ action: 'show', pack_id: 'pack_1' }, fixture.context), /不支持的参数 pack_id/);
    await assert.rejects(() => stickers.execute({ action: 'remove', id: '   ' }, fixture.context), /id 不能为空/);
    await assert.rejects(() => stickers.execute({ action: 'show', id: 'stk bad' }, fixture.context), /id 格式不合法/);
    await assert.rejects(() => stickers.execute({ action: 'show', id: '-stk' }, fixture.context), /id 格式不合法/);

    await assert.rejects(
      () => stickers.execute({ action: 'prepare', file: '../outside.png' }, fixture.context),
      /媒体路径不在允许的目录内/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', file: outsidePath }, fixture.context),
      /媒体路径不在允许的目录内/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', file: 'missing.png' }, fixture.context),
      /媒体文件不存在/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', file: 'fake.png' }, fixture.context),
      /图片内容不是有效的 \.png/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', file: 'missing.mov' }, fixture.context),
      /媒体文件不存在/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', file: '   ' }, fixture.context),
      /file 必须是非空字符串/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', file: 3 }, fixture.context),
      /file 必须是非空字符串/,
    );

    await assert.rejects(
      () => stickers.execute({ action: 'prepare', max_edge: 15 }, fixture.context),
      /16–1024/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', max_edge: 1025 }, fixture.context),
      /16–1024/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', max_edge: 32.5 }, fixture.context),
      /必须是整数/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', fps: 0 }, fixture.context),
      /1–30/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', fps: 31 }, fixture.context),
      /1–30/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', fps: 2.5 }, fixture.context),
      /必须是整数/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', fit: 'yes' }, fixture.context),
      /布尔值/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', wait: -1 }, fixture.context),
      /0–300/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', wait: 301 }, fixture.context),
      /0–300/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', wait: 1.5 }, fixture.context),
      /必须是整数/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', idempotency_key: '   ' }, fixture.context),
      /idempotency_key 不能为空/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'prepare', idempotency_key: 'k'.repeat(201) }, fixture.context),
      /不能超过 200 个字符/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'add', file: 'fake.png' }, fixture.context),
      /图片内容不是有效的 \.png/,
    );

    await assert.rejects(() => stickers.execute({ action: 'move', id: 'stk_1' }, fixture.context), /after、first、last 必须且只能提供一个/);
    await assert.rejects(
      () => stickers.execute({ action: 'move', id: 'stk_1', after: 'stk_2', first: true }, fixture.context),
      /after、first、last 必须且只能提供一个/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'move', id: 'stk_1', after: 'stk_2', last: true }, fixture.context),
      /after、first、last 必须且只能提供一个/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'move', id: 'stk_1', first: true, last: true }, fixture.context),
      /after、first、last 必须且只能提供一个/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'move', id: 'stk_1', first: false, last: false }, fixture.context),
      /after、first、last 必须且只能提供一个/,
    );
    await assert.rejects(() => stickers.execute({ action: 'move', after: 'stk_2' }, fixture.context), /缺少参数 id/);

    await assert.rejects(() => stickers.execute({ action: 'packs-show' }, fixture.context), /缺少参数 id 或 pack_id/);
    await assert.rejects(
      () => stickers.execute({ action: 'packs-show', id: 'pack_1', pack_id: 'pack_2' }, fixture.context),
      /id 与 pack_id 不能同时提供/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'packs-items', pack_id: 'pack_1', language: 'x'.repeat(17) }, fixture.context),
      /不能超过 16 个字符/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'packs-browse', cursor: 'c'.repeat(513) }, fixture.context),
      /不能超过 512 个字符/,
    );
    await assert.rejects(() => stickers.execute({ action: 'packs-browse', wait: 1 }, fixture.context), /不支持的参数 wait/);
    await assert.rejects(() => stickers.execute({ action: 'packs-add' }, fixture.context), /缺少参数 id 或 pack_id/);
    await assert.rejects(
      () => stickers.execute({ action: 'sync', scope: 'remote' }, fixture.context),
      /scope 必须是/,
    );
    await assert.rejects(
      () => stickers.execute({ action: 'packs-list', extra: true }, fixture.context),
      /不支持的参数 extra/,
    );
    assert.equal(fixture.calls.length, beforeInvalid);
  } finally {
    fixture.cleanup();
  }
});

test('Agent 会话工具：wx_download_sticker 二进制落盘、唯一命名与大小拒绝', async () => {
  const stickerBytes = Buffer.concat([Buffer.from('GIF89a'), Buffer.from('sticker-download')]);
  let response: Record<string, unknown> = {
    media: {
      contentBase64: stickerBytes.toString('base64'),
      contentType: 'image/gif; charset=binary',
      filename: 'orig.gif',
      size: stickerBytes.length,
    },
  };
  const fixture = createFixture({ result: () => response, mediaMaxBytes: 64 });
  try {
    const download = fixture.tool('wx_download_sticker');

    const first = parseOutput(await download.execute({ sticker_id: 'stk_42' }, fixture.context));
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc_chat_tools',
      domain: 'native/stickers',
      action: 'download',
      payload: { id: 'stk_42' },
    });
    assert.match(String(first.saved_path), /^inbox\/sticker-file-stk_42-\d+-[0-9a-f]{6}\.gif$/);
    assert.equal(first.content_type, 'image/gif');
    assert.equal(first.size, stickerBytes.length);
    assert.equal(first.sticker_id, 'stk_42');
    const firstText = JSON.stringify(first);
    assert.equal(firstText.includes(stickerBytes.toString('base64')), false);
    assert.equal(firstText.includes('contentBase64'), false);
    assert.deepEqual(
      readFileSync(path.join(fixture.config.agentWorkspace, String(first.saved_path))),
      stickerBytes,
    );
    assert.equal(existsSync(path.join(fixture.config.agentWorkspace, 'inbox', 'orig.gif')), false);

    const second = parseOutput(await download.execute({ sticker_id: 'stk_42', resume: true }, fixture.context));
    assert.deepEqual(fixture.calls.at(-1)?.payload, { id: 'stk_42', resume: true });
    assert.notEqual(second.saved_path, first.saved_path);
    assert.match(String(second.saved_path), /^inbox\/sticker-file-stk_42-\d+-[0-9a-f]{6}\.gif$/);
    assert.deepEqual(
      readFileSync(path.join(fixture.config.agentWorkspace, String(second.saved_path))),
      stickerBytes,
    );

    const sanitized = parseOutput(await download.execute({ sticker_id: 'stk@42' }, fixture.context));
    assert.match(String(sanitized.saved_path), /^inbox\/sticker-file-stk_42-\d+-[0-9a-f]{6}\.gif$/);
    assert.equal(sanitized.sticker_id, 'stk@42');

    response = {
      media: { contentBase64: stickerBytes.toString('base64'), contentType: 'application/octet-stream' },
    };
    const fallback = parseOutput(await download.execute({ sticker_id: 'stk_bin' }, fixture.context));
    assert.match(String(fallback.saved_path), /^inbox\/sticker-file-stk_bin-\d+-[0-9a-f]{6}\.bin$/);

    response = {
      media: {
        contentBase64: stickerBytes.toString('base64'),
        contentType: 'application/octet-stream',
        filename: 'nested/original.PNG',
      },
    };
    const byFilename = parseOutput(await download.execute({ sticker_id: 'stk_name' }, fixture.context));
    assert.match(String(byFilename.saved_path), /^inbox\/sticker-file-stk_name-\d+-[0-9a-f]{6}\.png$/);

    const beforeInvalid = fixture.calls.length;
    await assert.rejects(() => download.execute({}, fixture.context), /缺少参数 sticker_id/);
    await assert.rejects(() => download.execute({ sticker_id: 42 }, fixture.context), /必须是字符串/);
    await assert.rejects(() => download.execute({ sticker_id: '   ' }, fixture.context), /sticker_id 不能为空/);
    await assert.rejects(
      () => download.execute({ sticker_id: 'stk_42', resume: 'yes' }, fixture.context),
      /布尔值/,
    );
    await assert.rejects(
      () => download.execute({ sticker_id: 'stk_42', extra: true }, fixture.context),
      /不支持的参数 extra/,
    );
    for (const badId of ['../escape', '..', '.', 'dir/sticker', 'dir\\sticker', 'stk\0x', 'stk\nx', '-stk', 'stk 1']) {
      await assert.rejects(
        () => download.execute({ sticker_id: badId }, fixture.context),
        /非法|格式不合法/,
      );
    }
    assert.equal(fixture.calls.length, beforeInvalid);
    assert.equal(existsSync(path.join(fixture.config.agentWorkspace, 'escape')), false);
    assert.equal(existsSync(path.join(fixture.root, 'escape')), false);

    response = {};
    await assert.rejects(
      () => download.execute({ sticker_id: 'stk_missing' }, fixture.context),
      /缺少 media/,
    );
    response = { media: { contentType: 'image/gif' } };
    await assert.rejects(
      () => download.execute({ sticker_id: 'stk_missing' }, fixture.context),
      /缺少 media\.contentBase64/,
    );
    response = { media: { contentBase64: 'not_base64!!', contentType: 'image/gif' } };
    await assert.rejects(
      () => download.execute({ sticker_id: 'stk_bad_b64' }, fixture.context),
      /不是有效的 Base64/,
    );

    const inboxDir = path.join(fixture.config.agentWorkspace, 'inbox');
    const inboxBefore = readdirSync(inboxDir).sort();
    const tooLarge = Buffer.alloc(65, 0x47);
    response = {
      media: {
        contentBase64: tooLarge.toString('base64'),
        contentType: 'image/gif',
        filename: 'big.gif',
      },
    };
    await assert.rejects(
      () => download.execute({ sticker_id: 'stk_big' }, fixture.context),
      /超过上限 64 字节/,
    );
    assert.deepEqual(readdirSync(inboxDir).sort(), inboxBefore);
  } finally {
    fixture.cleanup();
  }
});

test('Agent 会话工具：wx_download_sticker 在首次写盘前拒绝超限媒体', async () => {
  const oversized = Buffer.alloc(5, 0x61);
  const fixture = createFixture({
    mediaMaxBytes: 4,
    result: {
      media: {
        contentBase64: oversized.toString('base64'),
        contentType: 'image/png',
        filename: 'too-big.png',
      },
    },
  });
  try {
    const download = fixture.tool('wx_download_sticker');
    await assert.rejects(
      () => download.execute({ sticker_id: 'stk_big_first' }, fixture.context),
      /表情文件大小 5 字节，超过上限 4 字节/,
    );
    assert.equal(existsSync(path.join(fixture.config.agentWorkspace, 'inbox')), false);
    assert.equal(fixture.calls.length, 1);
  } finally {
    fixture.cleanup();
  }
});

test('Agent 会话工具：wx_manage_calls 只读动作映射、校验与输出截断', async () => {
  let response: Record<string, unknown> = { state: 'idle', active: false };
  const fixture = createFixture({ result: () => response });
  try {
    const calls = fixture.tool('wx_manage_calls');

    assert.deepEqual(
      parseOutput(await calls.execute({ action: 'status' }, fixture.context)),
      { state: 'idle', active: false },
    );
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc_chat_tools',
      domain: 'native/calls',
      action: 'status',
      payload: {},
    });

    response = { microphones: [{ id: 'mic-1' }], speakers: [{ id: 'spk-1' }], cameras: [] };
    assert.deepEqual(
      parseOutput(await calls.execute({ action: 'devices' }, fixture.context)),
      response,
    );
    assert.deepEqual(fixture.calls.at(-1), {
      accountId: 'acc_chat_tools',
      domain: 'native/calls',
      action: 'devices',
      payload: {},
    });

    const beforeInvalid = fixture.calls.length;
    await assert.rejects(() => calls.execute({}, fixture.context), /缺少参数 action/);
    await assert.rejects(() => calls.execute({ action: 'dial' }, fixture.context), /action 必须是/);
    await assert.rejects(() => calls.execute({ action: 'answer' }, fixture.context), /action 必须是/);
    await assert.rejects(() => calls.execute({ action: 'status', extra: true }, fixture.context), /不支持的参数 extra/);
    assert.equal(fixture.calls.length, beforeInvalid);

    response = {
      state: 'idle',
      items: Array.from({ length: 300 }, (_, index) => ({ index, text: 'x'.repeat(50) })),
    };
    const output = await calls.execute({ action: 'status' }, fixture.context);
    assert.match(output, /已截断/);
    assert.ok(output.length < 13_000);
  } finally {
    fixture.cleanup();
  }
});
