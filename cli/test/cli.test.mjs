import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CLI_REPO_ROOT, adminTokenFor, loadConfig, saveConfig, readSecret } from '../src/config.mjs';
import { formatMessageLine, formatUserLine, parseArgv } from '../src/commands.mjs';
import { parseJsonOutput, rotateActiveLogFile, rotateLogFile } from '../src/runtime.mjs';
import { httpJson } from '../src/http.mjs';
import { renderSystemdUnit } from '../src/systemd.mjs';
import { withCommandLock } from '../src/lock.mjs';
import { buildCoreEnv, ensureCore, logoutBeforeStop, rollbackStarted } from '../src/services.mjs';
import { StackSupervisor } from '../src/supervisor.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliBin = path.resolve(here, '..', 'bin', 'wx-bridge.mjs');

function tempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-cli-test-'));
  return {
    root,
    env: {
      WX_BRIDGE_CLI_CONFIG_DIR: path.join(root, 'config'),
      WX_BRIDGE_CLI_DATA_DIR: path.join(root, 'data'),
      WX_BRIDGE_CLI_STATE_DIR: path.join(root, 'state'),
    },
  };
}

test('parseArgv：命令、位置参数、布尔开关与带值选项', () => {
  const { positionals, flags } = parseArgv([
    'send',
    'filehelper',
    'hello',
    'world',
    '--no-wait',
    '--timeout',
    '5',
    '--idempotency-key=abc',
  ]);
  assert.deepEqual(positionals, ['send', 'filehelper', 'hello', 'world']);
  assert.equal(flags['no-wait'], true);
  assert.equal(flags.timeout, '5');
  assert.equal(flags['idempotency-key'], 'abc');
});

test('parseJsonOutput：忽略尾部回执提示行', () => {
  const value = parseJsonOutput('{"id":"m1","state":"accepted"}\nSubmission receipt: /tmp/x\n');
  assert.equal(value.id, 'm1');
  assert.equal(value.state, 'accepted');
});

test('formatMessageLine：wxid 与会话 ID 为主标识，昵称仅作括号辅助显示', () => {
  const line = formatMessageLine({
    createdAt: 1798169005000,
    direction: 'in',
    conversationType: 'group',
    conversationId: '123@chatroom',
    conversationName: '测试群',
    senderId: 'wxid_member_a',
    senderName: '阿明',
    isSelf: false,
    kind: 'text',
    content: '大家好',
  });
  assert.match(line, /123@chatroom（测试群）/);
  assert.match(line, /wxid_member_a（阿明）/);
  assert.match(line, /\[text\]/);
  assert.match(line, /大家好/);
  const oldGroup = formatMessageLine({
    createdAt: 1798169005000,
    direction: 'in',
    conversationId: '123@chatroom',
    conversationName: '123@chatroom',
    senderId: 'wxid_member_a',
    senderName: '阿明',
    kind: 'text',
    content: '同样能区分',
  });
  assert.match(oldGroup, /123@chatroom  wxid_member_a（阿明）/);
});

test('formatUserLine：wxid 主显示，昵称/消息数/最近时间为辅', () => {
  const line = formatUserLine({
    wxid: 'wxid_member_a',
    nickname: '阿明',
    isSelf: false,
    messageCount: 3,
    lastMessageAt: 1798169005000,
  });
  assert.match(line, /^wxid_member_a {2}阿明 {2}messages=3 {2}last=/);
  const self = formatUserLine({
    wxid: 'wxid_self',
    nickname: null,
    isSelf: true,
    messageCount: 1,
    lastSeenAt: 1798169005000,
    lastMessageAt: null,
  });
  assert.match(self, /^wxid_self \[self\] {2}- {2}messages=1/);
});

test('loadConfig：在私有目录创建配置和 600 secret，重复加载保持原值', () => {
  const { env, root } = tempEnv();
  const first = loadConfig({ env, home: root, create: true });
  assert.equal(fs.existsSync(first.paths.configFile), true);
  assert.equal(fs.statSync(first.paths.configFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(first.config.agent.tokenFile).mode & 0o777, 0o600);
  assert.ok(first.secrets.agentToken.startsWith('aw_'));
  assert.ok(first.secrets.adminToken.startsWith('br_'));
  assert.ok(first.secrets.onebotToken.startsWith('ob_'));
  assert.deepEqual(Object.keys(first.secrets).sort(), ['adminToken', 'agentToken', 'onebotToken']);
  assert.equal(fs.existsSync(path.join(first.paths.secretsDir, 'native-api.key')), false);
  assert.equal(first.config.wxBin, path.join(first.paths.dataDir, 'native-core', 'wx'));
  assert.deepEqual(first.config.nativeApi, { cursorFile: path.join(first.paths.nativeDataDir, 'native-api-cursor') });
  const second = loadConfig({ env, home: root, create: true });
  assert.equal(second.secrets.agentToken, first.secrets.agentToken);
  assert.equal(second.secrets.adminToken, first.secrets.adminToken);
  assert.equal(second.secrets.onebotToken, first.secrets.onebotToken);
});

function startFakeCore(config, adminToken, options = {}) {
  const calls = [];
  let nextAccountId = 1;
  const accounts = new Map();
  const seedAccounts = options.accounts !== undefined
    ? options.accounts
    : [{
        id: 'acc_test',
        name: '测试账号',
        adapter: 'native-api',
        adapterConfig: {},
        status: 'online',
        connected: true,
      }];
  for (const account of seedAccounts) accounts.set(account.id, { ...account });
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString();
      let body = null;
      try {
        body = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        body = null;
      }
      calls.push({ method: request.method, url: request.url, headers: request.headers, body });
      const send = (status, payload) => {
        const text = JSON.stringify(payload);
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(text);
      };
      if (request.method === 'GET' && request.url === '/healthz') {
        send(200, { ok: true });
        return;
      }
      if (request.method === 'GET' && request.url === '/readyz') {
        if (options.ready === false) {
          send(503, { ok: false, ready: false, name: 'wx-bridge', version: '0.1.0', checks: { database: true, scheduler: false } });
        } else {
          send(200, { ok: true, ready: true, name: 'wx-bridge', version: '0.1.0', checks: { database: true, scheduler: true } });
        }
        return;
      }
      if (request.headers.authorization !== `Bearer ${adminToken}`) {
        send(401, { error: { code: 'unauthorized', message: 'bad token' } });
        return;
      }
      if (request.method === 'GET' && request.url === '/api/accounts') {
        send(200, { accounts: [...accounts.values()] });
        return;
      }
      if (request.method === 'POST' && request.url === '/api/accounts') {
        const id = `acc_new_${nextAccountId++}`;
        const account = {
          id,
          name: body?.name || null,
          adapter: body?.adapter || null,
          adapterConfig: body?.adapterConfig || {},
          profile: body?.profile || null,
          warmupStartedAt: body?.warmupStartedAt ?? null,
          status: 'online',
          connected: true,
          wxid: null,
        };
        accounts.set(id, account);
        send(201, { account });
        return;
      }
      if (request.method === 'GET' && request.url.startsWith('/api/accounts/')) {
        const id = decodeURIComponent(request.url.slice('/api/accounts/'.length));
        const account = accounts.get(id);
        if (!account) {
          send(404, { error: { code: 'not_found', message: 'account not found' } });
          return;
        }
        send(200, { account });
        return;
      }
      if (request.method === 'PATCH' && request.url.startsWith('/api/accounts/')) {
        const id = decodeURIComponent(request.url.slice('/api/accounts/'.length));
        const existing = accounts.get(id);
        if (!existing) {
          send(404, { error: { code: 'not_found', message: 'account not found' } });
          return;
        }
        const updated = {
          ...existing,
          ...(body?.name !== undefined ? { name: body.name } : {}),
          ...(body?.adapterConfig !== undefined ? { adapterConfig: body.adapterConfig } : {}),
          ...(body?.profile !== undefined ? { profile: body.profile } : {}),
          ...(body?.warmupStartedAt !== undefined ? { warmupStartedAt: body.warmupStartedAt } : {}),
          status: 'online',
          connected: true,
        };
        accounts.set(id, updated);
        send(200, { account: updated });
        return;
      }
      if (request.method === 'POST' && request.url === '/api/media') {
        const bytes = Buffer.from(String(body?.contentBase64 || ''), 'base64');
        send(201, { media: { mediaPath: `/remote/media/uploads/${body?.fileName}`, name: body?.fileName, size: bytes.length, sha256: 'test-sha256' } });
        return;
      }
      if (request.method === 'POST' && request.url === '/api/v1/messages') {
        send(202, { outbox: { id: 'out_test', status: 'pending', decision: null, reason: null, attempts: 0 } });
        return;
      }
      if (request.method === 'GET' && request.url === '/api/users/wxid_friend/profile') {
        send(200, {
          profile: {
            wxid: 'wxid_friend',
            nickname: '阿明',
            isSelf: false,
            messageCount: 3,
            firstSeenAt: 1798169000000,
            lastSeenAt: 1798169005000,
            lastMessageAt: 1798169005000,
            note: '备注',
            tags: ['朋友'],
            profile: {},
            memories: [],
          },
        });
        return;
      }
      if (request.method === 'POST' && request.url === '/api/users/wxid_friend/memories') {
        send(201, {
          memory: {
            id: 'mem_test',
            wxid: 'wxid_friend',
            key: body?.key ?? null,
            content: body?.content,
            source: body?.source,
          },
        });
        return;
      }
      if (request.method === 'GET' && request.url === '/api/agent/tools') {
        send(200, {
          enabled: true,
          configured: true,
          provider: { name: 'mock', model: 'mock-model', baseUrl: null },
          tools: [{ name: 'read', description: 'Read a file', source: 'dsh-sdk' }],
        });
        return;
      }
      if (request.method === 'POST' && request.url === '/api/agent/chat') {
        send(200, {
          result: {
            runId: 'arun_test',
            sessionId: 'asess_test',
            reply: `收到：${body?.text}`,
            steps: 1,
            toolCalls: [],
          },
        });
        return;
      }
      if (request.method === 'GET' && request.url.startsWith('/api/agent/runs?')) {
        send(200, {
          runs: [
            {
              id: 'arun_test',
              sessionId: 'asess_test',
              accountId: 'acc_test',
              conversationId: 'wxid_friend',
              conversationType: 'private',
              senderId: 'wxid_friend',
              senderName: '朋友',
              input: '你好',
              deliver: false,
              messageId: null,
              status: 'completed',
              reply: '收到：你好',
              error: null,
              outboxId: null,
              deliveryError: null,
              steps: 1,
              createdAt: 1798178333957,
              startedAt: 1798178333957,
              finishedAt: 1798178333958,
            },
          ],
        });
        return;
      }
      if (request.method === 'GET' && request.url === '/api/v1/outbox/out_test') {
        send(200, { outbox: { id: 'out_test', status: 'sent', decision: 'send', reason: 'proactive', attempts: 1 } });
        return;
      }
      send(404, { error: { code: 'not_found', message: 'not found' } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, calls }));
  });
}

function runCliAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliBin, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.on('error', (error) => resolve({ status: null, stdout, stderr: error.message }));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function startFakeAgent() {
  const calls = [];
  const server = http.createServer((request, response) => {
    calls.push({ method: request.method, url: request.url });
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not found' }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, calls }));
  });
}

function writeFakeWx(root) {
  const fakeWx = path.join(root, 'fake-wx.mjs');
  fs.writeFileSync(fakeWx, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2).filter((arg) => arg !== "--json");',
    'if (args[0] === "accounts" && args[1] === "list") {',
    '  console.log(JSON.stringify({ items: [{ id: "wx_primary", alias: "wxbridge" }] }));',
    '  process.exit(0);',
    '}',
    'if (args[0] === "auth" && args[1] === "status") {',
    '  console.log(JSON.stringify({ authenticated: true, connection: "online", ownUsername: "tester" }));',
    '  process.exit(0);',
    '}',
    'process.exit(2);',
    '',
  ].join('\n'), { mode: 0o755 });
  return fakeWx;
}

async function withFakeBridgeStack(accounts, run) {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fakeCore = await startFakeCore(loaded.config, loaded.secrets.adminToken, { accounts });
  const fakeAgent = await startFakeAgent();
  const fakeWx = writeFakeWx(root);
  loaded.config.core.url = `http://127.0.0.1:${fakeCore.port}`;
  loaded.config.core.port = fakeCore.port;
  saveConfig(loaded.config, loaded.paths);
  const runEnv = {
    ...process.env,
    ...env,
    WX_BRIDGE_AGENT_PORT: String(fakeAgent.port),
    WX_BRIDGE_WX_BIN: fakeWx,
  };
  try {
    return await run({ env: runEnv, loaded, fakeCore, fakeAgent });
  } finally {
    await new Promise((resolve) => fakeCore.server.close(resolve));
    await new Promise((resolve) => fakeAgent.server.close(resolve));
  }
}

test('buildCoreEnv：核心按账号内嵌 Native Worker，不再注入独立 Native API 环境变量', () => {
  const { env, root } = tempEnv();
  const { config, secrets } = loadConfig({ env, home: root, create: true });
  config.agent.account = 'main-account';
  const built = buildCoreEnv(config, {
    ...env,
    WX_BRIDGE_PYTHON: '/opt/python3',
    WX_BRIDGE_ONEBOT_TOKEN: 'onebot-token-1234',
  });
  assert.equal(built.WX_BRIDGE_PORT, String(config.core.port));
  assert.equal(built.WX_BRIDGE_HOST, config.core.host);
  assert.equal(built.WX_BRIDGE_DATA_DIR, config.core.dataDir);
  assert.equal(built.WX_BRIDGE_ADMIN_TOKEN, secrets.adminToken);
  assert.equal(built.WX_BRIDGE_LOCAL_NATIVE_WORKER_SCRIPT, path.join(CLI_REPO_ROOT, 'server', 'native-worker', 'worker.py'));
  assert.equal(built.WX_BRIDGE_LOCAL_NATIVE_ACCOUNT, 'main-account');
  assert.equal(built.WX_BRIDGE_LOCAL_NATIVE_CURSOR_FILE, config.nativeApi.cursorFile);
  assert.equal(built.WX_BRIDGE_LOCAL_WX_BIN, config.wxBin);
  assert.equal(built.WX_BRIDGE_LOCAL_AGENT_URL, config.agent.url);
  assert.equal(built.WX_BRIDGE_LOCAL_AGENT_TOKEN_FILE, config.agent.tokenFile);
  assert.equal(built.WX_BRIDGE_LOCAL_PYTHON, '/opt/python3');
  assert.equal(built.WX_BRIDGE_CLI_ENTRY, path.join(CLI_REPO_ROOT, 'cli', 'bin', 'wx-bridge.mjs'));
  for (const key of Object.keys(built)) {
    assert.equal(/^WX_BRIDGE_LOCAL_(NATIVE_API|SIDECAR)_/.test(key), false, `不应注入旧环境变量 ${key}`);
  }
});

test('CLI login：以 Worker 模式创建 native-api 主账号且不生成旧 Native API 密钥', async () => {
  await withFakeBridgeStack([], async ({ env, loaded, fakeCore }) => {
    const result = await runCliAsync(['login'], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /登录完成/);
    assert.match(result.stdout, /Native Worker：由核心按账号内嵌运行/);
    assert.equal(result.stdout.includes('Native API'), false);
    const post = fakeCore.calls.find((call) => call.method === 'POST' && call.url === '/api/accounts');
    assert.ok(post);
    assert.equal(post.body.name, 'wx-bridge');
    assert.equal(post.body.adapter, 'native-api');
    assert.deepEqual(post.body.adapterConfig, {});
    assert.equal(typeof post.body.warmupStartedAt, 'number');
    assert.equal(fs.existsSync(path.join(loaded.paths.secretsDir, 'native-api.key')), false);
    assert.equal(
      fakeCore.calls.some((call) => call.method === 'GET' && call.url === '/api/accounts/acc_new_1'),
      true,
    );
  });
});

test('CLI login：将旧版独立 HTTP Native API 账号迁移为核心内嵌 Worker 账号', async () => {
  await withFakeBridgeStack([
    {
      id: 'acc_legacy',
      name: 'wx-bridge',
      adapter: 'native-api',
      adapterConfig: { baseUrl: 'http://127.0.0.1:18991', apiKey: 'na_legacy' },
      status: 'offline',
      connected: false,
    },
  ], async ({ env, loaded, fakeCore }) => {
    const result = await runCliAsync(['login'], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stdout.includes('Native API'), false);
    assert.equal(fakeCore.calls.some((call) => call.method === 'POST' && call.url === '/api/accounts'), false);
    const patch = fakeCore.calls.find((call) => call.method === 'PATCH' && call.url === '/api/accounts/acc_legacy');
    assert.ok(patch);
    assert.deepEqual(patch.body, { adapterConfig: {} });
    assert.equal(JSON.stringify(fakeCore.calls).includes('na_legacy'), false);
    assert.equal(fs.existsSync(path.join(loaded.paths.secretsDir, 'native-api.key')), false);
  });
});

test('CLI up：复用在线会话，仅启动并展示 agent/core 两层（Worker 核心内嵌）', async () => {
  await withFakeBridgeStack([], async ({ env, fakeCore }) => {
    const result = await runCliAsync(['up'], env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /核心服务\s+在线/);
    assert.match(result.stdout, /原生协议\s+在线/);
    assert.match(result.stdout, /Native Worker\s+在线（核心内嵌）/);
    assert.equal(result.stdout.includes('Native API'), false);
    const post = fakeCore.calls.find((call) => call.method === 'POST' && call.url === '/api/accounts');
    assert.ok(post);
    assert.deepEqual(post.body.adapterConfig, {});
  });
});

test('CLI send：经管理 API 入队并轮询到 sent，透传 idempotency key 与文本', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fake = await startFakeCore(loaded.config, loaded.secrets.adminToken);
  loaded.config.core.url = `http://127.0.0.1:${fake.port}`;
  loaded.config.core.port = fake.port;
  saveConfig(loaded.config, loaded.paths);
  try {
    const result = await runCliAsync(
      ['send', 'filehelper', 'hello', '--timeout', '5', '--idempotency-key', 'cli-test-key'],
      { ...process.env, ...env },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /已入队：out_test/);
    assert.match(result.stdout, /状态：sent/);
    const post = fake.calls.find((call) => call.method === 'POST');
    assert.ok(post, 'should POST /api/v1/messages');
    assert.equal(post.headers['idempotency-key'], 'cli-test-key');
    assert.deepEqual(post.body, { accountId: 'acc_test', conversationId: 'filehelper', text: 'hello' });
    assert.equal(readSecret(loaded.config.core.adminTokenFile), loaded.secrets.adminToken);
    const jsonOnly = await runCliAsync(['send', 'filehelper', 'hello', '--json', '--no-wait'], { ...process.env, ...env });
    assert.equal(jsonOnly.status, 0, jsonOnly.stderr || jsonOnly.stdout);
    assert.equal(JSON.parse(jsonOnly.stdout).outbox.id, 'out_test');
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});

test('CLI help/version 可离线运行', () => {
  const { env, root } = tempEnv();
  const envWithTemp = { ...process.env, ...env };
  const help = spawnSync(process.execPath, [cliBin, 'help'], { env: envWithTemp, encoding: 'utf8', timeout: 10000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /wx-bridge CLI/);
  assert.match(help.stdout, /login/);
  assert.match(help.stdout, /logs \[agent\|core\]/);
  assert.equal(help.stdout.includes('Native API'), false);
  const version = spawnSync(process.execPath, [cliBin, 'version'], { env: envWithTemp, encoding: 'utf8', timeout: 10000 });
  assert.equal(version.status, 0);
  assert.match(version.stdout, /wx-bridge 0\.1\.0/);
});

test('CLI logs：默认与旧 native-api 别名读取 core 日志，agent 日志保持独立', () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  fs.writeFileSync(loaded.config.core.logFile, 'core-line-1\ncore-line-2\n');
  fs.writeFileSync(loaded.config.agent.logFile, 'agent-line-1\n');
  for (const args of [['logs'], ['logs', 'core'], ['logs', 'native-api'], ['logs', 'native-worker']]) {
    const result = spawnSync(process.execPath, [cliBin, ...args], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /core-line-2/);
    assert.equal(result.stdout.includes('agent-line'), false);
  }
  const agent = spawnSync(process.execPath, [cliBin, 'logs', 'agent'], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(agent.status, 0, agent.stderr || agent.stdout);
  assert.match(agent.stdout, /agent-line-1/);
  assert.equal(agent.stdout.includes('core-line'), false);
  const unknown = spawnSync(process.execPath, [cliBin, 'logs', 'worker'], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /未知日志服务/);
  assert.match(unknown.stderr, /agent \/ core/);
});

test('CLI db path 在未启动核心时也能显示自有 SQLite 路径', () => {
  const { env, root } = tempEnv();
  const result = spawnSync(process.execPath, [cliBin, 'db', 'path'], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), `${env.WX_BRIDGE_CLI_DATA_DIR}/core/wx-bridge.sqlite`);
});

test('CLI users：profile 展示 wxid 主身份，remember 走管理 API 写入 cli 来源记忆', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fake = await startFakeCore(loaded.config, loaded.secrets.adminToken);
  loaded.config.core.url = `http://127.0.0.1:${fake.port}`;
  loaded.config.core.port = fake.port;
  saveConfig(loaded.config, loaded.paths);
  try {
    const profile = await runCliAsync(['users', 'profile', 'wxid_friend', '--json'], { ...process.env, ...env });
    assert.equal(profile.status, 0, profile.stderr || profile.stdout);
    assert.equal(JSON.parse(profile.stdout).wxid, 'wxid_friend');
    const remember = await runCliAsync(
      ['users', 'remember', 'wxid_friend', '--key', 'drink', '美式'],
      { ...process.env, ...env },
    );
    assert.equal(remember.status, 0, remember.stderr || remember.stdout);
    assert.match(remember.stdout, /已保存记忆：mem_test（drink）/);
    const post = fake.calls.find((call) => call.method === 'POST' && call.url === '/api/users/wxid_friend/memories');
    assert.ok(post);
    assert.deepEqual(post.body, { content: '美式', source: 'cli', key: 'drink' });
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});

test('CLI onebot：离线输出 OneBot v11 地址与独立 access token', () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  saveConfig(loaded.config, loaded.paths);
  const result = spawnSync(process.execPath, [cliBin, 'onebot', '--json'], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const info = JSON.parse(result.stdout);
  assert.equal(info.enabled, true);
  assert.match(info.httpApi, /\/onebot\/v11$/);
  assert.match(info.forwardWs, /^ws:\/\/.+\/onebot\/v11\/ws$/);
  assert.match(info.accessToken, /^ob_/);
  assert.equal(info.tokenFile, `${env.WX_BRIDGE_CLI_CONFIG_DIR}/secrets/onebot.token`);
});

test('CLI agent：status 与 chat（--send）调用服务端 Agent API', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fake = await startFakeCore(loaded.config, loaded.secrets.adminToken);
  loaded.config.core.url = `http://127.0.0.1:${fake.port}`;
  loaded.config.core.port = fake.port;
  saveConfig(loaded.config, loaded.paths);
  try {
    const status = await runCliAsync(['agent', 'status', '--json'], { ...process.env, ...env });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.equal(JSON.parse(status.stdout).provider.name, 'mock');
    const chat = await runCliAsync(
      ['agent', 'chat', 'wxid_friend', '你好', '--send', '--json'],
      { ...process.env, ...env },
    );
    assert.equal(chat.status, 0, chat.stderr || chat.stdout);
    const result = JSON.parse(chat.stdout);
    assert.equal(result.reply, '收到：你好');
    const call = fake.calls.find((entry) => entry.method === 'POST' && entry.url === '/api/agent/chat');
    assert.ok(call);
    assert.deepEqual(call.body, { conversationId: 'wxid_friend', text: '你好', deliver: true });
    const runs = await runCliAsync(['agent', 'runs', '--account', 'acc_test', '--limit', '5', '--json'], {
      ...process.env,
      ...env,
    });
    assert.equal(runs.status, 0, runs.stderr || runs.stdout);
    assert.equal(JSON.parse(runs.stdout)[0].id, 'arun_test');
    const runsCall = fake.calls.find((entry) => entry.url.startsWith('/api/agent/runs?'));
    assert.ok(runsCall);
    assert.match(runsCall.url, /accountId=acc_test/);
    assert.match(runsCall.url, /limit=5/);
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});

test('CLI send --image：复制到私有媒体目录并以 kind/mediaPath 入队', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fake = await startFakeCore(loaded.config, loaded.secrets.adminToken);
  loaded.config.core.url = `http://127.0.0.1:${fake.port}`;
  loaded.config.core.port = fake.port;
  saveConfig(loaded.config, loaded.paths);
  const source = path.join(root, 'photo.png');
  fs.writeFileSync(source, Buffer.from('cli-image-bytes'));
  try {
    const result = await runCliAsync(
      ['send', 'wxid_media', '--image', source, '--text', '图片说明', '--json'],
      { ...process.env, ...env },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const call = fake.calls.find((entry) => entry.method === 'POST' && entry.url === '/api/v1/messages');
    assert.ok(call);
    assert.equal(call.body.kind, 'image');
    assert.equal(call.body.text, '图片说明');
    assert.equal(call.body.conversationId, 'wxid_media');
    assert.ok(call.body.mediaPath.startsWith(path.join(loaded.config.core.dataDir, 'media') + path.sep));
    assert.equal(fs.readFileSync(call.body.mediaPath, 'utf8'), 'cli-image-bytes');
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});

test('CLI send --voice / --video：复制到私有媒体目录并以对应 kind 入队', async () => {
  for (const [flag, kind, filename] of [['--voice', 'voice', 'sample.silk'], ['--video', 'video', 'clip.mp4']]) {
    const { env, root } = tempEnv();
    const loaded = loadConfig({ env, home: root, create: true });
    const fake = await startFakeCore(loaded.config, loaded.secrets.adminToken);
    loaded.config.core.url = `http://127.0.0.1:${fake.port}`;
    loaded.config.core.port = fake.port;
    saveConfig(loaded.config, loaded.paths);
    const source = path.join(root, filename);
    fs.writeFileSync(source, Buffer.from(`${kind}-cli-bytes`));
    try {
      const result = await runCliAsync(
        ['send', 'wxid_media', flag, source, '--text', '媒体说明', '--json'],
        { ...process.env, ...env },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const call = fake.calls.find((entry) => entry.method === 'POST' && entry.url === '/api/v1/messages');
      assert.ok(call);
      assert.equal(call.body.kind, kind);
      assert.equal(call.body.text, '媒体说明');
      assert.ok(call.body.mediaPath.startsWith(path.join(loaded.config.core.dataDir, 'media') + path.sep));
      assert.equal(fs.readFileSync(call.body.mediaPath, 'utf8'), `${kind}-cli-bytes`);
    } finally {
      await new Promise((resolve) => fake.server.close(resolve));
    }
  }
});


test('loadConfig：服务端标准 WX_BRIDGE_* 环境变量覆盖核心 host/port/dataDir，adminTokenFor 优先环境令牌', () => {
  const { env, root } = tempEnv();
  const first = loadConfig({ env, home: root, create: true });
  const token = 'server-admin-token-123456';
  const serverEnv = {
    ...env,
    WX_BRIDGE_HOST: '0.0.0.0',
    WX_BRIDGE_PORT: '9876',
    WX_BRIDGE_DATA_DIR: 'server-data',
    WX_BRIDGE_ADMIN_TOKEN: token,
  };
  const second = loadConfig({ env: serverEnv, home: root, create: true });
  assert.equal(second.config.core.host, '0.0.0.0');
  assert.equal(second.config.core.port, 9876);
  assert.equal(second.config.core.url, 'http://127.0.0.1:9876');
  assert.equal(second.config.core.dataDir, path.resolve(CLI_REPO_ROOT, 'server-data'));
  assert.equal(adminTokenFor(second.config, serverEnv), token);
  assert.equal(adminTokenFor(second.config, env), first.secrets.adminToken);
  // 环境变量覆盖只在内存生效；不能把令牌/临时 host 写回配置
  const saved = JSON.parse(fs.readFileSync(second.paths.configFile, 'utf8'));
  assert.equal(saved.core.port, 8789);
  assert.equal(saved.core.host, '127.0.0.1');
  assert.equal(JSON.stringify(saved).includes(token), false);

  const specific = loadConfig({ env: { ...serverEnv, WX_BRIDGE_CORE_PORT: '9888' }, home: root, create: false });
  assert.equal(specific.config.core.port, 9888);
  assert.equal(specific.config.core.url, 'http://127.0.0.1:9888');
  assert.throws(() => loadConfig({ env: { ...env, WX_BRIDGE_PORT: 'bad' }, home: root, create: false }), /WX_BRIDGE_PORT/);
  assert.throws(() => loadConfig({ env: { ...env, WX_BRIDGE_ADMIN_TOKEN: 'short' }, home: root, create: false }), /至少需要 16/);

  // 即使运行时调用 saveConfig（如 ensureAgentSlot 写入 account），临时环境覆盖也不能被固化，同时保留真实的运行时字段修改。
  second.config.agent.account = 'runtime-account';
  saveConfig(second.config, second.paths);
  const resaved = JSON.parse(fs.readFileSync(second.paths.configFile, 'utf8'));
  assert.equal(resaved.core.host, '127.0.0.1');
  assert.equal(resaved.core.port, 8789);
  assert.equal(resaved.core.url, 'http://127.0.0.1:8789');
  assert.equal(resaved.core.dataDir, second.paths.coreDataDir);
  assert.equal(resaved.agent.account, 'runtime-account');
  assert.equal(JSON.stringify(resaved).includes(token), false);
});

test('CLI status --json：输出可供服务端监控解析的结构化状态', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fake = await startFakeCore(loaded.config, loaded.secrets.adminToken);
  loaded.config.core.url = `http://127.0.0.1:${fake.port}`;
  loaded.config.core.port = fake.port;
  saveConfig(loaded.config, loaded.paths);
  try {
    const result = await runCliAsync(['status', '--json'], { ...process.env, ...env });
    const json = JSON.parse(result.stdout);
    assert.equal(result.status, json.ok ? 0 : 1);
    assert.equal(json.mode, 'local');
    assert.equal(json.core.ok, true);
    assert.equal(json.core.ready, true);
    assert.equal(json.core.checks.scheduler, true);
    assert.equal(json.account.name, '测试账号');
    assert.equal(json.account.online, true);
    assert.equal(json.onebot.enabled, true);
    assert.match(json.onebot.httpApi, /\/onebot\/v11$/);
    assert.equal(typeof json.native.ok, 'boolean');
    assert.deepEqual(json.nativeApi, { ok: true });
    assert.equal(result.stderr, '');
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});

test('CLI doctor --json：服务器部署自检包含运行时/原生内核/目录/端口/鉴权项', async () => {
  const { env, root } = tempEnv();
  const corePort = await freePort();
  const agentPort = await freePort();
  const loginPort = await freePort();
  const wxBin = path.join(root, 'fake-wx');
  fs.writeFileSync(wxBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const doctorEnv = {
    ...process.env,
    ...env,
    WX_BRIDGE_CORE_PORT: String(corePort),
    WX_BRIDGE_AGENT_PORT: String(agentPort),
    WX_BRIDGE_LOGIN_PORT: String(loginPort),
    WX_BRIDGE_WX_BIN: wxBin,
    WX_BRIDGE_ADMIN_PASSWORD: 'server-test-password',
  };
  const result = await runCliAsync(['doctor', '--json'], doctorEnv);
  const json = JSON.parse(result.stdout);
  assert.equal(result.status, json.ok ? 0 : 1);
  assert.equal(result.stderr, '');
  assert.equal(typeof json.version, 'string');
  assert.equal(json.summary.pass + json.summary.warn + json.summary.fail, json.checks.length);
  const ids = new Set(json.checks.map((check) => check.id));
  for (const id of ['runtime.node', 'build.server', 'native.wx', 'native.worker', 'native.python', 'paths.config', 'server.bind', 'service.core', 'port.login', 'core.auth', 'core.lock']) {
    assert.ok(ids.has(id), `doctor 缺少检查项 ${id}`);
  }
  const native = json.checks.find((check) => check.id === 'native.wx');
  assert.equal(native.status, 'pass', native.detail);
  const worker = json.checks.find((check) => check.id === 'native.worker');
  assert.equal(worker.status, 'pass', worker.detail);
  assert.equal(worker.detail, path.join(CLI_REPO_ROOT, 'server', 'native-worker', 'worker.py'));
  for (const legacyId of ['native.api', 'bind.native-api', 'service.native-api']) {
    assert.equal(ids.has(legacyId), false, `doctor 不应再检查 ${legacyId}`);
  }
  assert.equal(json.checks.some((check) => check.detail.includes('18991')), false);
  assert.equal(json.checks.find((check) => check.id === 'service.core').status, 'pass');
});


test('rotateLogFile：服务端日志超过阈值时保留最近 2 份并重新写入空日志', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-log-rotate-'));
  try {
    const logFile = path.join(root, 'core.log');
    fs.writeFileSync(logFile, 'a'.repeat(120));
    assert.equal(rotateLogFile(logFile, { maxBytes: 100, backups: 2 }), true);
    assert.equal(fs.existsSync(logFile), false);
    assert.equal(fs.readFileSync(`${logFile}.1`, 'utf8').length, 120);
    fs.writeFileSync(logFile, 'b'.repeat(120));
    assert.equal(rotateLogFile(logFile, { maxBytes: 100, backups: 2 }), true);
    assert.equal(fs.readFileSync(`${logFile}.1`, 'utf8').startsWith('bbbb'), true);
    assert.equal(fs.readFileSync(`${logFile}.2`, 'utf8').startsWith('aaaa'), true);
    fs.writeFileSync(logFile, 'c'.repeat(120));
    assert.equal(rotateLogFile(logFile, { maxBytes: 100, backups: 2 }), true);
    assert.equal(fs.readFileSync(`${logFile}.1`, 'utf8').startsWith('cccc'), true);
    assert.equal(fs.readFileSync(`${logFile}.2`, 'utf8').startsWith('bbbb'), true);
    fs.writeFileSync(logFile, 'small');
    assert.equal(rotateLogFile(logFile, { maxBytes: 100, backups: 2 }), false);
    assert.equal(fs.readFileSync(logFile, 'utf8'), 'small');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('loadConfig：旧版/缺失字段配置自动补全，非法端口拒绝', () => {
  const { env, root } = tempEnv();
  const first = loadConfig({ env, home: root, create: true });
  const partial = {
    core: { port: 9010, host: '127.0.0.1' },
    agent: { port: 19010 },
    onebot: { enabled: false },
  };
  fs.writeFileSync(first.paths.configFile, JSON.stringify(partial));
  const loaded = loadConfig({ env, home: root, create: true });
  assert.equal(loaded.config.core.port, 9010);
  assert.equal(loaded.config.core.url, 'http://127.0.0.1:9010');
  assert.equal(loaded.config.agent.port, 19010);
  assert.equal(loaded.config.agent.url, 'http://127.0.0.1:19010');
  assert.deepEqual(loaded.config.nativeApi, { cursorFile: path.join(loaded.paths.nativeDataDir, 'native-api-cursor') });
  assert.equal(loaded.config.login.port, 18992);
  assert.equal(loaded.config.onebot.enabled, false);
  assert.equal(loaded.config.account.name, 'wx-bridge');
  assert.ok(fs.existsSync(loaded.config.core.adminTokenFile));
  assert.equal('paths' in JSON.parse(fs.readFileSync(loaded.paths.configFile, 'utf8')), false);

  fs.writeFileSync(first.paths.configFile, JSON.stringify({ ...partial, core: { port: 70000 } }));
  assert.throws(() => loadConfig({ env, home: root, create: false }), /WX_BRIDGE_CORE_PORT/);
  fs.writeFileSync(first.paths.configFile, JSON.stringify([]));
  assert.throws(() => loadConfig({ env, home: root, create: false }), /根节点必须是 JSON 对象/);

  // 旧版 nativeApi / sidecar 配置段仅迁移 cursorFile，旧 host/port/url/apiKeyFile/pidFile/logFile 不再保留或写回。
  fs.writeFileSync(first.paths.configFile, JSON.stringify({
    nativeApi: {
      host: '127.0.0.1',
      port: 19291,
      url: 'http://127.0.0.1:19291',
      apiKeyFile: '/tmp/native-api.key',
      pidFile: '/tmp/native-api.pid',
      logFile: '/tmp/native-api.log',
      cursorFile: '/tmp/native-api-cursor',
    },
  }));
  const legacy = loadConfig({ env, home: root, create: false });
  assert.deepEqual(legacy.config.nativeApi, { cursorFile: '/tmp/native-api-cursor' });
  saveConfig(legacy.config, legacy.paths);
  let written = JSON.parse(fs.readFileSync(first.paths.configFile, 'utf8'));
  assert.deepEqual(written.nativeApi, { cursorFile: '/tmp/native-api-cursor' });
  assert.equal('sidecar' in written, false);

  fs.writeFileSync(first.paths.configFile, JSON.stringify({
    sidecar: { host: '127.0.0.1', port: 19391, url: 'http://127.0.0.1:19391', cursorFile: '/tmp/sidecar-cursor' },
  }));
  const legacySidecar = loadConfig({ env, home: root, create: false });
  assert.deepEqual(legacySidecar.config.nativeApi, { cursorFile: '/tmp/sidecar-cursor' });
  assert.equal('sidecar' in legacySidecar.config, false);
  saveConfig(legacySidecar.config, legacySidecar.paths);
  written = JSON.parse(fs.readFileSync(first.paths.configFile, 'utf8'));
  assert.deepEqual(written.nativeApi, { cursorFile: '/tmp/sidecar-cursor' });
  assert.equal('sidecar' in written, false);

  // 旧 Native API/Sidecar 端口环境变量不再参与配置。
  const legacyEnv = loadConfig({
    env: { ...env, WX_BRIDGE_SIDECAR_PORT: '19391', WX_BRIDGE_NATIVE_API_PORT: '19392' },
    home: root,
    create: false,
  });
  assert.deepEqual(legacyEnv.config.nativeApi, { cursorFile: '/tmp/sidecar-cursor' });
});

test('CLI systemd：生成全栈单元并可写入指定文件，非法名称拒绝', () => {
  const unit = renderSystemdUnit({ name: 'wx-bridge-prod', user: 'wxbridge', node: '/usr/bin/node', envFile: '/etc/wx-bridge/wx-bridge.env' });
  assert.equal(unit.unitFile, 'wx-bridge-prod.service');
  assert.match(unit.content, /Type=oneshot/);
  assert.match(unit.content, /RemainAfterExit=yes/);
  assert.match(unit.content, /User=wxbridge/);
  assert.match(unit.content, /ExecStart=\/usr\/bin\/node .*cli\/bin\/wx-bridge\.mjs up/);
  assert.match(unit.content, /ExecStop=\/usr\/bin\/node .*cli\/bin\/wx-bridge\.mjs down/);
  assert.match(unit.content, /EnvironmentFile=\/etc\/wx-bridge\/wx-bridge\.env/);
  assert.throws(() => renderSystemdUnit({ name: 'bad name\nExecStart=/bin/true' }), /单元名称/);

  const { env, root } = tempEnv();
  const target = path.join(root, 'unit', 'wx-bridge.service');
  const first = spawnSync(process.execPath, [cliBin, 'systemd', '--name', 'wx-bridge-test', '--output', target], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.match(first.stdout, /已生成 systemd 单元/);
  const content = fs.readFileSync(target, 'utf8');
  assert.match(content, /Description=wx-bridge server CLI stack \(wx-bridge-test\)/);
  const second = spawnSync(process.execPath, [cliBin, 'systemd', '--output', target], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10000 });
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /目标文件已存在/);
  const withJson = spawnSync(process.execPath, [cliBin, 'systemd', '--json'], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10000 });
  assert.equal(withJson.status, 0, withJson.stderr || withJson.stdout);
  assert.match(JSON.parse(withJson.stdout).unitFile, /\.service$/);
});


test('CLI 命令锁：login/up/down 并发被拒绝，持有者释放或陈旧锁自动清理后可继续', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const lockFile = path.join(loaded.paths.stateDir, 'run', 'cli.lock');
  await withCommandLock(lockFile, 'up', async () => {
    assert.equal(fs.existsSync(lockFile), true);
    assert.equal(fs.statSync(lockFile).mode & 0o777, 0o600);
    const blocked = await runCliAsync(['down'], { ...process.env, ...env });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /另一个 wx-bridge 命令正在运行/);
  });
  assert.equal(fs.existsSync(lockFile), false);

  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, command: 'up', startedAt: Date.now() }));
  const afterStale = await runCliAsync(['down'], { ...process.env, ...env });
  assert.equal(afterStale.status, 0, afterStale.stderr || afterStale.stdout);
  assert.equal(fs.existsSync(lockFile), false);
});


test('CLI 远程核心模式：status --json / send 文本 / doctor 可用，媒体与本机命令被安全拒绝', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fake = await startFakeCore(loaded.config, loaded.secrets.adminToken);
  const remoteEnv = {
    ...process.env,
    ...env,
    WX_BRIDGE_CORE_URL: `http://127.0.0.1:${fake.port}/`,
    WX_BRIDGE_ADMIN_TOKEN: loaded.secrets.adminToken,
  };
  try {
    const status = await runCliAsync(['status', '--json'], remoteEnv);
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const statusJson = JSON.parse(status.stdout);
    assert.equal(statusJson.mode, 'remote');
    assert.equal(statusJson.core.ok, true);
    assert.equal(statusJson.core.ready, true);
    assert.equal(statusJson.core.checks.database, true);
    assert.equal(statusJson.core.url, `http://127.0.0.1:${fake.port}`);
    assert.equal(statusJson.auth.ok, true);
    assert.equal(statusJson.account.online, true);
    assert.ok(Array.isArray(statusJson.accounts));
    assert.equal(JSON.stringify(statusJson).includes('adapterConfig'), false);
    assert.deepEqual(statusJson.nativeApi, { ok: true });
    assert.ok(statusJson.agent, 'remote status should include agent info');

    const doctor = await runCliAsync(['doctor', '--json'], remoteEnv);
    assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout);
    const doctorJson = JSON.parse(doctor.stdout);
    assert.equal(doctorJson.mode, 'remote');
    assert.equal(doctorJson.ok, true);
    assert.equal(doctorJson.checks.find((check) => check.id === 'remote.core').status, 'pass');
    assert.equal(doctorJson.checks.find((check) => check.id === 'remote.auth').status, 'pass');
    assert.equal(doctorJson.checks.find((check) => check.id === 'remote.ready').status, 'pass');
    assert.equal(doctorJson.checks.some((check) => check.id === 'native.wx'), false);
    assert.equal(doctorJson.checks.some((check) => check.id === 'core.lock'), false);

    const send = await runCliAsync(['send', 'filehelper', '远程发送', '--timeout', '5'], remoteEnv);
    assert.equal(send.status, 0, send.stderr || send.stdout);
    assert.match(send.stdout, /已入队：out_test/);
    assert.equal(fake.calls.some((call) => call.method === 'POST' && call.url === '/api/v1/messages'), true);

    const image = path.join(root, 'remote.png');
    fs.writeFileSync(image, Buffer.from('remote-image-bytes'));
    const media = await runCliAsync(['send', 'filehelper', '--image', image, '--text', '远程图片'], remoteEnv);
    assert.equal(media.status, 0, media.stderr || media.stdout);
    const uploadCall = fake.calls.find((call) => call.method === 'POST' && call.url === '/api/media');
    assert.ok(uploadCall);
    assert.equal(uploadCall.body.kind, 'image');
    assert.equal(uploadCall.body.fileName, 'remote.png');
    assert.equal(Buffer.from(uploadCall.body.contentBase64, 'base64').toString(), 'remote-image-bytes');
    const mediaMessageCall = fake.calls.find((call) => call.method === 'POST' && call.url === '/api/v1/messages' && call.body?.kind === 'image');
    assert.equal(mediaMessageCall.body.mediaPath, '/remote/media/uploads/remote.png');
    assert.equal(mediaMessageCall.body.kind, 'image');
    assert.equal(mediaMessageCall.body.text, '远程图片');
    assert.equal(JSON.stringify(uploadCall.body).includes(loaded.secrets.adminToken), false);

    const localOnly = await runCliAsync(['down'], remoteEnv);
    assert.notEqual(localOnly.status, 0);
    assert.match(localOnly.stderr, /仅用于同机部署/);

    const accountCallsBefore = fake.calls.filter((call) => call.url === '/api/accounts').length;
    const missingToken = { ...remoteEnv };
    delete missingToken.WX_BRIDGE_ADMIN_TOKEN;
    const noAuth = await runCliAsync(['status', '--json'], missingToken);
    assert.equal(noAuth.status, 1);
    const noAuthJson = JSON.parse(noAuth.stdout);
    assert.equal(noAuthJson.auth.ok, false);
    assert.match(noAuthJson.auth.error, /必须设置 WX_BRIDGE_ADMIN_TOKEN/);
    assert.equal(fake.calls.filter((call) => call.url === '/api/accounts').length, accountCallsBefore, '不得把本地 admin.token 发给远程核心');
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});


test('logoutBeforeStop：先通知微信退出登录，再清除本地登录凭据', async () => {
  const { env, root } = tempEnv();
  const fakeWx = path.join(root, 'fake-wx.mjs');
  fs.writeFileSync(fakeWx, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2);',
    "if (args.includes('logout')) console.log(JSON.stringify({ state: 'succeeded', result: { remoteOutcome: 'confirmed' } }));",
    "else if (args.includes('forget')) console.log(JSON.stringify({ state: 'succeeded', result: { credentialsRetained: false } }));",
    'else process.exit(2);',
    '',
  ].join('\n'), { mode: 0o755 });
  const loaded = loadConfig({ env: { ...env, WX_BRIDGE_WX_BIN: fakeWx }, home: root, create: true });
  fs.mkdirSync(path.dirname(loaded.config.agent.pidFile), { recursive: true });
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(loaded.config.agent.pidFile, String(dummy.pid));
  try {
    const outcome = await logoutBeforeStop(loaded.config);
    assert.equal(outcome.attempted, true);
    assert.equal(outcome.logoutState, 'succeeded');
    assert.equal(outcome.remoteOutcome, 'confirmed');
    assert.equal(outcome.forgot, true);
  } finally {
    dummy.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rollbackStarted：启动事务失败时只逆序停止本次新拉起的进程并清理 PID 文件', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-rollback-'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const pidFile = path.join(root, 'run', 'core.pid');
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 });
  try {
    const results = await rollbackStarted([{ pidFile, label: '核心' }]);
    assert.equal(results.length, 1);
    assert.equal(results[0].stopped, true);
    assert.equal(fs.existsSync(pidFile), false);
    assert.throws(() => process.kill(child.pid, 0));
  } finally {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('httpJson：默认拒绝重定向，管理令牌不会被 302 转发到其它地址', async () => {
  let redirected = false;
  const target = await new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      redirected = true;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, authorization: request.headers.authorization || null }));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
  const source = await new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${target.port}/stolen` });
      response.end();
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
  try {
    await assert.rejects(
      () => httpJson(`http://127.0.0.1:${source.port}/`, { token: 'secret-token', timeoutMs: 3000 }),
      /无法连接|redirect/i,
    );
    assert.equal(redirected, false);
    const normal = await httpJson(`http://127.0.0.1:${target.port}/`, { token: 'secret-token', timeoutMs: 3000 });
    assert.equal(normal.json.ok, true);
    assert.equal(normal.json.authorization, 'Bearer secret-token');
  } finally {
    await new Promise((resolve) => source.server.close(resolve));
    await new Promise((resolve) => target.server.close(resolve));
  }
});


test('StackSupervisor：仅监管 agent/core 两层、只重启失活层、失败后下轮重试、停止后不再探测', async () => {
  const calls = [];
  const logs = [];
  let health = { agent: true, core: false };
  let failCore = false;
  let rotations = 0;
  const supervisor = new StackSupervisor({
    rotateLogs: () => { rotations += 1; },
    ensure: {
      agent: async () => { calls.push('agent'); health.agent = true; return { started: true, pid: 1 }; },
      core: async () => { calls.push('core'); if (failCore) throw new Error('端口冲突'); health.core = true; return { started: true, pid: 2 }; },
    },
    probe: async () => health,
    intervalMs: 300,
    log: (line) => logs.push(line),
    now: () => 'T0',
  });
  const first = await supervisor.tick();
  assert.deepEqual(first, { restarted: ['core'], failed: [] });
  assert.deepEqual(calls, ['core']);
  assert.ok(logs.some((line) => line.includes('核心 已拉起（pid=2）')));
  assert.deepEqual(await supervisor.tick(), { restarted: [], failed: [] });
  assert.deepEqual(calls, ['core']);
  assert.equal(rotations, 2);

  health = { agent: false, core: false };
  const bothDown = await supervisor.tick();
  assert.deepEqual(bothDown, { restarted: ['agent', 'core'], failed: [] });
  assert.deepEqual(calls, ['core', 'agent', 'core']);
  assert.equal(rotations, 3);

  health = { agent: true, core: false };
  failCore = true;
  const failedTick = await supervisor.tick();
  assert.deepEqual(failedTick, { restarted: [], failed: ['core'] });
  assert.equal(rotations, 4);
  assert.ok(logs.some((line) => line.includes('核心 重启失败：端口冲突')));
  failCore = false;
  const recovered = await supervisor.tick();
  assert.deepEqual(recovered, { restarted: ['core'], failed: [] });
  assert.deepEqual(calls, ['core', 'agent', 'core', 'core', 'core']);

  supervisor.stop();
  health = { agent: false, core: false };
  assert.deepEqual(await supervisor.tick(), { restarted: [], failed: [] });
  assert.deepEqual(calls, ['core', 'agent', 'core', 'core', 'core']);
});

test('StackSupervisor：探测异常只记录日志不抛出', async () => {
  const logs = [];
  const supervisor = new StackSupervisor({
    ensure: { agent: async () => {}, core: async () => {} },
    probe: async () => { throw new Error('boom'); },
    log: (line) => logs.push(line),
    now: () => 'T1',
  });
  assert.deepEqual(await supervisor.tick(), { restarted: [], failed: [] });
  assert.ok(logs.some((line) => line.includes('健康探测失败：boom')));
});

test('systemd --mode serve：生成 Type=simple 自愈单元，非法 mode/interval 拒绝', () => {
  const serveUnit = renderSystemdUnit({ mode: 'serve', name: 'wx-bridge', user: 'wxbridge', node: '/usr/bin/node' });
  assert.equal(serveUnit.mode, 'serve');
  assert.match(serveUnit.content, /Type=simple/);
  assert.match(serveUnit.content, /Restart=on-failure/);
  assert.match(serveUnit.content, /RestartSec=5/);
  assert.match(serveUnit.content, /ExecStart=\/usr\/bin\/node .*cli\/bin\/wx-bridge\.mjs serve/);
  assert.equal(serveUnit.content.includes('ExecStop='), false);
  assert.match(serveUnit.content, /KillMode=mixed/);
  assert.throws(() => renderSystemdUnit({ mode: 'bad' }), /oneshot 或 serve/);

  const { env, root } = tempEnv();
  const out = spawnSync(process.execPath, [cliBin, 'systemd', '--mode', 'serve', '--json'], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10000 });
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.equal(JSON.parse(out.stdout).mode, 'serve');
  const invalidInterval = spawnSync(process.execPath, [cliBin, 'serve', '--interval', '1'], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10000 });
  assert.notEqual(invalidInterval.status, 0);
  assert.match(invalidInterval.stderr, /巡检间隔必须是 200-600000 毫秒/);
});


test('WX_BRIDGE_CORE_URL：远程 URL 规范化与凭证/查询串拒绝，不写回配置', () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const remote = loadConfig({
    env: { ...env, WX_BRIDGE_CORE_URL: 'https://bridge.example.com///' },
    home: root,
    create: true,
  });
  assert.equal(remote.config.core.remote, true);
  assert.equal(remote.config.core.url, 'https://bridge.example.com');
  saveConfig(remote.config, loaded.paths);
  const saved = JSON.parse(fs.readFileSync(loaded.paths.configFile, 'utf8'));
  assert.equal('remote' in saved.core, false);
  assert.equal(saved.core.url, 'http://127.0.0.1:8789');

  for (const badUrl of ['ftp://bridge.example.com', 'https://user:pass@bridge.example.com', 'https://bridge.example.com/path?x=1', 'https://bridge.example.com/#frag', 'not-a-url']) {
    assert.throws(
      () => loadConfig({ env: { ...env, WX_BRIDGE_CORE_URL: badUrl }, home: root, create: false }),
      /WX_BRIDGE_CORE_URL/,
      badUrl,
    );
  }
});

test('ensureCore：复用已有核心前校验管理令牌，不匹配时明确失败而不是继续', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fake = await startFakeCore(loaded.config, 'different-server-token-123456');
  loaded.config.core.url = `http://127.0.0.1:${fake.port}`;
  loaded.config.core.port = fake.port;
  try {
    await assert.rejects(() => ensureCore(loaded.config), /已有服务在运行，但管理令牌不匹配/);
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }

  const unready = await startFakeCore(loaded.config, loaded.secrets.adminToken, { ready: false });
  loaded.config.core.url = `http://127.0.0.1:${unready.port}`;
  loaded.config.core.port = unready.port;
  try {
    await assert.rejects(() => ensureCore(loaded.config), /已存活但未就绪/);
  } finally {
    await new Promise((resolve) => unready.server.close(resolve));
  }
});


test('StackSupervisor.run：stop() 能打断长巡检间隔并迅速退出', async () => {
  let probes = 0;
  const supervisor = new StackSupervisor({
    ensure: { agent: async () => {}, core: async () => {} },
    probe: async () => { probes += 1; return { agent: true, core: true }; },
    intervalMs: 5000,
  });
  const running = supervisor.run();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(probes, 1);
  const started = Date.now();
  supervisor.stop();
  await running;
  assert.ok(Date.now() - started < 1500, '停止应在巡检间隔内迅速生效');
  assert.equal(probes, 1);
});


test('CLI doctor（本地）：已有核心时验证管理鉴权与 /readyz 就绪探针', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fake = await startFakeCore(loaded.config, loaded.secrets.adminToken);
  loaded.config.core.url = `http://127.0.0.1:${fake.port}`;
  loaded.config.core.port = fake.port;
  saveConfig(loaded.config, loaded.paths);
  const wxBin = path.join(root, 'fake-wx');
  fs.writeFileSync(wxBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const agentPort = await freePort();
  const loginPort = await freePort();
  const doctorEnv = {
    ...process.env,
    ...env,
    WX_BRIDGE_AGENT_PORT: String(agentPort),
    WX_BRIDGE_LOGIN_PORT: String(loginPort),
    WX_BRIDGE_WX_BIN: wxBin,
    WX_BRIDGE_ADMIN_PASSWORD: 'server-test-password',
  };
  try {
    const result = await runCliAsync(['doctor', '--json'], doctorEnv);
    const json = JSON.parse(result.stdout);
    assert.equal(result.status, json.ok ? 0 : 1);
    assert.equal(json.mode, 'local');
    assert.equal(json.checks.find((check) => check.id === 'core.auth').status, 'pass');
    assert.equal(json.checks.find((check) => check.id === 'core.ready').status, 'pass');
    assert.match(json.checks.find((check) => check.id === 'core.ready').detail, /database=true scheduler=true/);
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});


test('rotateActiveLogFile：运行中日志 copytruncate 轮转，原文件保留并清空，备份顺移且权限 600', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-active-log-'));
  try {
    const logFile = path.join(root, 'core.log');
    fs.writeFileSync(logFile, 'a'.repeat(120), { mode: 0o600 });
    assert.equal(rotateActiveLogFile(logFile, { maxBytes: 100, backups: 2 }), true);
    assert.equal(fs.statSync(logFile).size, 0);
    assert.equal(fs.readFileSync(`${logFile}.1`, 'utf8').length, 120);
    assert.equal(fs.statSync(`${logFile}.1`).mode & 0o777, 0o600);
    fs.appendFileSync(logFile, 'b'.repeat(120));
    assert.equal(rotateActiveLogFile(logFile, { maxBytes: 100, backups: 2 }), true);
    assert.equal(fs.readFileSync(`${logFile}.1`, 'utf8').startsWith('bbbb'), true);
    assert.equal(fs.readFileSync(`${logFile}.2`, 'utf8').startsWith('aaaa'), true);
    fs.appendFileSync(logFile, 'small');
    assert.equal(rotateActiveLogFile(logFile, { maxBytes: 100, backups: 2 }), false);
    assert.equal(fs.readFileSync(logFile, 'utf8'), 'small');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('CLI status --json：核心存活但 /readyz 未就绪（调度器停止）时返回 1 并标记 core.ready=false', async () => {
  const { env, root } = tempEnv();
  const loaded = loadConfig({ env, home: root, create: true });
  const fake = await startFakeCore(loaded.config, loaded.secrets.adminToken, { ready: false });
  loaded.config.core.url = `http://127.0.0.1:${fake.port}`;
  loaded.config.core.port = fake.port;
  saveConfig(loaded.config, loaded.paths);
  try {
    const result = await runCliAsync(['status', '--json'], { ...process.env, ...env });
    assert.equal(result.status, 1);
    const json = JSON.parse(result.stdout);
    assert.equal(json.core.ok, true);
    assert.equal(json.core.ready, false);
    assert.deepEqual(json.core.checks, { database: true, scheduler: false });
    assert.equal(json.ok, false);
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});
