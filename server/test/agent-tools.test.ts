import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDshTools } from '../src/agent/dsh-tools.js';
import { buildAgentTools, selectAgentTools } from '../src/agent/registry.js';
import type { AgentToolContext, AgentToolDefinition } from '../src/agent/types.js';

const dummyContext = {} as AgentToolContext;

test('DSH 风格文件工具：read/write/edit/glob/grep、路径越界拒绝与 bash', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'wxbridge-agent-tools-'));
  try {
    const tools = new Map(createDshTools(workspace).map((tool) => [tool.name, tool]));
    const write = tools.get('write')!;
    const read = tools.get('read')!;
    const edit = tools.get('edit')!;
    const glob = tools.get('glob')!;
    const grep = tools.get('grep')!;
    const bash = tools.get('bash')!;

    assert.match(await write.execute({ file_path: 'notes/a.txt', content: 'alpha\nbeta\nbeta\n' }, dummyContext), /Created file/);
    await write.execute({ file_path: 'notes/b.md', content: 'hello 世界\n' }, dummyContext);
    await write.execute({ file_path: 'src/code.ts', content: 'export const value = 42;\n' }, dummyContext);

    const page = await read.execute({ file_path: 'notes/a.txt', offset: 2, limit: 1 }, dummyContext);
    assert.match(page, /<content>\n2: beta/);
    assert.match(page, /Showing lines 2-2 of 4/);
    assert.match(await read.execute({ file_path: 'notes/a.txt' }, dummyContext), /End of file - total 4 lines/);

    await assert.rejects(() => edit.execute({ file_path: 'notes/a.txt', old_string: 'beta', new_string: 'gamma' }, dummyContext), /appears 2 times/);
    await edit.execute({ file_path: 'notes/a.txt', old_string: 'beta', new_string: 'gamma', replace_all: true }, dummyContext);
    assert.match(await read.execute({ file_path: 'notes/a.txt' }, dummyContext), /2: gamma\n3: gamma/);

    const globbed = await glob.execute({ pattern: '**/*.ts' }, dummyContext);
    assert.match(globbed, /src\/code\.ts/);
    const grepResult = await grep.execute({ pattern: 'hello\\s+世界' }, dummyContext);
    assert.match(grepResult, /notes\/b\.md:1:hello 世界/);
    assert.match(await grep.execute({ pattern: 'alpha|gamma' }, dummyContext), /notes\/a\.txt:1:alpha/);
    assert.equal(await glob.execute({ pattern: '**/*.none' }, dummyContext), '(no matches)');
    assert.equal(await grep.execute({ pattern: 'not-present-anywhere' }, dummyContext), '(no matches)');

    await assert.rejects(() => write.execute({ file_path: '../escape.txt', content: 'x' }, dummyContext), /超出 Agent 工作目录/);
    await assert.rejects(() => read.execute({ file_path: '../etc/passwd' }, dummyContext), /超出 Agent 工作目录/);
    await assert.rejects(() => read.execute({ file_path: 'notes/missing.txt' }, dummyContext), /not found/);

    const ok = await bash.execute({ description: 'Print greeting', command: 'printf hello' }, dummyContext);
    assert.match(ok, /hello/);
    assert.match(ok, /\[exit code: 0\]/);
    const failed = await bash.execute({ description: 'Exit with code three', command: 'echo oops >&2; exit 3' }, dummyContext);
    assert.match(failed, /\[stderr\]\noops/);
    assert.match(failed, /\[exit code: 3\]/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('DSH 风格文件工具：拒绝经符号链接读写工作区外文件', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'wxbridge-agent-links-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'wxbridge-agent-outside-'));
  try {
    const outsideFile = path.join(outside, 'secret.txt');
    writeFileSync(outsideFile, 'OUTSIDE_SECRET', 'utf8');
    symlinkSync(outsideFile, path.join(workspace, 'file-link.txt'));
    symlinkSync(outside, path.join(workspace, 'dir-link'));
    symlinkSync(path.join(outside, 'missing.txt'), path.join(workspace, 'dangling-link.txt'));
    const tools = new Map(createDshTools(workspace).map((tool) => [tool.name, tool]));
    const read = tools.get('read')!;
    const write = tools.get('write')!;
    const edit = tools.get('edit')!;
    const glob = tools.get('glob')!;
    const grep = tools.get('grep')!;
    const applyPatch = tools.get('apply_patch')!;

    await assert.rejects(() => read.execute({ file_path: 'file-link.txt' }, dummyContext), /符号链接/);
    await assert.rejects(() => write.execute({ file_path: 'file-link.txt', content: 'hacked' }, dummyContext), /符号链接/);
    await assert.rejects(() => write.execute({ file_path: 'dangling-link.txt', content: 'hacked' }, dummyContext), /符号链接/);
    await assert.rejects(() => edit.execute({ file_path: 'file-link.txt', old_string: 'OUTSIDE', new_string: 'X' }, dummyContext), /符号链接/);
    await assert.rejects(() => read.execute({ file_path: 'dir-link/secret.txt' }, dummyContext), /符号链接/);
    await assert.rejects(() => glob.execute({ pattern: '**/*', path: 'dir-link' }, dummyContext), /符号链接/);
    await assert.rejects(() => grep.execute({ pattern: 'OUTSIDE', path: 'dir-link' }, dummyContext), /符号链接/);
    const patch = ['*** Begin Patch', '*** Update File: file-link.txt', '@@', '-OUTSIDE_SECRET', '+CHANGED', '*** End Patch'].join('\n');
    await assert.rejects(() => applyPatch.execute({ input: patch }, dummyContext), /符号链接/);
    assert.equal(readFileSync(outsideFile, 'utf8'), 'OUTSIDE_SECRET');
    assert.equal(existsSync(path.join(outside, 'missing.txt')), false);
    await write.execute({ file_path: 'normal/nested.txt', content: 'ok' }, dummyContext);
    assert.equal(readFileSync(path.join(workspace, 'normal/nested.txt'), 'utf8'), 'ok');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('DSH 风格 web_fetch 抓取并提取 HTML 文本', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<html><body><h1>Hello</h1><script>bad()</script> World</body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const webFetch = createDshTools(tmpdir()).find((tool) => tool.name === 'web_fetch')!;
    const result = await webFetch.execute({ url: `http://127.0.0.1:${port}/` }, dummyContext);
    assert.match(result, /Hello/);
    assert.match(result, /World/);
    assert.equal(result.includes('bad()'), false);
    await assert.rejects(() => webFetch.execute({ url: 'file:///etc/passwd' }, dummyContext), /只支持 http\(s\)/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('DSH 风格 apply_patch：多文件 Add/Update/Delete/Move 与预检失败不落盘', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'wxbridge-agent-patch-'));
  try {
    mkdirSync(path.join(workspace, 'notes'), { recursive: true });
    writeFileSync(path.join(workspace, 'notes/edit.txt'), 'line1\nold\nline3\n', 'utf8');
    writeFileSync(path.join(workspace, 'notes/del.txt'), 'delete me\n', 'utf8');
    const applyPatch = new Map(createDshTools(workspace).map((tool) => [tool.name, tool])).get('apply_patch')!;
    assert.ok(applyPatch);
    const patch = [
      '*** Begin Patch',
      '*** Add File: added/one.txt',
      '+hello',
      '+world',
      '*** Update File: notes/edit.txt',
      '*** Move to: notes/moved.txt',
      '@@',
      ' line1',
      '-old',
      '+new',
      ' line3',
      '*** Delete File: notes/del.txt',
      '*** End Patch',
    ].join('\n');
    const result = await applyPatch.execute({ input: patch }, dummyContext);
    assert.match(result, /^Success\. Updated the following files:/);
    assert.equal(readFileSync(path.join(workspace, 'added/one.txt'), 'utf8'), 'hello\nworld\n');
    assert.equal(readFileSync(path.join(workspace, 'notes/moved.txt'), 'utf8'), 'line1\nnew\nline3\n');
    assert.equal(existsSync(path.join(workspace, 'notes/edit.txt')), false);
    assert.equal(existsSync(path.join(workspace, 'notes/del.txt')), false);

    // hunk 不匹配时任何文件都不应改变
    const bad = [
      '*** Begin Patch',
      '*** Add File: should-not-exist.txt',
      '+x',
      '*** Update File: added/one.txt',
      '@@',
      '-not-present',
      '+y',
      '*** End Patch',
    ].join('\n');
    await assert.rejects(() => applyPatch.execute({ input: bad }, dummyContext), /不匹配/);
    assert.equal(existsSync(path.join(workspace, 'should-not-exist.txt')), false);
    assert.equal(readFileSync(path.join(workspace, 'added/one.txt'), 'utf8'), 'hello\nworld\n');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('工具注册表：默认安全集合包含 DSH 文件/抓取与 wx-bridge 工具，all 才启用 bash', () => {
  const all = buildAgentTools('/tmp/workspace', {
    messages: {} as never,
    users: {} as never,
    social: {} as never,
    outbox: {} as never,
    config: { agentWorkspace: '/tmp/workspace', timezone: 'Asia/Shanghai' } as never,
    adapters: {} as never,
  });
  assert.deepEqual(
    all.map((tool) => tool.name).sort(),
    ['apply_patch', 'bash', 'edit', 'glob', 'grep', 'read', 'web_fetch', 'write', 'wx_contact_labels', 'wx_contacts', 'wx_download_favorites', 'wx_download_messages', 'wx_download_miniprogram', 'wx_download_moments', 'wx_download_sticker', 'wx_download_sticker_pack', 'wx_forward_message', 'wx_friend_requests', 'wx_get_avatar', 'wx_get_chat_info', 'wx_get_favorite_media', 'wx_get_group_members', 'wx_get_group_qr', 'wx_get_media', 'wx_get_messages', 'wx_get_moment_media', 'wx_get_moments_cover', 'wx_get_prepared_sticker_preview', 'wx_get_remark_image', 'wx_get_sticker_preview', 'wx_get_user_profile', 'wx_groups', 'wx_list_conversations', 'wx_list_stickers', 'wx_manage_calls', 'wx_manage_chats', 'wx_manage_favorites', 'wx_manage_media_jobs', 'wx_manage_message_downloads', 'wx_manage_messages', 'wx_manage_stickers', 'wx_moments', 'wx_native_protocol', 'wx_recall_message', 'wx_remember', 'wx_reply_message', 'wx_send_contact_card', 'wx_send_file', 'wx_send_group_note', 'wx_send_image', 'wx_send_link', 'wx_send_location', 'wx_send_media_batch', 'wx_send_message', 'wx_send_music', 'wx_send_pat', 'wx_send_sticker', 'wx_send_video', 'wx_send_voice', 'wx_set_chat_state', 'wx_set_moments_cover', 'wx_set_my_avatar', 'wx_social_capabilities', 'wx_update_profile'],
  );
  const groupsTool = all.find((tool) => tool.name === 'wx_groups')!;
  const groupActions = (groupsTool.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum;
  assert.ok(groupActions.includes('list'));
  assert.ok(groupActions.includes('members-list'));
  assert.ok(!groupActions.includes('search'), '群搜索应走 list/search 或 find，不能声明 Native API 不支持的独立 search 动作');
  const nativeTool = all.find((tool) => tool.name === 'wx_native_protocol')!;
  const nativeDomains = (nativeTool.parameters as { properties: { domain: { enum: string[] } } }).properties.domain.enum;
  assert.deepEqual(nativeDomains, ['me', 'favorites', 'transfers', 'miniprogram', 'messages', 'chats', 'stickers', 'calls', 'media-jobs', 'account-operations']);
  const defaults = selectAgentTools(all, []).map((tool) => tool.name);
  assert.equal(defaults.includes('bash'), false);
  assert.equal(defaults.includes('read'), true);
  assert.equal(defaults.includes('apply_patch'), true);
  assert.equal(defaults.includes('wx_remember'), true);
  assert.equal(defaults.includes('wx_send_image'), true);
  assert.equal(defaults.includes('wx_send_voice'), true);
  assert.equal(defaults.includes('wx_send_video'), true);
  assert.equal(defaults.includes('wx_get_media'), true);
  const allEnabled = selectAgentTools(all, ['all']).map((tool) => tool.name);
  assert.equal(allEnabled.includes('bash'), true);
  const chosen = selectAgentTools(all, ['read', 'wx_get_user_profile']).map((tool) => tool.name);
  assert.deepEqual(chosen.sort(), ['read', 'wx_get_user_profile']);
  const byName = new Map(all.map((tool) => [tool.name, tool]));
  const defs: AgentToolDefinition[] = all;
  assert.equal(defs.length, 64);
  assert.equal(byName.get('read')?.source, 'dsh-sdk');
  assert.equal(byName.get('wx_remember')?.source, 'wx-bridge');
});
