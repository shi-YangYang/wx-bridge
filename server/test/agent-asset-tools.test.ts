import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentToolContext, AgentToolDefinition } from '../src/agent/types.js';
import { createWxAssetTools } from '../src/agent/wx-asset-tools.js';
import type { WxToolDeps } from '../src/agent/wx-tools.js';
import type { Account } from '../src/domain/types.js';
import { FakeNativeApi, createMockAccount, createTestApp, waitFor, type TestApp } from './helpers.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('asset-png'),
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('asset-jpeg')]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from('asset-gif')]);

const TOOL_NAMES = [
  'wx_get_avatar',
  'wx_get_sticker_preview',
  'wx_get_moment_media',
  'wx_download_moments',
  'wx_get_group_qr',
  'wx_get_favorite_media',
];

function parseOutput(output: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(output);
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  return parsed as Record<string, unknown>;
}

function assetTools(ctx: TestApp): Map<string, AgentToolDefinition> {
  const deps: WxToolDeps = {
    messages: ctx.bridge.messages,
    users: ctx.bridge.users,
    social: ctx.bridge.social,
    outbox: ctx.bridge.outbox,
    config: ctx.config,
    adapters: ctx.bridge.adapters,
  };
  return new Map(createWxAssetTools(deps).map((tool) => [tool.name, tool]));
}

function contextFor(account: Account): AgentToolContext {
  return {
    account,
    accountId: account.id,
    conversationId: 'wxid_asset_chat',
    conversationType: 'private',
    senderId: 'wxid_asset_chat',
    senderName: '资产测试',
    runId: 'run_asset_test',
    sessionId: 'session_asset_test',
  };
}

async function setupNative(options: { mediaMaxBytes?: number } = {}) {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp({
    overrides: options.mediaMaxBytes === undefined ? {} : { mediaMaxBytes: options.mediaMaxBytes },
  });
  const created = await ctx.api('POST', '/api/accounts', {
    name: '资产 Native API',
    adapter: 'native-api',
    adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'asset-test-key' },
    profile: 'balanced',
    warmupStartedAt: null,
  });
  assert.equal(created.statusCode, 201, created.body);
  const accountId = created.json().account.id as string;
  await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
  const account = ctx.bridge.accounts.get(accountId);
  return {
    nativeApi,
    ctx,
    account,
    accountId,
    tools: assetTools(ctx),
    context: contextFor(account),
  };
}

test('Agent 资产工具：头像与表情预览写入工作区；非法参数与缺失适配器明确报错', async () => {
  const { nativeApi, ctx, tools, context } = await setupNative();
  try {
    assert.deepEqual([...tools.keys()], TOOL_NAMES);
    for (const tool of tools.values()) {
      assert.equal(tool.source, 'wx-bridge');
      assert.equal(tool.parameters.type, 'object');
      assert.ok(tool.description.length > 0);
    }

    const avatarRequests: Array<Record<string, unknown>> = [];
    nativeApi.avatarHandler = (body) => {
      avatarRequests.push(body as Record<string, unknown>);
      const bytes = body.kind === 'contact' ? JPEG : PNG;
      const contentType = body.kind === 'contact' ? 'image/jpeg' : 'image/png';
      return {
        status: 200,
        body: { ok: true, avatar: { contentBase64: bytes.toString('base64'), contentType, size: bytes.length } },
      };
    };

    const getAvatar = tools.get('wx_get_avatar')!;
    const selfAvatar = parseOutput(await getAvatar.execute({ kind: 'self' }, context));
    assert.equal(selfAvatar.saved_path, 'inbox/avatar-self-self.png');
    assert.equal(selfAvatar.content_type, 'image/png');
    assert.equal(selfAvatar.size, PNG.length);
    assert.deepEqual(readFileSync(path.join(ctx.config.agentWorkspace, String(selfAvatar.saved_path))), PNG);

    const contactAvatar = parseOutput(await getAvatar.execute({ target: 'wxid_avatar_1' }, context));
    assert.equal(contactAvatar.saved_path, 'inbox/avatar-contact-wxid_avatar_1.jpg');
    assert.equal(contactAvatar.content_type, 'image/jpeg');
    assert.equal(contactAvatar.size, JPEG.length);
    assert.deepEqual(readFileSync(path.join(ctx.config.agentWorkspace, String(contactAvatar.saved_path))), JPEG);

    const groupAvatar = parseOutput(await getAvatar.execute({ kind: 'group', target: 'room_avatar@chatroom' }, context));
    assert.equal(groupAvatar.saved_path, 'inbox/avatar-group-room_avatar_chatroom.png');
    assert.deepEqual(avatarRequests, [
      { kind: 'self' },
      { kind: 'contact', target: 'wxid_avatar_1' },
      { kind: 'group', target: 'room_avatar@chatroom' },
    ]);

    await assert.rejects(() => getAvatar.execute({ kind: 'contact' }, context), /缺少参数 target/);
    await assert.rejects(() => getAvatar.execute({ kind: 'contact', target: '   ' }, context), /target 不能为空/);
    await assert.rejects(() => getAvatar.execute({ kind: 'other', target: 'wxid_x' }, context), /kind 必须是/);
    await assert.rejects(() => getAvatar.execute({ kind: 'contact', target: '../escape' }, context), /非法路径字符/);
    assert.equal(existsSync(path.join(ctx.config.agentWorkspace, 'escape.png')), false);

    const previewRequests: Array<Record<string, unknown>> = [];
    nativeApi.protocolHandler = (method, pathName, body) => {
      if (method === 'POST' && pathName === '/stickers/preview') {
        previewRequests.push(body as Record<string, unknown>);
        return {
          status: 200,
          body: {
            ok: true,
            preview: {
              contentBase64: GIF.toString('base64'),
              contentType: 'image/gif',
              size: GIF.length,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    const getSticker = tools.get('wx_get_sticker_preview')!;
    const preview = parseOutput(await getSticker.execute({ sticker_id: 'stk_asset' }, context));
    assert.equal(preview.saved_path, 'inbox/sticker-stk_asset.gif');
    assert.equal(preview.content_type, 'image/gif');
    assert.equal(preview.size, GIF.length);
    assert.deepEqual(readFileSync(path.join(ctx.config.agentWorkspace, String(preview.saved_path))), GIF);
    assert.deepEqual(previewRequests, [{ id: 'stk_asset' }]);
    await assert.rejects(() => getSticker.execute({}, context), /缺少参数 sticker_id/);
    await assert.rejects(() => getSticker.execute({ sticker_id: '../escape' }, context), /非法路径字符/);

    const mock = await createMockAccount(ctx, { name: '资产 Mock' });
    const mockContext = contextFor(ctx.bridge.accounts.get(mock.id));
    await assert.rejects(
      () => getAvatar.execute({ kind: 'self' }, mockContext),
      /当前适配器不支持头像获取/,
    );
    await assert.rejects(
      () => getSticker.execute({ sticker_id: 'stk_asset' }, mockContext),
      /当前适配器不支持表情预览/,
    );
    await assert.rejects(
      () => tools.get('wx_get_moment_media')!.execute({ id: 'm_asset' }, mockContext),
      /当前适配器不支持社交扩展能力/,
    );
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('Agent 资产工具：朋友圈媒体、群二维码与收藏媒体通过 social.perform 下载并透传 payload', async () => {
  const { nativeApi, ctx, tools, context } = await setupNative();
  try {
    const calls: Array<{ path: string; action: string; payload: Record<string, unknown> }> = [];
    const favoriteBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.from('favorite')]);
    const qrBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('qr')]);
    nativeApi.protocolHandler = (_method, pathName, body) => {
      const action = typeof body.action === 'string' ? body.action : '';
      const payload = body.payload && typeof body.payload === 'object'
        ? body.payload as Record<string, unknown>
        : {};
      calls.push({ path: pathName, action, payload });
      if (pathName === '/moments' && action === 'media') {
        return {
          status: 200,
          body: {
            ok: true,
            action,
            result: {
              media: {
                contentBase64: PNG.toString('base64'),
                contentType: 'image/png',
                filename: 'moment.webp',
                size: PNG.length,
              },
            },
          },
        };
      }
      if (pathName === '/groups' && action === 'qr-code') {
        return {
          status: 200,
          body: {
            ok: true,
            action,
            result: {
              media: {
                contentBase64: qrBytes.toString('base64'),
                contentType: 'image/png',
                filename: 'qr.png',
                size: qrBytes.length,
              },
            },
          },
        };
      }
      if (pathName === '/native/favorites' && action === 'media') {
        return {
          status: 200,
          body: {
            ok: true,
            action,
            result: {
              media: {
                contentBase64: favoriteBytes.toString('base64'),
                contentType: 'image/jpeg',
                size: favoriteBytes.length,
              },
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };

    const getMomentMedia = tools.get('wx_get_moment_media')!;
    const moment = parseOutput(await getMomentMedia.execute({ id: 'm_asset', index: 2, thumb: true }, context));
    assert.equal(moment.saved_path, 'inbox/moment-m_asset-2.webp');
    assert.equal(moment.content_type, 'image/png');
    assert.equal(moment.size, PNG.length);
    assert.deepEqual(readFileSync(path.join(ctx.config.agentWorkspace, String(moment.saved_path))), PNG);
    assert.deepEqual(calls.at(-1), {
      path: '/moments',
      action: 'media',
      payload: { id: 'm_asset', index: 2, thumb: true },
    });

    const defaultMoment = parseOutput(await getMomentMedia.execute({ id: 'm_asset' }, context));
    assert.equal(defaultMoment.saved_path, 'inbox/moment-m_asset-0.webp');
    assert.deepEqual(calls.at(-1)?.payload, { id: 'm_asset', index: 0 });
    await assert.rejects(() => getMomentMedia.execute({ id: 'm_asset', index: -1 }, context), /非负整数/);
    await assert.rejects(() => getMomentMedia.execute({ id: 'm_asset', index: 1.5 }, context), /非负整数/);
    await assert.rejects(() => getMomentMedia.execute({ id: 'm_asset', thumb: 'yes' }, context), /布尔值/);
    await assert.rejects(() => getMomentMedia.execute({ id: '../escape' }, context), /非法路径字符/);

    const getGroupQr = tools.get('wx_get_group_qr')!;
    const qr = parseOutput(await getGroupQr.execute({ group_id: 'room_asset@chatroom' }, context));
    assert.equal(qr.saved_path, 'inbox/group-qr-room_asset_chatroom.png');
    assert.equal(qr.content_type, 'image/png');
    assert.equal(qr.size, qrBytes.length);
    assert.equal(qr.group_id, 'room_asset@chatroom');
    assert.deepEqual(readFileSync(path.join(ctx.config.agentWorkspace, String(qr.saved_path))), qrBytes);
    assert.deepEqual(calls.at(-1), {
      path: '/groups',
      action: 'qr-code',
      payload: { id: 'room_asset@chatroom' },
    });
    await assert.rejects(() => getGroupQr.execute({}, context), /缺少参数 group_id/);
    await assert.rejects(() => getGroupQr.execute({ group_id: '../escape' }, context), /非法路径字符/);

    const getFavoriteMedia = tools.get('wx_get_favorite_media')!;
    const favorite = parseOutput(await getFavoriteMedia.execute({
      id: 'fav_asset',
      item: 'data-2',
      quality: 'original',
      cached_only: true,
      extra_option: { nested_key: 'value', keep: 1 },
      tags_list: ['a', 'b'],
    }, context));
    assert.equal(favorite.saved_path, 'inbox/favorite-fav_asset.jpg');
    assert.equal(favorite.content_type, 'image/jpeg');
    assert.equal(favorite.size, favoriteBytes.length);
    assert.deepEqual(readFileSync(path.join(ctx.config.agentWorkspace, String(favorite.saved_path))), favoriteBytes);
    assert.deepEqual(calls.at(-1), {
      path: '/native/favorites',
      action: 'media',
      payload: {
        id: 'fav_asset',
        item: 'data-2',
        quality: 'original',
        cachedOnly: true,
        extraOption: { nestedKey: 'value', keep: 1 },
        tagsList: ['a', 'b'],
      },
    });
    await assert.rejects(() => getFavoriteMedia.execute({}, context), /缺少参数 id/);
    await assert.rejects(() => getFavoriteMedia.execute({ id: '..' }, context), /非法路径字符/);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('Agent 资产工具：朋友圈 zip/dir 下载、dry_run、路径穿越拒绝与缺失媒体报错', async () => {
  const { nativeApi, ctx, tools, context } = await setupNative();
  try {
    const calls: Array<{ action: string; payload: Record<string, unknown> }> = [];
    let downloadResult: Record<string, unknown> = {};
    let dryRunResult: Record<string, unknown> = {};
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName !== '/moments') {
        return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
      }
      const action = typeof body.action === 'string' ? body.action : '';
      const payload = body.payload && typeof body.payload === 'object'
        ? body.payload as Record<string, unknown>
        : {};
      calls.push({ action, payload });
      if (action === 'download') {
        return {
          status: 200,
          body: { ok: true, action, result: payload.dryRun === true ? dryRunResult : downloadResult },
        };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };

    const download = tools.get('wx_download_moments')!;
    const zipBytes = Buffer.concat([Buffer.from('PK\x03\x04', 'binary'), Buffer.from('fake-zip')]);
    downloadResult = {
      media: {
        contentBase64: zipBytes.toString('base64'),
        contentType: 'application/zip',
        filename: 'moments.zip',
        size: zipBytes.length,
      },
    };
    const zip = parseOutput(await download.execute({ ids: ['m1', 'm2'] }, context));
    assert.match(String(zip.saved_path), /^inbox\/moments-\d+\.zip$/);
    assert.equal(zip.total_size, zipBytes.length);
    assert.equal(zip.size, zipBytes.length);
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(zip.saved_path))),
      zipBytes,
    );
    assert.deepEqual(calls.at(-1)?.payload, { ids: ['m1', 'm2'], format: 'zip' });

    const fileA = Buffer.from('one');
    const fileB = Buffer.from('two-two');
    downloadResult = {
      files: [
        { name: 'nested/one.png', size: fileA.length, contentBase64: fileA.toString('base64') },
        { name: 'two.jpg', size: fileB.length, contentBase64: fileB.toString('base64') },
      ],
    };
    const dir = parseOutput(await download.execute({ ids: ['m1'], format: 'dir', thumb: false }, context));
    assert.match(String(dir.saved_path), /^inbox\/moments-\d+$/);
    const files = dir.files as Array<Record<string, unknown>>;
    assert.equal(files.length, 2);
    assert.equal(files[0].name, 'nested/one.png');
    assert.equal(files[0].saved_path, `${dir.saved_path}/nested/one.png`);
    assert.equal(files[0].size, fileA.length);
    assert.equal(files[1].name, 'two.jpg');
    assert.equal(files[1].saved_path, `${dir.saved_path}/two.jpg`);
    assert.equal(dir.total_size, fileA.length + fileB.length);
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(files[0].saved_path))),
      fileA,
    );
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(files[1].saved_path))),
      fileB,
    );
    assert.deepEqual(calls.at(-1)?.payload, { ids: ['m1'], format: 'dir', thumb: false });

    const badNames = [
      '../escape.txt',
      '/tmp/escape.txt',
      '',
      'nested/../../escape.txt',
      'nested//empty.png',
      '.',
      'C:\\escape.txt',
      'nested\\..\\escape.txt',
    ];
    for (const name of badNames) {
      downloadResult = {
        files: [
          { name: 'valid/first.png', size: 1, contentBase64: Buffer.from('x').toString('base64') },
          { name, size: 1, contentBase64: Buffer.from('y').toString('base64') },
        ],
      };
      await assert.rejects(
        () => download.execute({ ids: ['m1'], format: 'dir' }, context),
        /不能为空|不能是绝对路径|路径非法|必须是字符串/,
      );
    }
    assert.equal(existsSync(path.join(ctx.config.agentWorkspace, 'escape.txt')), false);
    assert.equal(existsSync(path.resolve(ctx.config.agentWorkspace, '..', 'escape.txt')), false);

    calls.length = 0;
    dryRunResult = {
      items: [{ id: 'm1', state: 'ready' }],
      media: {
        contentBase64: zipBytes.toString('base64'),
        contentType: 'application/zip',
        filename: 'moments.zip',
      },
      files: [{ name: 'a.png', size: PNG.length, contentBase64: PNG.toString('base64') }],
    };
    const workspaceBefore = readdirSync(ctx.config.agentWorkspace).sort();
    const dry = parseOutput(await download.execute({ ids: ['m1'], dry_run: true }, context));
    assert.equal(dry.dry_run, true);
    assert.deepEqual(dry.items, [{ id: 'm1', state: 'ready' }]);
    const dryText = JSON.stringify(dry);
    assert.equal(dryText.includes('contentBase64'), false);
    assert.equal(dryText.includes(zipBytes.toString('base64')), false);
    assert.deepEqual(calls.at(-1)?.payload, { ids: ['m1'], format: 'zip', dryRun: true });
    assert.deepEqual(readdirSync(ctx.config.agentWorkspace).sort(), workspaceBefore);

    downloadResult = {};
    await assert.rejects(() => download.execute({ ids: ['m1'] }, context), /缺少 media/);
    downloadResult = { files: [] };
    await assert.rejects(
      () => download.execute({ ids: ['m1'], format: 'dir' }, context),
      /缺少可保存的文件/,
    );

    const callsBeforeInvalid = calls.length;
    await assert.rejects(() => download.execute({ ids: [] }, context), /1–50/);
    await assert.rejects(
      () => download.execute({ ids: Array.from({ length: 51 }, (_, index) => `m${index}`) }, context),
      /1–50/,
    );
    await assert.rejects(() => download.execute({ ids: ['m1', 3] }, context), /ids\[1\] 必须是字符串/);
    await assert.rejects(
      () => download.execute({ ids: ['m1'], format: 'rar' }, context),
      /format 必须是/,
    );
    await assert.rejects(
      () => download.execute({ ids: ['m1'], dry_run: 'yes' }, context),
      /布尔值/,
    );
    assert.equal(calls.length, callsBeforeInvalid);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('Agent 资产工具：单媒体超过 mediaMaxBytes 拒绝写入，zip 使用宽松上限', async () => {
  const { nativeApi, ctx, tools, context } = await setupNative({ mediaMaxBytes: 8 });
  try {
    const oversized = Buffer.alloc(9, 0x61);
    const zipBytes = Buffer.alloc(9, 0x62);
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName === '/native/favorites' && body.action === 'media') {
        return {
          status: 200,
          body: {
            ok: true,
            action: 'media',
            result: {
              media: { contentBase64: oversized.toString('base64'), contentType: 'image/png' },
            },
          },
        };
      }
      if (pathName === '/moments' && body.action === 'download') {
        return {
          status: 200,
          body: {
            ok: true,
            action: 'download',
            result: {
              media: { contentBase64: zipBytes.toString('base64'), contentType: 'application/zip' },
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };

    await assert.rejects(
      () => tools.get('wx_get_favorite_media')!.execute({ id: 'big_fav' }, context),
      /超过上限 8 字节/,
    );
    assert.equal(existsSync(path.join(ctx.config.agentWorkspace, 'inbox', 'favorite-big_fav.png')), false);

    const zip = parseOutput(await tools.get('wx_download_moments')!.execute({ ids: ['m1'] }, context));
    assert.match(String(zip.saved_path), /^inbox\/moments-\d+\.zip$/);
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(zip.saved_path))),
      zipBytes,
    );
    assert.equal(zip.total_size, zipBytes.length);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});
