import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentToolContext, AgentToolDefinition } from '../src/agent/types.js';
import { createWxProfileTools } from '../src/agent/wx-profile-tools.js';
import type { WxToolDeps } from '../src/agent/wx-tools.js';
import type { Account } from '../src/domain/types.js';
import { FakeNativeApi, createTestApp, waitFor, type TestApp } from './helpers.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('profile-png'),
]);
const COVER = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('moments-cover'),
]);
const REMARK = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('remark-jpeg')]);
const ZIP = Buffer.concat([Buffer.from('PK\x03\x04', 'binary'), Buffer.from('profile-zip')]);

const TOOL_NAMES = [
  'wx_set_my_avatar',
  'wx_get_moments_cover',
  'wx_set_moments_cover',
  'wx_get_remark_image',
  'wx_download_favorites',
  'wx_manage_favorites',
];

function parseOutput(output: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(output);
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  return parsed as Record<string, unknown>;
}

function profileTools(ctx: TestApp): Map<string, AgentToolDefinition> {
  const deps: WxToolDeps = {
    messages: ctx.bridge.messages,
    users: ctx.bridge.users,
    social: ctx.bridge.social,
    outbox: ctx.bridge.outbox,
    config: ctx.config,
    adapters: ctx.bridge.adapters,
  };
  return new Map(createWxProfileTools(deps).map((tool) => [tool.name, tool]));
}

function contextFor(account: Account): AgentToolContext {
  return {
    account,
    accountId: account.id,
    conversationId: 'wxid_profile_chat',
    conversationType: 'private',
    senderId: 'wxid_profile_chat',
    senderName: '资料测试',
    runId: 'run_profile_test',
    sessionId: 'session_profile_test',
  };
}

async function setupNative(options: { mediaMaxBytes?: number } = {}) {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp({
    overrides: options.mediaMaxBytes === undefined ? {} : { mediaMaxBytes: options.mediaMaxBytes },
  });
  const created = await ctx.api('POST', '/api/accounts', {
    name: '资料工具 Native API',
    adapter: 'native-api',
    adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'profile-test-key' },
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
    tools: profileTools(ctx),
    context: contextFor(account),
  };
}

function writeWorkspaceFixture(ctx: TestApp, relativePath: string, bytes: Buffer): string {
  const fullPath = path.join(ctx.config.agentWorkspace, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, bytes);
  return realpathSync(fullPath);
}

function writeMediaFixture(ctx: TestApp, relativePath: string, bytes: Buffer): string {
  const fullPath = path.join(ctx.config.mediaDir, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, bytes);
  return realpathSync(fullPath);
}

interface RecordedCall {
  path: string;
  action: string;
  payload: Record<string, unknown>;
}

function installProtocol(
  nativeApi: FakeNativeApi,
  responder: (call: RecordedCall) => Record<string, unknown>,
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  nativeApi.protocolHandler = (_method, pathName, body) => {
    const action = typeof body?.action === 'string' ? body.action : '';
    const rawPayload = body?.payload;
    const payload = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? rawPayload as Record<string, unknown>
      : {};
    const call: RecordedCall = { path: pathName, action, payload };
    calls.push(call);
    return { status: 200, body: { ok: true, action, result: responder(call) } };
  };
  return calls;
}

test('Agent 资料工具：注册 6 个工具，schema 严格且拒绝未知参数', async () => {
  const tools = new Map(
    createWxProfileTools({} as WxToolDeps).map((tool) => [tool.name, tool]),
  );
  assert.deepEqual([...tools.keys()], TOOL_NAMES);
  for (const tool of tools.values()) {
    assert.equal(tool.source, 'wx-bridge');
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.ok(tool.description.length > 0);
  }

  const props = (name: string): Record<string, unknown> =>
    tools.get(name)!.parameters.properties as Record<string, unknown>;
  assert.deepEqual(Object.keys(props('wx_set_my_avatar')), ['path', 'idempotency_key']);
  assert.deepEqual(tools.get('wx_set_my_avatar')!.parameters.required, ['path']);
  assert.deepEqual(props('wx_get_moments_cover'), {});
  assert.deepEqual(Object.keys(props('wx_set_moments_cover')), ['path', 'offset', 'idempotency_key']);
  assert.equal((props('wx_set_moments_cover').offset as Record<string, unknown>).minimum, -1);
  assert.equal((props('wx_set_moments_cover').offset as Record<string, unknown>).maximum, 1);
  assert.deepEqual(props('wx_get_remark_image'), {
    contact_id: props('wx_get_remark_image').contact_id,
  });

  const downloadProps = props('wx_download_favorites');
  assert.deepEqual(Object.keys(downloadProps), [
    'ids', 'format', 'standard', 'cached_only', 'dry_run', 'wait',
  ]);
  assert.equal((downloadProps.ids as Record<string, unknown>).minItems, 1);
  assert.equal((downloadProps.ids as Record<string, unknown>).maxItems, 100);
  assert.deepEqual((downloadProps.format as Record<string, unknown>).enum, ['zip', 'dir']);
  assert.equal((downloadProps.wait as Record<string, unknown>).minimum, 0);
  assert.equal((downloadProps.wait as Record<string, unknown>).maximum, 300);
  assert.deepEqual(tools.get('wx_download_favorites')!.parameters.required, ['ids']);

  const manageProps = props('wx_manage_favorites');
  assert.deepEqual(Object.keys(manageProps), [
    'action', 'id', 'note', 'images', 'videos', 'files', 'from_messages', 'keep', 'wait', 'idempotency_key',
  ]);
  assert.deepEqual((manageProps.action as Record<string, unknown>).enum, ['add-note', 'edit-note']);
  assert.deepEqual(tools.get('wx_manage_favorites')!.parameters.required, ['action']);

  assert.match(tools.get('wx_set_my_avatar')!.description, /do not retry blindly/i);
  assert.match(tools.get('wx_set_moments_cover')!.description, /do not retry blindly/i);
  const manageDescription = tools.get('wx_manage_favorites')!.description;
  assert.match(manageDescription, /add-note always creates a new favorite note/i);
  assert.match(manageDescription, /edit-note/i);
  assert.match(manageDescription, /keep/i);
  assert.match(manageDescription, /do not retry blindly/i);

  await assert.rejects(
    () => tools.get('wx_get_moments_cover')!.execute({ extra: true }, {} as AgentToolContext),
    /不支持的参数 extra/,
  );
  await assert.rejects(
    () => tools.get('wx_get_remark_image')!.execute({ contact_id: 'wxid_a', extra: true }, {} as AgentToolContext),
    /不支持的参数 extra/,
  );
});

test('Agent 资料工具：头像、朋友圈封面与联系人备注图动作映射及二进制落盘', async () => {
  const { nativeApi, ctx, tools, context } = await setupNative();
  try {
    const avatarPath = writeWorkspaceFixture(ctx, 'images/avatar.png', PNG);
    const mediaImagePath = writeMediaFixture(ctx, 'uploads/cover.png', PNG);
    const notePath = writeWorkspaceFixture(ctx, 'docs/note.txt', Buffer.from('note'));
    const outsidePath = path.join(ctx.dataDir, 'outside.png');
    writeFileSync(outsidePath, PNG);

    const calls = installProtocol(nativeApi, (call) => {
      if (call.path === '/native/me' && call.action === 'avatar-set') return { updated: true };
      if (call.path === '/native/me' && call.action === 'cover-set') {
        return { updated: true, offset: call.payload.offset ?? null };
      }
      if (call.path === '/native/me' && call.action === 'cover-get') {
        return {
          media: {
            contentBase64: COVER.toString('base64'),
            contentType: 'image/png',
            filename: 'cover.png',
          },
        };
      }
      if (call.path === '/contacts' && call.action === 'remark-image') {
        return {
          media: {
            contentBase64: REMARK.toString('base64'),
            contentType: 'image/jpeg',
            filename: 'remark.jpg',
          },
        };
      }
      return {};
    });

    const setAvatar = tools.get('wx_set_my_avatar')!;
    const avatarResult = parseOutput(await setAvatar.execute({
      path: 'images/avatar.png',
      idempotency_key: 'idem-avatar-1',
    }, context));
    assert.equal(avatarResult.updated, true);
    assert.equal(typeof avatarResult.actionId, 'string');
    assert.deepEqual(calls.at(-1), {
      path: '/native/me',
      action: 'avatar-set',
      payload: { path: avatarPath, idempotencyKey: 'idem-avatar-1' },
    });

    parseOutput(await setAvatar.execute({ path: mediaImagePath }, context));
    assert.equal(calls.at(-1)?.payload.path, mediaImagePath);
    assert.equal(typeof calls.at(-1)?.payload.idempotencyKey, 'string');

    const callsBeforeInvalidAvatar = calls.length;
    await assert.rejects(() => setAvatar.execute({}, context), /缺少参数 path/);
    await assert.rejects(() => setAvatar.execute({ path: '' }, context), /必须是非空字符串/);
    await assert.rejects(() => setAvatar.execute({ path: 42 }, context), /参数 path 必须是字符串/);
    await assert.rejects(() => setAvatar.execute({ path: 'images/missing.png' }, context), /媒体文件不存在/);
    await assert.rejects(() => setAvatar.execute({ path: '../outside.png' }, context), /不在允许的目录内/);
    await assert.rejects(() => setAvatar.execute({ path: outsidePath }, context), /不在允许的目录内/);
    await assert.rejects(() => setAvatar.execute({ path: 'docs/note.txt' }, context), /图片仅支持/);
    await assert.rejects(
      () => setAvatar.execute({ path: 'images/avatar.png', extra: true }, context),
      /不支持的参数 extra/,
    );
    assert.equal(calls.length, callsBeforeInvalidAvatar);

    const getCover = tools.get('wx_get_moments_cover')!;
    const cover = parseOutput(await getCover.execute({}, context));
    assert.deepEqual(Object.keys(cover).sort(), ['content_type', 'saved_path', 'size']);
    assert.match(String(cover.saved_path), /^inbox\/moments-cover-\d+-[0-9a-f]{6}\.png$/);
    assert.equal(cover.content_type, 'image/png');
    assert.equal(cover.size, COVER.length);
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(cover.saved_path))),
      COVER,
    );
    assert.equal(JSON.stringify(cover).includes(COVER.toString('base64')), false);
    assert.deepEqual(calls.at(-1), { path: '/native/me', action: 'cover-get', payload: {} });

    const secondCover = parseOutput(await getCover.execute({}, context));
    assert.notEqual(secondCover.saved_path, cover.saved_path);
    await assert.rejects(() => getCover.execute({ anything: 1 }, context), /不支持的参数 anything/);

    const setCover = tools.get('wx_set_moments_cover')!;
    const coverSet = parseOutput(await setCover.execute({
      path: mediaImagePath,
      offset: 0.25,
      idempotency_key: 'idem-cover-1',
    }, context));
    assert.equal(coverSet.updated, true);
    assert.equal(coverSet.offset, 0.25);
    assert.deepEqual(calls.at(-1), {
      path: '/native/me',
      action: 'cover-set',
      payload: { path: mediaImagePath, offset: 0.25, idempotencyKey: 'idem-cover-1' },
    });

    parseOutput(await setCover.execute({ path: 'images/avatar.png' }, context));
    assert.equal(calls.at(-1)?.payload.path, avatarPath);
    assert.equal('offset' in (calls.at(-1)?.payload ?? {}), false);
    assert.equal(typeof calls.at(-1)?.payload.idempotencyKey, 'string');

    parseOutput(await setCover.execute({ path: 'images/avatar.png', offset: -1 }, context));
    assert.equal(calls.at(-1)?.payload.offset, -1);
    parseOutput(await setCover.execute({ path: 'images/avatar.png', offset: 1 }, context));
    assert.equal(calls.at(-1)?.payload.offset, 1);

    const callsBeforeInvalidCover = calls.length;
    await assert.rejects(() => setCover.execute({ path: 'images/avatar.png', offset: 1.01 }, context), /-1 到 1/);
    await assert.rejects(() => setCover.execute({ path: 'images/avatar.png', offset: -1.01 }, context), /-1 到 1/);
    await assert.rejects(() => setCover.execute({ path: 'images/avatar.png', offset: '0.5' }, context), /offset 必须是数字/);
    await assert.rejects(() => setCover.execute({ path: 'images/avatar.png', offset: true }, context), /offset 必须是数字/);
    await assert.rejects(() => setCover.execute({ path: '../outside.png' }, context), /不在允许的目录内/);
    assert.equal(calls.length, callsBeforeInvalidCover);

    const getRemark = tools.get('wx_get_remark_image')!;
    const remark = parseOutput(await getRemark.execute({ contact_id: 'wxid_profile_contact' }, context));
    assert.match(String(remark.saved_path), /^inbox\/remark-image-wxid_profile_contact-\d+-[0-9a-f]{6}\.jpg$/);
    assert.equal(remark.content_type, 'image/jpeg');
    assert.equal(remark.size, REMARK.length);
    assert.equal(remark.contact_id, 'wxid_profile_contact');
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(remark.saved_path))),
      REMARK,
    );
    assert.equal(JSON.stringify(remark).includes(REMARK.toString('base64')), false);
    assert.deepEqual(calls.at(-1), {
      path: '/contacts',
      action: 'remark-image',
      payload: { id: 'wxid_profile_contact' },
    });

    const dotRemark = parseOutput(await getRemark.execute({ contact_id: 'wxid.test-1_abc' }, context));
    assert.match(String(dotRemark.saved_path), /^inbox\/remark-image-wxid\.test-1_abc-\d+-[0-9a-f]{6}\.jpg$/);

    const callsBeforeInvalidRemark = calls.length;
    await assert.rejects(() => getRemark.execute({}, context), /contact_id/);
    await assert.rejects(() => getRemark.execute({ contact_id: 123 }, context), /contact_id/);
    for (const bad of ['', '   ', 'wxid\0bad', '../escape', '..\\escape', '/etc/passwd', 'a/../b']) {
      await assert.rejects(() => getRemark.execute({ contact_id: bad }, context), /contact_id/);
    }
    assert.equal(calls.length, callsBeforeInvalidRemark);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('Agent 资料工具：收藏下载 zip/dir、dry_run 脱敏与目录文件安全写入', async () => {
  const { nativeApi, ctx, tools, context } = await setupNative();
  try {
    let downloadResult: Record<string, unknown> = {};
    let dryRunResult: Record<string, unknown> = {};
    const calls = installProtocol(nativeApi, (call) => {
      if (call.path !== '/native/favorites' || call.action !== 'download') return {};
      return call.payload.dryRun === true ? dryRunResult : downloadResult;
    });

    const download = tools.get('wx_download_favorites')!;
    downloadResult = {
      media: {
        contentBase64: ZIP.toString('base64'),
        contentType: 'application/zip',
        filename: 'favorites.zip',
      },
    };
    const zip = parseOutput(await download.execute({
      ids: ['fav-1', 'fav_2'],
      standard: true,
      cached_only: true,
      wait: 30,
    }, context));
    assert.match(String(zip.saved_path), /^inbox\/favorites-\d+-[0-9a-f]{6}\.zip$/);
    assert.deepEqual(zip.saved_paths, [zip.saved_path]);
    assert.equal(zip.format, 'zip');
    assert.equal(zip.content_type, 'application/zip');
    assert.equal(zip.size, ZIP.length);
    assert.equal(zip.total_size, ZIP.length);
    assert.deepEqual(zip.files, [{ name: 'favorites.zip', saved_path: zip.saved_path, size: ZIP.length }]);
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(zip.saved_path))),
      ZIP,
    );
    assert.equal(JSON.stringify(zip).includes('contentBase64'), false);
    assert.equal(JSON.stringify(zip).includes(ZIP.toString('base64')), false);
    assert.deepEqual(calls.at(-1), {
      path: '/native/favorites',
      action: 'download',
      payload: {
        ids: ['fav-1', 'fav_2'],
        format: 'zip',
        standard: true,
        cachedOnly: true,
        wait: 30,
      },
    });

    parseOutput(await download.execute({ ids: ['fav-1'] }, context));
    assert.deepEqual(calls.at(-1), {
      path: '/native/favorites',
      action: 'download',
      payload: { ids: ['fav-1'], format: 'zip' },
    });

    const fileA = Buffer.from('one');
    const fileB = Buffer.from('two-two');
    downloadResult = {
      files: [
        { name: 'nested/one.png', size: fileA.length, contentBase64: fileA.toString('base64') },
        { name: 'two.txt', size: fileB.length, contentBase64: fileB.toString('base64') },
      ],
    };
    const dir = parseOutput(await download.execute({ ids: ['fav-1'], format: 'dir' }, context));
    assert.match(String(dir.saved_path), /^inbox\/favorites-\d+-[0-9a-f]{6}$/);
    assert.equal(dir.format, 'dir');
    const dirFiles = dir.files as Array<Record<string, unknown>>;
    assert.equal(dirFiles.length, 2);
    assert.deepEqual(dirFiles[0], {
      name: 'nested/one.png',
      saved_path: `${dir.saved_path}/nested/one.png`,
      size: fileA.length,
    });
    assert.deepEqual(dirFiles[1], {
      name: 'two.txt',
      saved_path: `${dir.saved_path}/two.txt`,
      size: fileB.length,
    });
    assert.deepEqual(dir.saved_paths, dirFiles.map((file) => file.saved_path));
    assert.equal(dir.total_size, fileA.length + fileB.length);
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(dirFiles[0]!.saved_path))),
      fileA,
    );
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(dirFiles[1]!.saved_path))),
      fileB,
    );
    assert.equal(JSON.stringify(dir).includes('contentBase64'), false);
    assert.deepEqual(calls.at(-1), {
      path: '/native/favorites',
      action: 'download',
      payload: { ids: ['fav-1'], format: 'dir' },
    });

    const entriesBefore = listRelativeFiles(ctx.config.agentWorkspace);
    dryRunResult = {
      items: [{ id: 'fav-1', state: 'ready' }],
      media: {
        contentBase64: ZIP.toString('base64'),
        contentType: 'application/zip',
        filename: 'favorites.zip',
      },
      files: [{ name: 'a.png', size: PNG.length, contentBase64: PNG.toString('base64') }],
      nested: { contentBase64: Buffer.from('xyz').toString('base64') },
    };
    const dry = parseOutput(await download.execute({ ids: ['fav-1'], dry_run: true }, context));
    assert.equal(dry.dry_run, true);
    assert.deepEqual(dry.items, [{ id: 'fav-1', state: 'ready' }]);
    const dryMedia = dry.media as Record<string, unknown>;
    assert.equal(dryMedia.content_bytes, ZIP.length);
    assert.equal('contentBase64' in dryMedia, false);
    const dryFiles = dry.files as Array<Record<string, unknown>>;
    assert.equal(dryFiles[0]?.content_bytes, PNG.length);
    assert.equal('contentBase64' in (dryFiles[0] ?? {}), false);
    const dryNested = dry.nested as Record<string, unknown>;
    assert.equal(dryNested.content_bytes, 3);
    assert.equal('contentBase64' in dryNested, false);
    const dryText = JSON.stringify(dry);
    assert.equal(dryText.includes('contentBase64'), false);
    assert.equal(dryText.includes(ZIP.toString('base64')), false);
    assert.deepEqual(calls.at(-1), {
      path: '/native/favorites',
      action: 'download',
      payload: { ids: ['fav-1'], format: 'zip', dryRun: true },
    });
    assert.deepEqual(listRelativeFiles(ctx.config.agentWorkspace), entriesBefore);

    const badNames = [
      '../escape.txt',
      '/tmp/escape.txt',
      'nested/../../escape.txt',
      'nested//empty.png',
      '.',
      'C:\\escape.txt',
      'nested\\..\\escape.txt',
    ];
    for (const badName of badNames) {
      downloadResult = {
        files: [
          { name: 'valid/first.png', size: 1, contentBase64: Buffer.from('x').toString('base64') },
          { name: badName, size: 1, contentBase64: Buffer.from('y').toString('base64') },
        ],
      };
      await assert.rejects(
        () => download.execute({ ids: ['fav-1'], format: 'dir' }, context),
        /不能为空|不能是绝对路径|路径非法|必须是字符串/,
      );
    }
    assert.equal(existsSync(path.join(ctx.config.agentWorkspace, 'escape.txt')), false);
    assert.equal(existsSync(path.resolve(ctx.config.agentWorkspace, '..', 'escape.txt')), false);
    assert.equal(existsSync(path.join(ctx.config.agentWorkspace, 'inbox', 'escape.txt')), false);

    downloadResult = {
      files: [
        { name: 'a b.png', contentBase64: Buffer.from('x').toString('base64') },
        { name: 'a_b.png', contentBase64: Buffer.from('y').toString('base64') },
      ],
    };
    await assert.rejects(
      () => download.execute({ ids: ['fav-1'], format: 'dir' }, context),
      /保存路径重复/,
    );

    downloadResult = {};
    await assert.rejects(() => download.execute({ ids: ['fav-1'], format: 'dir' }, context), /缺少可保存的文件/);
    downloadResult = { files: [null] };
    await assert.rejects(() => download.execute({ ids: ['fav-1'], format: 'dir' }, context), /必须是对象/);
    downloadResult = { files: [{ name: 'a.bin', contentBase64: 'not base64!' }] };
    await assert.rejects(
      () => download.execute({ ids: ['fav-1'], format: 'dir' }, context),
      /不是有效的 Base64/,
    );
    downloadResult = {};
    await assert.rejects(() => download.execute({ ids: ['fav-1'], format: 'zip' }, context), /缺少 media/);

    const callsBeforeInvalid = calls.length;
    await assert.rejects(() => download.execute({}, context), /ids 必须是字符串数组/);
    await assert.rejects(() => download.execute({ ids: [] }, context), /1–100/);
    await assert.rejects(
      () => download.execute({ ids: Array.from({ length: 101 }, (_, index) => `f${index}`) }, context),
      /1–100/,
    );
    await assert.rejects(() => download.execute({ ids: ['fav', 3] }, context), /ids\[1\] 必须是字符串/);
    for (const badId of ['', '   ', '-bad', 'bad\0id', 'bad\nid', 'bad id']) {
      await assert.rejects(() => download.execute({ ids: [badId] }, context), /不能为空|不能以 - 开头|非法字符|空白字符/);
    }
    await assert.rejects(() => download.execute({ ids: ['fav-1'], format: 'rar' }, context), /format 必须是/);
    await assert.rejects(() => download.execute({ ids: ['fav-1'], standard: 'yes' }, context), /布尔值/);
    await assert.rejects(() => download.execute({ ids: ['fav-1'], cached_only: 1 }, context), /布尔值/);
    await assert.rejects(() => download.execute({ ids: ['fav-1'], dry_run: 'yes' }, context), /布尔值/);
    for (const wait of [-1, 301, 1.5, '30']) {
      await assert.rejects(() => download.execute({ ids: ['fav-1'], wait }, context), /wait|参数 wait/);
    }
    await assert.rejects(() => download.execute({ ids: ['fav-1'], extra: true }, context), /不支持的参数/);
    assert.equal(calls.length, callsBeforeInvalid);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

function listRelativeFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(directory, entry.name), relative);
      else files.push(relative);
    }
  };
  walk(root, '');
  return files.sort();
}

test('Agent 资料工具：二进制结果受 mediaMaxBytes 限制，收藏目录总大小使用宽松上限', async () => {
  const { nativeApi, ctx, tools, context } = await setupNative({ mediaMaxBytes: 8 });
  try {
    const oversized = Buffer.alloc(9, 0x61);
    let coverResult: Record<string, unknown> = {};
    let downloadResult: Record<string, unknown> = {};
    installProtocol(nativeApi, (call) => {
      if (call.path === '/native/me' && call.action === 'cover-get') return coverResult;
      if (call.path === '/contacts' && call.action === 'remark-image') return coverResult;
      if (call.path === '/native/favorites' && call.action === 'download') return downloadResult;
      return {};
    });

    coverResult = {
      media: { contentBase64: oversized.toString('base64'), contentType: 'image/png', filename: 'cover.png' },
    };
    await assert.rejects(() => tools.get('wx_get_moments_cover')!.execute({}, context), /超过上限 8 字节/);
    await assert.rejects(
      () => tools.get('wx_get_remark_image')!.execute({ contact_id: 'wxid_big' }, context),
      /超过上限 8 字节/,
    );
    downloadResult = {
      media: { contentBase64: oversized.toString('base64'), contentType: 'application/zip' },
    };
    await assert.rejects(
      () => tools.get('wx_download_favorites')!.execute({ ids: ['fav-1'] }, context),
      /超过上限 8 字节/,
    );
    downloadResult = {
      files: [{ name: 'big.bin', contentBase64: oversized.toString('base64') }],
    };
    await assert.rejects(
      () => tools.get('wx_download_favorites')!.execute({ ids: ['fav-1'], format: 'dir' }, context),
      /8 字节/,
    );
    assert.equal(existsSync(path.join(ctx.config.agentWorkspace, 'inbox')), false);

    coverResult = { media: { contentBase64: 'not-base64!', contentType: 'image/png' } };
    await assert.rejects(() => tools.get('wx_get_moments_cover')!.execute({}, context), /不是有效的 Base64/);

    downloadResult = {
      files: [
        { name: 'a.bin', contentBase64: Buffer.from('12345').toString('base64') },
        { name: 'b.bin', contentBase64: Buffer.from('67890').toString('base64') },
      ],
    };
    const dir = parseOutput(
      await tools.get('wx_download_favorites')!.execute({ ids: ['fav-1'], format: 'dir' }, context),
    );
    assert.equal(dir.format, 'dir');
    const files = dir.files as Array<Record<string, unknown>>;
    assert.equal(files.length, 2);
    assert.equal(dir.total_size, 10);
    assert.deepEqual(
      readFileSync(path.join(ctx.config.agentWorkspace, String(files[0]!.saved_path))),
      Buffer.from('12345'),
    );
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('Agent 资料工具：收藏笔记 add-note/edit-note 参数校验与 payload 映射', async () => {
  const { nativeApi, ctx, tools, context } = await setupNative();
  try {
    const imagePath = writeWorkspaceFixture(ctx, 'images/pic.png', PNG);
    const mediaImagePath = writeMediaFixture(ctx, 'uploads/pic.png', PNG);
    const videoPath = writeWorkspaceFixture(ctx, 'videos/clip.mp4', Buffer.from('video-bytes'));
    const filePath = writeWorkspaceFixture(ctx, 'docs/note.txt', Buffer.from('hello'));
    writeWorkspaceFixture(ctx, 'docs/run.sh', Buffer.from('echo hi'));
    const outsidePath = path.join(ctx.dataDir, 'outside.png');
    writeFileSync(outsidePath, PNG);

    const calls = installProtocol(nativeApi, (call) => {
      if (call.path !== '/native/favorites') return {};
      if (call.action === 'add-note') return { id: 'fav_new', updated: true };
      if (call.action === 'edit-note') return { id: call.payload.id, updated: true };
      return {};
    });

    const manage = tools.get('wx_manage_favorites')!;
    const added = parseOutput(await manage.execute({
      action: 'add-note',
      note: 'hello note',
      images: ['images/pic.png'],
      videos: ['videos/clip.mp4'],
      files: ['docs/note.txt'],
      from_messages: ['msg_1', 'msg_2'],
      wait: 5,
      idempotency_key: 'idem-fav-add',
    }, context));
    assert.equal(added.id, 'fav_new');
    assert.equal(added.updated, true);
    assert.deepEqual(calls.at(-1), {
      path: '/native/favorites',
      action: 'add-note',
      payload: {
        note: 'hello note',
        images: [imagePath],
        videos: [videoPath],
        files: [filePath],
        fromMessages: ['msg_1', 'msg_2'],
        wait: 5,
        idempotencyKey: 'idem-fav-add',
      },
    });

    parseOutput(await manage.execute({ action: 'add-note', note: 'only note' }, context));
    {
      const payload = calls.at(-1)!.payload;
      assert.equal(payload.note, 'only note');
      assert.equal('id' in payload, false);
      assert.equal('images' in payload, false);
      assert.equal('videos' in payload, false);
      assert.equal('files' in payload, false);
      assert.equal('fromMessages' in payload, false);
      assert.equal('keep' in payload, false);
      assert.equal('wait' in payload, false);
      assert.equal(typeof payload.idempotencyKey, 'string');
    }

    parseOutput(await manage.execute({
      action: 'add-note',
      images: [mediaImagePath],
    }, context));
    assert.deepEqual(calls.at(-1), {
      path: '/native/favorites',
      action: 'add-note',
      payload: { images: [mediaImagePath], idempotencyKey: calls.at(-1)!.payload.idempotencyKey },
    });

    const edited = parseOutput(await manage.execute({
      action: 'edit-note',
      id: 'fav_1',
      note: 'updated',
      keep: ['data-1', 'data-2'],
      images: ['images/pic.png'],
      wait: 0,
      idempotency_key: 'idem-fav-edit',
    }, context));
    assert.equal(edited.id, 'fav_1');
    assert.equal(edited.updated, true);
    assert.deepEqual(calls.at(-1), {
      path: '/native/favorites',
      action: 'edit-note',
      payload: {
        id: 'fav_1',
        note: 'updated',
        images: [imagePath],
        keep: ['data-1', 'data-2'],
        wait: 0,
        idempotencyKey: 'idem-fav-edit',
      },
    });

    parseOutput(await manage.execute({ action: 'edit-note', id: 'fav_1', note: '' }, context));
    {
      const payload = calls.at(-1)!.payload;
      assert.equal(payload.id, 'fav_1');
      assert.equal(payload.note, '');
      assert.equal('keep' in payload, false);
      assert.equal('images' in payload, false);
      assert.equal(typeof payload.idempotencyKey, 'string');
    }

    parseOutput(await manage.execute({ action: 'edit-note', id: 'fav_1', keep: ['data-1'] }, context));
    assert.deepEqual(calls.at(-1)!.payload.keep, ['data-1']);
    assert.equal('note' in calls.at(-1)!.payload, false);

    const callsBeforeInvalid = calls.length;
    await assert.rejects(
      () => manage.execute({ action: 'add-note', note: 'x', id: 'fav_1' }, context),
      /不允许提供 id/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', note: 'x', keep: ['data-1'] }, context),
      /不允许提供 keep/,
    );
    await assert.rejects(() => manage.execute({ action: 'add-note' }, context), /至少提供/);
    await assert.rejects(() => manage.execute({ action: 'add-note', note: '' }, context), /至少提供/);
    await assert.rejects(() => manage.execute({ action: 'add-note', images: [] }, context), /至少提供/);
    await assert.rejects(
      () => manage.execute({ action: 'add-note', from_messages: [] }, context),
      /1–100|至少提供/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'edit-note', note: 'x' }, context),
      /缺少参数 id/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'edit-note', id: '   ', note: 'x' }, context),
      /id 不能为空/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'edit-note', id: 'bad\nid', note: 'x' }, context),
      /非法字符/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'edit-note', id: '-bad', note: 'x' }, context),
      /不能以 - 开头/,
    );
    await assert.rejects(() => manage.execute({ action: 'edit-note', id: 'fav_1' }, context), /至少提供/);
    await assert.rejects(
      () => manage.execute({ action: 'edit-note', id: 'fav_1', keep: [] }, context),
      /至少提供/,
    );
    await assert.rejects(() => manage.execute({ action: 'remove' }, context), /action 必须是/);
    await assert.rejects(() => manage.execute({}, context), /缺少参数 action/);
    await assert.rejects(
      () => manage.execute({ action: 'add-note', images: 'images/pic.png' }, context),
      /images 必须是字符串数组/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', images: [123] }, context),
      /images\[0\] 必须是非空字符串/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', images: ['../outside.png'] }, context),
      /不在允许的目录内/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', videos: ['images/pic.png'] }, context),
      /视频仅支持/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', files: ['docs/missing.txt'] }, context),
      /媒体文件不存在/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', files: ['docs/run.sh'] }, context),
      /不支持外发/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', from_messages: 'msg_1' }, context),
      /from_messages 必须是字符串数组/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', from_messages: [3] }, context),
      /from_messages\[0\] 必须是字符串/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', from_messages: ['-bad'] }, context),
      /不能以 - 开头/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'add-note', from_messages: ['bad\nid'] }, context),
      /非法字符/,
    );
    await assert.rejects(
      () => manage.execute({
        action: 'add-note',
        from_messages: Array.from({ length: 101 }, (_, index) => `m${index}`),
      }, context),
      /1–100/,
    );
    await assert.rejects(
      () => manage.execute({
        action: 'add-note',
        images: Array.from({ length: 51 }, () => 'images/pic.png'),
      }, context),
      /50/,
    );
    await assert.rejects(
      () => manage.execute({
        action: 'add-note',
        images: Array.from({ length: 20 }, () => 'images/pic.png'),
        from_messages: Array.from({ length: 31 }, (_, index) => `m${index}`),
      }, context),
      /50/,
    );
    await assert.rejects(
      () => manage.execute({ action: 'edit-note', id: 'fav_1', keep: 'data-1' }, context),
      /keep 必须是字符串数组/,
    );
    await assert.rejects(
      () => manage.execute({
        action: 'edit-note',
        id: 'fav_1',
        keep: Array.from({ length: 101 }, (_, index) => `d${index}`),
      }, context),
      /最多 100 项/,
    );
    for (const wait of [-1, 301, 1.5]) {
      await assert.rejects(
        () => manage.execute({ action: 'add-note', note: 'x', wait }, context),
        /wait/,
      );
    }
    await assert.rejects(
      () => manage.execute({ action: 'add-note', note: 'x', extra: true }, context),
      /不支持的参数/,
    );
    assert.equal(calls.length, callsBeforeInvalid);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});
