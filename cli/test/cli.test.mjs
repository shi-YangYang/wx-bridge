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
import { parseJsonOutput, rotateLogFile } from '../src/runtime.mjs';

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
  assert.ok(first.secrets.sidecarKey.startsWith('sc_'));
  assert.equal(first.config.wxBin, path.join(first.paths.dataDir, 'native-core', 'wx'));
  assert.equal(first.config.sidecar.url, 'http://127.0.0.1:18991');
  const second = loadConfig({ env, home: root, create: true });
  assert.equal(second.secrets.agentToken, first.secrets.agentToken);
  assert.equal(second.secrets.adminToken, first.secrets.adminToken);
  assert.equal(second.secrets.sidecarKey, first.secrets.sidecarKey);
});

function startFakeCore(config, adminToken) {
  const calls = [];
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
      if (request.headers.authorization !== `Bearer ${adminToken}`) {
        send(401, { error: { code: 'unauthorized', message: 'bad token' } });
        return;
      }
      if (request.method === 'GET' && request.url === '/api/accounts') {
        send(200, {
          accounts: [
            {
              id: 'acc_test',
              name: '测试账号',
              adapter: 'sidecar',
              adapterConfig: { baseUrl: config.sidecar.url },
              status: 'online',
              connected: true,
            },
          ],
        });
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
  const version = spawnSync(process.execPath, [cliBin, 'version'], { env: envWithTemp, encoding: 'utf8', timeout: 10000 });
  assert.equal(version.status, 0);
  assert.match(version.stdout, /wx-bridge 0\.1\.0/);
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
    assert.equal(json.core.ok, true);
    assert.equal(json.account.name, '测试账号');
    assert.equal(json.account.online, true);
    assert.equal(json.onebot.enabled, true);
    assert.match(json.onebot.httpApi, /\/onebot\/v11$/);
    assert.equal(typeof json.native.ok, 'boolean');
    assert.equal(typeof json.sidecar.ok, 'boolean');
    assert.equal(result.stderr, '');
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});

test('CLI doctor --json：服务器部署自检包含运行时/原生内核/目录/端口/鉴权项', async () => {
  const { env, root } = tempEnv();
  const corePort = await freePort();
  const agentPort = await freePort();
  const sidecarPort = await freePort();
  const loginPort = await freePort();
  const wxBin = path.join(root, 'fake-wx');
  fs.writeFileSync(wxBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const doctorEnv = {
    ...process.env,
    ...env,
    WX_BRIDGE_CORE_PORT: String(corePort),
    WX_BRIDGE_AGENT_PORT: String(agentPort),
    WX_BRIDGE_SIDECAR_PORT: String(sidecarPort),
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
  for (const id of ['runtime.node', 'build.server', 'native.wx', 'native.python', 'paths.config', 'server.bind', 'service.core', 'port.login', 'core.auth']) {
    assert.ok(ids.has(id), `doctor 缺少检查项 ${id}`);
  }
  const native = json.checks.find((check) => check.id === 'native.wx');
  assert.equal(native.status, 'pass', native.detail);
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
