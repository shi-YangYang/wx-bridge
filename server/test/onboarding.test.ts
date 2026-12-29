import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FakeNativeApi, createTestApp, waitFor } from './helpers.js';
import { writeFakeNativeWorker, type FakeWorkerEnv } from './fake-worker.js';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=', 'base64');

function writeFakeWx(dir: string, flagFile: string, logFile: string): string {
  const js = path.join(dir, 'fake-wx.mjs');
  const script = path.join(dir, 'fake-wx');
  writeFileSync(js, `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, args.join(' ') + '\\n');
const cmd = args[1];
if (cmd === 'accounts' && args[2] === 'list') { console.log(JSON.stringify({ items: [] })); process.exit(0); }
if (cmd === 'accounts' && args[2] === 'create') { console.log(JSON.stringify({ id: 'fake-slot', alias: 'fake-alias' })); process.exit(0); }
if (cmd === 'auth' && args[2] === 'login') {
  const index = args.indexOf('--qr-output');
  const target = index >= 0 ? args[index + 1] : '';
  if (target) fs.writeFileSync(target, Buffer.from(${JSON.stringify(PNG.toString('base64'))}, 'base64'));
  let progressed = false;
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(flagFile)})) return;
    const flag = fs.readFileSync(${JSON.stringify(flagFile)}, 'utf8').trim();
    if (flag === 'progress') {
      if (!progressed) {
        progressed = true;
        console.error(JSON.stringify({ event: 'login.progress', operationId: 'fake-login', state: 'awaiting_approval', message: 'Waiting for confirmation' }));
      }
      return;
    }
    clearInterval(timer);
    if (flag === 'fail-db') {
      console.log(JSON.stringify({ state: 'failed', result: { code: 'account_database_password_mismatch', database: 'contact/contact.db' } }));
      process.exit(9);
    }
    process.exit(0);
  }, 100);
  process.on('SIGINT', () => process.exit(130));
  process.on('SIGTERM', () => process.exit(130));
} else {
  process.exit(0);
}
`);
  const quotedNode = `'${process.execPath.replace(/'/g, "'\\''")}'`;
  const quotedJs = `'${js.replace(/'/g, "'\\''")}'`;
  writeFileSync(script, `#!/bin/sh\nexec ${quotedNode} ${quotedJs} "$@"\n`);
  chmodSync(script, 0o755);
  return script;
}

interface LocalEnv {
  dir: string;
  tokenFile: string;
  flagFile: string;
  logFile: string;
  localWxBin: string;
  worker: FakeWorkerEnv;
  workerScript: string;
}

async function prepareLocalEnv(options: { hangNativeWorker?: boolean } = {}): Promise<LocalEnv> {
  const dir = mkdtempSync(path.join(tmpdir(), 'wxbridge-local-multi-'));
  const tokenFile = path.join(dir, 'agent.token');
  writeFileSync(tokenFile, 'fake-agent-token\n');
  const flagFile = path.join(dir, 'login-authenticated');
  const logFile = path.join(dir, 'wx-invocations.log');
  const scriptDir = path.join(dir, 'scripts');
  mkdirSync(scriptDir, { recursive: true });
  const localWxBin = writeFakeWx(scriptDir, flagFile, logFile);
  const worker = writeFakeNativeWorker(scriptDir, options.hangNativeWorker ? { hangRequests: true } : {});
  return { dir, tokenFile, flagFile, logFile, localWxBin, worker, workerScript: worker.script };
}

function workerOverrides(env: LocalEnv, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    localNativeApiUrl: undefined,
    localNativeApiKey: undefined,
    localNativeApiScript: undefined,
    localNativeWorkerScript: env.worker.script,
    localNativeAccount: 'wxbridge',
    localNativeCursorFile: path.join(env.dir, 'primary.cursor'),
    localWxBin: env.localWxBin,
    localAgentUrl: 'http://127.0.0.1:19990',
    localAgentTokenFile: env.tokenFile,
    localPython: process.execPath,
    localCliEntry: process.execPath,
    ...extra,
  };
}

function workerCounts(env: LocalEnv): { starts: number; stops: number } {
  const log = env.worker.readLog();
  return {
    starts: log.filter((item) => item.event === 'start').length,
    stops: log.filter((item) => item.event === 'stop').length,
  };
}

test('本地多账号：仅提交名字可连续添加多个账号，各自分配独立 worker alias/cursor 并可删除', async () => {
  const env = await prepareLocalEnv();
  const ctx = await createTestApp({ overrides: workerOverrides(env) });
  try {
    const before = await ctx.api('GET', '/api/onboarding');
    assert.equal(before.statusCode, 200);
    assert.equal(before.json().local.available, true);
    assert.equal(before.json().local.canAdd, true);
    assert.deepEqual(before.json().local.accountIds, []);

    const first = await ctx.api('POST', '/api/accounts', { name: '微信一' });
    const second = await ctx.api('POST', '/api/accounts', { name: '微信二' });
    assert.equal(first.statusCode, 201, first.body);
    assert.equal(second.statusCode, 201, second.body);
    const a1 = first.json().account;
    const a2 = second.json().account;
    assert.notEqual(a1.id, a2.id);
    assert.equal(a1.adapter, 'native-api');
    assert.equal(a1.adapterConfig.baseUrl, undefined);
    assert.equal(a1.adapterConfig.apiKey, undefined);
    assert.equal(a1.adapterConfig.autoStart, false);
    assert.match(a1.adapterConfig.alias, /^wxweb[0-9a-f]+$/);
    assert.equal(a1.profile, 'balanced');
    assert.notEqual(a1.adapterConfig.alias, a2.adapterConfig.alias);
    assert.notEqual(a1.adapterConfig.cursorFile, a2.adapterConfig.cursorFile);
    const renamed = await ctx.api('PATCH', `/api/accounts/${a1.id}`, { name: '微信一（已编辑）' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.equal(renamed.json().account.name, '微信一（已编辑）');
    assert.equal((await ctx.api('GET', `/api/accounts/${a1.id}`)).json().account.name, '微信一（已编辑）');
    assert.equal(typeof a1.warmupStartedAt, 'number');

    const info = await ctx.api('GET', '/api/onboarding');
    assert.deepEqual(new Set(info.json().local.accountIds), new Set([a1.id, a2.id]));
    const registry = JSON.parse(readFileSync(path.join(ctx.dataDir, 'local-accounts.json'), 'utf8')) as Record<string, { alias: string; cursorFile: string; autoStart?: boolean }>;
    assert.equal(Object.keys(registry).length, 2);
    assert.equal(registry[a1.id].alias, a1.adapterConfig.alias);
    assert.equal(registry[a1.id].cursorFile, a1.adapterConfig.cursorFile);
    assert.equal(registry[a1.id].autoStart, false);
    assert.notEqual(registry[a1.id].alias, registry[a2.id].alias);
    // 扫码登录前不应拉起任何 Worker 进程
    assert.equal(workerCounts(env).starts, 0, '未登录账号不应启动 Native Worker');

    const removed = await ctx.api('DELETE', `/api/accounts/${a2.id}`);
    assert.equal(removed.statusCode, 200);
    const after = await ctx.api('GET', '/api/onboarding');
    assert.deepEqual(after.json().local.accountIds, [a1.id]);
    const registryAfter = JSON.parse(readFileSync(path.join(ctx.dataDir, 'local-accounts.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(Object.keys(registryAfter).length, 1);
    assert.equal(workerCounts(env).starts, 0);
  } finally {
    await ctx.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('非本地模式：未提供适配器时拒绝创建账号', async () => {
  const ctx = await createTestApp({
    overrides: {
      localNativeApiUrl: undefined, localNativeApiKey: undefined, localWxBin: undefined,
      localAgentUrl: undefined, localAgentTokenFile: undefined, localNativeApiScript: undefined,
    },
  });
  try {
    const info = await ctx.api('GET', '/api/onboarding');
    assert.equal(info.json().local.available, false);
    assert.equal(info.json().local.canAdd, false);
    const created = await ctx.api('POST', '/api/accounts', { name: '无适配器' });
    assert.equal(created.statusCode, 422);
    assert.equal(created.json().error.code, 'adapter_required');
  } finally {
    await ctx.close();
  }
});

test('主账号扫码登录：启动本机登录助手、轮询状态、代理二维码并在取消时结束子进程', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wxbridge-login-fake-'));
  const port = await freePort();
  const script = path.join(dir, 'fake-login.mjs');
  writeFileSync(script, `
import http from 'node:http';
const qr = Buffer.from(${JSON.stringify(PNG.toString('base64'))}, 'base64');
const server = http.createServer((req, res) => {
  if (req.url === '/state') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ authenticated: false, message: '请用手机微信扫一扫并确认登录' })); return; }
  if (req.url === '/qr.png') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': qr.length }); res.end(req.method === 'HEAD' ? undefined : qr); return; }
  res.writeHead(404); res.end();
});
server.listen(${port}, '127.0.0.1');
const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 150).unref(); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
`);
  const ctx = await createTestApp({
    overrides: {
      localNativeApiUrl: 'http://127.0.0.1:19991',
      localNativeApiKey: 'local-native-api-test-key',
      localCliEntry: script,
      localLoginUrl: `http://127.0.0.1:${port}`,
      localWxBin: undefined, localAgentUrl: undefined, localAgentTokenFile: undefined, localNativeApiScript: undefined,
    },
  });
  try {
    const primary = await ctx.api('POST', '/api/accounts', {
      name: '原生微信', adapter: 'native-api', adapterConfig: { baseUrl: 'http://127.0.0.1:19991', apiKey: 'local-native-api-test-key' },
    });
    assert.equal(primary.statusCode, 201, primary.body);
    const accountId = primary.json().account.id as string;
    const started = await ctx.api('POST', '/api/onboarding/login', { accountId, forceQr: true });
    assert.equal(started.statusCode, 200, started.body);
    const waiting = await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${accountId}`)).json().login;
      return login.status === 'waiting' && login.qrReady ? login : null;
    }, 5000);
    assert.equal(waiting.authenticated, false);
    const qrResponse = await ctx.api('GET', `/api/onboarding/login/qr.png?accountId=${accountId}`);
    assert.equal(qrResponse.statusCode, 200);
    assert.match(String(qrResponse.headers['content-type']), /^image\/png/);
    assert.deepEqual(qrResponse.rawPayload.subarray(0, 8), PNG.subarray(0, 8));
    const cancelled = await ctx.api('DELETE', `/api/onboarding/login?accountId=${accountId}`);
    assert.equal(cancelled.json().login.status, 'cancelled');
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('主账号 Worker 模式：无 baseUrl 时扫码登录成功拉起核心托管 Worker 并上线', async () => {
  const env = await prepareLocalEnv();
  const primaryLogin = path.join(env.dir, 'primary-login.mjs');
  // 模拟 `wx-bridge login`：等待“扫码”标记后正常退出
  writeFileSync(primaryLogin, `import fs from 'node:fs';
const flag = ${JSON.stringify(env.flagFile)};
const timer = setInterval(() => { if (fs.existsSync(flag)) { clearInterval(timer); process.exit(0); } }, 80);
`);
  const ctx = await createTestApp({
    overrides: workerOverrides(env, { localCliEntry: primaryLogin }),
  });
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: 'Worker 主号', adapter: 'native-api', adapterConfig: {},
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(() => workerCounts(env).starts === 1, 3000);
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online', 4000);
    const info = await ctx.api('GET', '/api/onboarding');
    assert.ok(info.json().local.accountIds.includes(accountId));
    const started = await ctx.api('POST', '/api/onboarding/login', { accountId, forceQr: true });
    assert.equal(started.statusCode, 200, started.body);
    writeFileSync(env.flagFile, 'ok');
    await waitFor(async () => {
      const account = (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account;
      return account.status === 'online' && account.connected === true;
    }, 6000);
  } finally {
    await ctx.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('新增本机账号扫码登录：独立 wx alias 登录成功后启动对应 Worker 并进入成功状态', async () => {
  const env = await prepareLocalEnv();
  const ctx = await createTestApp({ overrides: workerOverrides(env) });
  try {
    const created = await ctx.api('POST', '/api/accounts', { name: '微信三' });
    assert.equal(created.statusCode, 201, created.body);
    const account = created.json().account;
    assert.equal(workerCounts(env).starts, 0);
    const started = await ctx.api('POST', '/api/onboarding/login', { accountId: account.id, forceQr: true });
    assert.equal(started.statusCode, 200, started.body);
    const waiting = await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${account.id}`)).json().login;
      return login.status === 'waiting' && login.qrReady ? login : null;
    }, 6000);
    assert.equal(waiting.authenticated, false);
    const qrResponse = await ctx.api('GET', `/api/onboarding/login/qr.png?accountId=${account.id}`);
    assert.equal(qrResponse.statusCode, 200);
    assert.deepEqual(qrResponse.rawPayload.subarray(0, 8), PNG.subarray(0, 8));

    const registry = JSON.parse(readFileSync(path.join(ctx.dataDir, 'local-accounts.json'), 'utf8')) as Record<string, { alias: string; cursorFile: string }>;
    const alias = registry[account.id].alias;
    const invocations = readFileSync(env.logFile, 'utf8');
    assert.match(invocations, /accounts list/);
    assert.match(invocations, /accounts create --alias/);
    assert.match(invocations, new RegExp(`auth login.*--account ${alias}`));
    writeFileSync(env.flagFile, 'ok');
    const done = await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${account.id}`)).json().login;
      return login.status === 'success' ? login : null;
    }, 12000);
    assert.equal(done.authenticated, true);
    assert.equal(done.message, '登录成功');
    const acc = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(acc.status, 'online');
    assert.equal(acc.connected, true);
    const capabilities = (await ctx.api('GET', `/api/social/capabilities?accountId=${account.id}`)).json().capabilities;
    assert.equal(capabilities.adapter, 'native-api');
    assert.equal(capabilities.connected, true);
    assert.equal(workerCounts(env).starts, 1);
    const startEntry = env.worker.readLog().find((item) => item.event === 'start');
    assert.equal(startEntry.alias, alias);
    assert.ok(startEntry.args.includes('--stdio'));
    assert.ok(startEntry.args.includes('--cursor-file'));
    assert.equal(startEntry.args[startEntry.args.indexOf('--cursor-file') + 1], registry[account.id].cursorFile);

    const queued = ctx.bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: 'wxid_logout_pending',
      content: '登出前尚未发出的消息',
      source: 'api',
      notBefore: Date.now() + 3_600_000,
    });

    const loggedOut = await ctx.api('POST', `/api/accounts/${account.id}/logout`);
    assert.equal(loggedOut.statusCode, 200, loggedOut.body);
    assert.equal(loggedOut.json().ok, true);
    const afterLogout = (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account;
    assert.equal(afterLogout.status, 'offline');
    assert.equal(afterLogout.connected, false);
    assert.ok(workerCounts(env).stops >= 1, '登出应终止 Worker');
    const cancelledItem = (await ctx.api('GET', `/api/outbox/${queued.id}`)).json().outbox;
    assert.equal(cancelledItem.status, 'cancelled');
    assert.equal(cancelledItem.reason, 'account_logged_out');
    assert.ok((await ctx.api('GET', '/api/onboarding')).json().local.accountIds.includes(account.id));
    const logoutInvocations = readFileSync(env.logFile, 'utf8');
    assert.match(logoutInvocations, new RegExp(`auth logout --wait 8 --account ${alias}`));
    assert.match(logoutInvocations, new RegExp(`auth forget --yes --account ${alias}`));
  } finally {
    await ctx.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('本机账号登出后重启不自动拉起 Worker，重新扫码成功后才恢复自动启动', async () => {
  const env = await prepareLocalEnv();
  const overrides = workerOverrides(env);
  const ctx = await createTestApp({ overrides });
  const sharedDataDir = ctx.dataDir;
  let second: Awaited<ReturnType<typeof createTestApp>> | null = null;
  try {
    const created = await ctx.api('POST', '/api/accounts', { name: '重启测试号' });
    assert.equal(created.statusCode, 201, created.body);
    const account = created.json().account;
    // 仅添加账号、尚未扫码登录时，注册项标记为不自动启动，且没有 Worker 进程。
    const initialRegistry = JSON.parse(readFileSync(path.join(sharedDataDir, 'local-accounts.json'), 'utf8')) as Record<string, { autoStart?: boolean }>;
    assert.equal(initialRegistry[account.id].autoStart, false);
    assert.equal(workerCounts(env).starts, 0);

    await ctx.api('POST', '/api/onboarding/login', { accountId: account.id, forceQr: true });
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${account.id}`)).json().login;
      return login.status === 'waiting';
    }, 6000);
    writeFileSync(env.flagFile, 'ok');
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${account.id}`)).json().login;
      return login.status === 'success';
    }, 12000);
    assert.equal(workerCounts(env).starts, 1);
    const loggedOut = await ctx.api('POST', `/api/accounts/${account.id}/logout`);
    assert.equal(loggedOut.statusCode, 200, loggedOut.body);
    const logoutRegistry = JSON.parse(readFileSync(path.join(sharedDataDir, 'local-accounts.json'), 'utf8')) as Record<string, { autoStart?: boolean }>;
    assert.equal(logoutRegistry[account.id].autoStart, false);
    await waitFor(() => workerCounts(env).stops >= 1, 3000);

    await ctx.app.close();
    second = await createTestApp({ overrides: { ...overrides, dataDir: sharedDataDir } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(workerCounts(env).starts, 1, '登出后重启不应自动启动 Worker');

    const relogin = await second.api('POST', '/api/onboarding/login', { accountId: account.id, forceQr: true });
    assert.equal(relogin.statusCode, 200, relogin.body);
    await waitFor(async () => {
      const login = (await second!.api('GET', `/api/onboarding/login?accountId=${account.id}`)).json().login;
      return login.status === 'success';
    }, 12000);
    assert.equal(workerCounts(env).starts, 2, '重新扫码登录成功后才启动 Worker');
  } finally {
    if (second) await second.close();
    else await ctx.app.close().catch(() => undefined);
    rmSync(sharedDataDir, { recursive: true, force: true });
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('已登录本机账号禁用期间重启不拉起 Worker，重新启用后恢复启动', async () => {
  const env = await prepareLocalEnv();
  const overrides = workerOverrides(env);
  const ctx = await createTestApp({ overrides });
  const sharedDataDir = ctx.dataDir;
  let second: Awaited<ReturnType<typeof createTestApp>> | null = null;
  try {
    const created = await ctx.api('POST', '/api/accounts', { name: '禁用重启测试号' });
    assert.equal(created.statusCode, 201, created.body);
    const account = created.json().account;
    await ctx.api('POST', '/api/onboarding/login', { accountId: account.id, forceQr: true });
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${account.id}`)).json().login;
      return login.status === 'waiting';
    }, 6000);
    writeFileSync(env.flagFile, 'ok');
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${account.id}`)).json().login;
      return login.status === 'success';
    }, 12000);
    assert.equal(workerCounts(env).starts, 1);
    const disabled = await ctx.api('POST', `/api/accounts/${account.id}/disable`);
    assert.equal(disabled.statusCode, 200, disabled.body);
    await waitFor(() => workerCounts(env).stops >= 1, 3000);
    const blockedLogin = await ctx.api('POST', '/api/onboarding/login', { accountId: account.id, forceQr: true });
    assert.equal(blockedLogin.statusCode, 422);
    assert.equal(blockedLogin.json().error.code, 'account_disabled');

    await ctx.app.close();
    second = await createTestApp({ overrides: { ...overrides, dataDir: sharedDataDir } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(workerCounts(env).starts, 1, '禁用账号重启时不应启动 Worker');

    const enabled = await second.api('POST', `/api/accounts/${account.id}/enable`);
    assert.equal(enabled.statusCode, 200, enabled.body);
    await waitFor(() => workerCounts(env).starts === 2, 4000);
  } finally {
    if (second) await second.close();
    else await ctx.app.close().catch(() => undefined);
    rmSync(sharedDataDir, { recursive: true, force: true });
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('主账号流程：登出立即断开适配器并可重新扫码，删除前清理微信登录态', async () => {
  const env = await prepareLocalEnv();
  const nativeApi = await FakeNativeApi.start();
  const primaryLogin = path.join(env.dir, 'primary-login.mjs');
  writeFileSync(primaryLogin, 'process.exit(0);\n');
  const ctx = await createTestApp({
    overrides: {
      localNativeApiUrl: nativeApi.baseUrl,
      localNativeApiKey: 'primary-native-api-key',
      localCliEntry: primaryLogin,
      localWxBin: env.localWxBin,
      localAgentUrl: 'http://127.0.0.1:19990',
      localAgentTokenFile: env.tokenFile,
      localNativeApiScript: undefined,
      localPython: process.execPath,
    },
  });
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '主账号',
      adapter: 'native-api',
      adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'primary-native-api-key' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => {
      const account = (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account;
      return account.status === 'online' && account.connected === true;
    }, 4000);
    const paused = await ctx.api('POST', `/api/accounts/${accountId}/pause`);
    assert.equal(paused.statusCode, 200, paused.body);
    assert.equal(paused.json().account.status, 'paused');

    const logout = await ctx.api('POST', `/api/accounts/${accountId}/logout`);
    assert.equal(logout.statusCode, 200, logout.body);
    const offline = (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account;
    assert.equal(offline.status, 'offline');
    assert.equal(offline.connected, false);
    const invocationsAfterLogout = readFileSync(env.logFile, 'utf8');
    assert.match(invocationsAfterLogout, /auth logout --wait 8/);
    assert.match(invocationsAfterLogout, /auth forget --yes/);
    assert.doesNotMatch(invocationsAfterLogout, /auth logout[^\n]*--account/);

    const relogin = await ctx.api('POST', '/api/onboarding/login', { accountId, forceQr: true });
    assert.equal(relogin.statusCode, 200, relogin.body);
    await waitFor(async () => {
      const account = (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account;
      return account.status === 'online' && account.connected === true;
    }, 4000);

    const removed = await ctx.api('DELETE', `/api/accounts/${accountId}`);
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal((await ctx.api('GET', `/api/accounts/${accountId}`)).statusCode, 404);
    const logoutCount = (readFileSync(env.logFile, 'utf8').match(/auth logout --wait 8/g) ?? []).length;
    const forgetCount = (readFileSync(env.logFile, 'utf8').match(/auth forget --yes/g) ?? []).length;
    assert.equal(logoutCount, 2);
    assert.equal(forgetCount, 2);
  } finally {
    await ctx.close();
    await nativeApi.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('删除主账号：远端登出未确认时中止删除且不执行 forget', async () => {
  const env = await prepareLocalEnv();
  const nativeApi = await FakeNativeApi.start();
  const primaryLogin = path.join(env.dir, 'primary-login-fail.mjs');
  writeFileSync(primaryLogin, 'process.exit(0);\n');
  const failLog = path.join(env.dir, 'wx-remote-fail.log');
  const failJs = path.join(env.dir, 'wx-remote-fail.mjs');
  const failBin = path.join(env.dir, 'wx-remote-fail');
  writeFileSync(failJs, `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(failLog)}, args.join(' ') + '\\n');
if (args.includes('logout')) {
  console.log(JSON.stringify({ state: 'failed', result: { remoteOutcome: 'failed', reason: 'network' } }));
} else {
  console.log(JSON.stringify({ state: 'succeeded', result: {} }));
}
`);
  writeFileSync(failBin, `#!/bin/sh\nexec '${process.execPath.replace(/'/g, "'\\''")}' '${failJs.replace(/'/g, "'\\''")}' "$@"\n`);
  chmodSync(failBin, 0o755);
  const ctx = await createTestApp({
    overrides: {
      localNativeApiUrl: nativeApi.baseUrl,
      localNativeApiKey: 'primary-native-api-key',
      localCliEntry: primaryLogin,
      localWxBin: failBin,
      localAgentUrl: 'http://127.0.0.1:19990',
      localAgentTokenFile: env.tokenFile,
      localNativeApiScript: undefined,
      localPython: process.execPath,
    },
  });
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '远端登出失败主号',
      adapter: 'native-api',
      adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'primary-native-api-key' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online', 4000);
    const removed = await ctx.api('DELETE', `/api/accounts/${accountId}`);
    assert.equal(removed.statusCode, 422, removed.body);
    assert.equal(removed.json().error.code, 'remote_logout_not_confirmed');
    assert.equal((await ctx.api('GET', `/api/accounts/${accountId}`)).statusCode, 200);
    const calls = readFileSync(failLog, 'utf8');
    assert.match(calls, /auth logout --wait 8/);
    assert.doesNotMatch(calls, /auth forget/);
  } finally {
    await ctx.close();
    await nativeApi.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('在线 managed 账号停用会终止 Worker，启用后重新启动', async () => {
  const env = await prepareLocalEnv();
  const ctx = await createTestApp({ overrides: workerOverrides(env) });
  try {
    const created = await ctx.api('POST', '/api/accounts', { name: '停用重启号' });
    assert.equal(created.statusCode, 201, created.body);
    const account = created.json().account;
    await ctx.api('POST', '/api/onboarding/login', { accountId: account.id, forceQr: true });
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${account.id}`)).json().login;
      return login.status === 'waiting';
    }, 6000);
    writeFileSync(env.flagFile, 'ok');
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${account.id}`)).json().login;
      return login.status === 'success';
    }, 12000);
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${account.id}`)).json().account.status === 'online', 3000);
    assert.equal(workerCounts(env).starts, 1);

    const disabled = await ctx.api('POST', `/api/accounts/${account.id}/disable`);
    assert.equal(disabled.statusCode, 200, disabled.body);
    await waitFor(() => workerCounts(env).stops >= 1, 3000);
    const loginWhileDisabled = await ctx.api('POST', '/api/onboarding/login', { accountId: account.id, forceQr: true });
    assert.equal(loginWhileDisabled.statusCode, 422);
    assert.equal(loginWhileDisabled.json().error.code, 'account_disabled');
    await new Promise((resolve) => setTimeout(resolve, 300));

    const enabled = await ctx.api('POST', `/api/accounts/${account.id}/enable`);
    assert.equal(enabled.statusCode, 200, enabled.body);
    await waitFor(() => workerCounts(env).starts === 2, 4000);
  } finally {
    await ctx.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('本机账号注册持久化失败会回滚账号与注册表，API 不返回成功', async () => {
  const env = await prepareLocalEnv();
  const ctx = await createTestApp({ overrides: workerOverrides(env) });
  try {
    const registryPath = path.join(ctx.dataDir, 'local-accounts.json');
    mkdirSync(registryPath, { recursive: true });
    const failed = await ctx.api('POST', '/api/accounts', { name: '注册失败回滚号' });
    assert.equal(failed.statusCode, 500, failed.body);
    assert.equal(failed.json().error.code, 'internal_error');
    const accounts = (await ctx.api('GET', '/api/accounts')).json().accounts;
    assert.equal(accounts.length, 0, '注册失败后不能留下账号');
    const keyDir = path.join(ctx.dataDir, 'local-accounts');
    if (readdirSync(path.dirname(keyDir)).includes('local-accounts')) {
      const keyFiles = readdirSync(keyDir).filter((name) => name.endsWith('.key'));
      assert.deepEqual(keyFiles, [], '新 Worker 模式不写 Native API 密钥文件');
    }
    const onboarding = (await ctx.api('GET', '/api/onboarding')).json();
    assert.deepEqual(onboarding.local.accountIds, []);
    // 解除持久化故障后再次注册应成功，且失败账号不会残留在内存注册表中被一起写盘。
    rmSync(registryPath, { recursive: true, force: true });
    const retried = await ctx.api('POST', '/api/accounts', { name: '注册重试号' });
    assert.equal(retried.statusCode, 201, retried.body);
    const retriedId = retried.json().account.id as string;
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as Record<string, { cursorFile: string }>;
    assert.deepEqual(Object.keys(registry), [retriedId]);
    assert.match(registry[retriedId].cursorFile, /\.cursor$/);
    assert.equal(workerCounts(env).starts, 0);
  } finally {
    await ctx.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('并发两次扫码登录只启动一个 wx 登录子进程', async () => {
  const env = await prepareLocalEnv();
  const ctx = await createTestApp({ overrides: workerOverrides(env) });
  try {
    const created = await ctx.api('POST', '/api/accounts', { name: '并发登录号' });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    const [first, second] = await Promise.all([
      ctx.api('POST', '/api/onboarding/login', { accountId, forceQr: true }),
      ctx.api('POST', '/api/onboarding/login', { accountId, forceQr: true }),
    ]);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(second.statusCode, 200, second.body);
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${accountId}`)).json().login;
      return login.status === 'waiting' && login.qrReady ? login : null;
    }, 6000);
    const loginCalls = readFileSync(env.logFile, 'utf8')
      .split('\n')
      .filter((line) => /auth login/.test(line));
    assert.equal(loginCalls.length, 1, '并发 start 只能拉起一个登录子进程');
    const cancelled = await ctx.api('DELETE', `/api/onboarding/login?accountId=${accountId}`);
    assert.equal(cancelled.statusCode, 200, cancelled.body);
  } finally {
    await ctx.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('登录激活阶段取消会终止已启动的 Worker 并回滚 autoStart', async () => {
  const env = await prepareLocalEnv({ hangNativeWorker: true });
  const ctx = await createTestApp({ overrides: workerOverrides(env) });
  try {
    const created = await ctx.api('POST', '/api/accounts', { name: '激活取消号' });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    const started = await ctx.api('POST', '/api/onboarding/login', { accountId, forceQr: true });
    assert.equal(started.statusCode, 200, started.body);
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${accountId}`)).json().login;
      return login.status === 'waiting' && login.qrReady ? login : null;
    }, 6000);
    writeFileSync(env.flagFile, 'ok');
    const registryPath = path.join(ctx.dataDir, 'local-accounts.json');
    await waitFor(() => {
      const parsed = JSON.parse(readFileSync(registryPath, 'utf8')) as Record<string, { autoStart?: boolean; alias: string; cursorFile: string }>;
      return parsed[accountId]?.autoStart === true ? parsed[accountId] : null;
    }, 8000);
    await waitFor(() => workerCounts(env).starts === 1, 4000);
    const startEntry = env.worker.readLog().find((item) => item.event === 'start');
    assert.ok(startEntry?.pid, 'Worker 应已启动');
    assert.equal(workerCounts(env).stops, 0);

    const cancelled = await ctx.api('DELETE', `/api/onboarding/login?accountId=${accountId}`);
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal(cancelled.json().login.status, 'cancelled');
    const registryAfter = JSON.parse(readFileSync(registryPath, 'utf8')) as Record<string, { autoStart?: boolean }>;
    assert.equal(registryAfter[accountId].autoStart, false, '取消激活应恢复 autoStart=false');
    await waitFor(() => workerCounts(env).stops >= 1, 4000);
    await waitFor(() => {
      try {
        process.kill(startEntry.pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 4000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(workerCounts(env).starts, 1, '取消后不应重启 Worker');
  } finally {
    await ctx.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('本机账号扫码后会立即进入待确认状态，确认后才拉起 Worker', async () => {
  const env = await prepareLocalEnv();
  const ctx = await createTestApp({ overrides: workerOverrides(env) });
  try {
    const created = await ctx.api('POST', '/api/accounts', { name: '扫码进度号' });
    const accountId = created.json().account.id as string;
    const started = await ctx.api('POST', '/api/onboarding/login', { accountId, forceQr: true });
    assert.equal(started.statusCode, 200, started.body);
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${accountId}`)).json().login;
      return login.status === 'waiting' && login.qrReady ? login : null;
    }, 6000);
    writeFileSync(env.flagFile, 'progress');
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${accountId}`)).json().login;
      return login.authenticated === true && login.message.includes('请在手机上确认') ? login : null;
    }, 4000);
    assert.equal(workerCounts(env).starts, 0, '手机确认前不应启动 Worker');
    writeFileSync(env.flagFile, 'ok');
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${accountId}`)).json().login;
      return login.status === 'success' ? login : null;
    }, 12000);
    assert.equal(workerCounts(env).starts, 1);
  } finally {
    await ctx.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('本机账号登录失败保留具体原因：数据库密钥不匹配不再压成通用未完成', async () => {
  const env = await prepareLocalEnv();
  const ctx = await createTestApp({ overrides: workerOverrides(env) });
  try {
    const created = await ctx.api('POST', '/api/accounts', { name: '数据库密钥不匹配号' });
    const accountId = created.json().account.id as string;
    const started = await ctx.api('POST', '/api/onboarding/login', { accountId, forceQr: true });
    assert.equal(started.statusCode, 200, started.body);
    await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${accountId}`)).json().login;
      return login.status === 'waiting' && login.qrReady ? login : null;
    }, 6000);
    writeFileSync(env.flagFile, 'fail-db');
    const failed = await waitFor(async () => {
      const login = (await ctx.api('GET', `/api/onboarding/login?accountId=${accountId}`)).json().login;
      return login.status === 'failed' ? login : null;
    }, 4000);
    assert.match(failed.message, /数据库密钥不匹配/);
    assert.match(failed.message, /contact\/contact\.db/);
    assert.equal(failed.authenticated, false);
    assert.equal(workerCounts(env).starts, 0);
  } finally {
    await ctx.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});
