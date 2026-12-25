import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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

test('工具注册表：默认安全集合包含 DSH 文件/抓取与 wx-bridge 工具，all 才启用 bash', () => {
  const all = buildAgentTools('/tmp/workspace', {
    messages: {} as never,
    users: {} as never,
    outbox: {} as never,
  });
  assert.deepEqual(
    all.map((tool) => tool.name).sort(),
    ['bash', 'edit', 'glob', 'grep', 'read', 'web_fetch', 'write', 'wx_get_messages', 'wx_get_user_profile', 'wx_list_conversations', 'wx_remember', 'wx_send_message', 'wx_update_profile'],
  );
  const defaults = selectAgentTools(all, []).map((tool) => tool.name);
  assert.equal(defaults.includes('bash'), false);
  assert.equal(defaults.includes('read'), true);
  assert.equal(defaults.includes('wx_remember'), true);
  const allEnabled = selectAgentTools(all, ['all']).map((tool) => tool.name);
  assert.equal(allEnabled.includes('bash'), true);
  const chosen = selectAgentTools(all, ['read', 'wx_get_user_profile']).map((tool) => tool.name);
  assert.deepEqual(chosen.sort(), ['read', 'wx_get_user_profile']);
  const byName = new Map(all.map((tool) => [tool.name, tool]));
  const defs: AgentToolDefinition[] = all;
  assert.equal(defs.length, 13);
  assert.equal(byName.get('read')?.source, 'dsh-sdk');
  assert.equal(byName.get('wx_remember')?.source, 'wx-bridge');
});
