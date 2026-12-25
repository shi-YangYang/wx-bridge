import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createTestApp, waitFor } from './helpers.js';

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

test('本地模式：仅提交名字自动绑定本机 sidecar，重复添加会提示已有账号', async () => {
  const ctx = await createTestApp({
    overrides: {
      localSidecarUrl: 'http://127.0.0.1:19991',
      localSidecarApiKey: 'local-sidecar-test-key',
      localCliEntry: process.execPath,
    },
  });
  try {
    const before = await ctx.api('GET', '/api/onboarding');
    assert.equal(before.statusCode, 200);
    assert.equal(before.json().local.available, true);
    assert.equal(before.json().local.accountId, null);

    const created = await ctx.api('POST', '/api/accounts', { name: '我的微信' });
    assert.equal(created.statusCode, 201);
    const account = created.json().account;
    assert.equal(account.name, '我的微信');
    assert.equal(account.adapter, 'sidecar');
    assert.equal(account.adapterConfig.baseUrl, 'http://127.0.0.1:19991');
    assert.equal(account.adapterConfig.apiKey, 'local-sidecar-test-key');
    assert.equal(account.profile, 'balanced');
    assert.equal(typeof account.warmupStartedAt, 'number');

    const after = await ctx.api('GET', '/api/onboarding');
    assert.equal(after.json().local.accountId, account.id);

    const duplicate = await ctx.api('POST', '/api/accounts', { name: '第二个微信' });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error.code, 'local_account_exists');
    assert.equal(duplicate.json().error.details.accountId, account.id);
    assert.equal(ctx.bridge.accounts.list().length, 1);
  } finally {
    await ctx.close();
  }
});

test('非本地模式：未提供适配器时拒绝创建账号', async () => {
  const ctx = await createTestApp({ overrides: { localSidecarUrl: undefined, localSidecarApiKey: undefined } });
  try {
    const info = await ctx.api('GET', '/api/onboarding');
    assert.equal(info.statusCode, 200);
    assert.equal(info.json().local.available, false);
    const created = await ctx.api('POST', '/api/accounts', { name: '无适配器' });
    assert.equal(created.statusCode, 422);
    assert.equal(created.json().error.code, 'adapter_required');
  } finally {
    await ctx.close();
  }
});

test('扫码登录：启动本机登录助手、轮询状态、代理二维码并在取消时结束子进程', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wxbridge-login-fake-'));
  const port = await freePort();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=', 'base64');
  const script = path.join(dir, 'fake-login.mjs');
  writeFileSync(script, `
import http from 'node:http';
const qr = Buffer.from(${JSON.stringify(png.toString('base64'))}, 'base64');
const server = http.createServer((req, res) => {
  if (req.url === '/state') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ authenticated: false, message: '请用手机微信扫一扫并确认登录' }));
    return;
  }
  if (req.url === '/qr.png') {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': qr.length });
    res.end(req.method === 'HEAD' ? undefined : qr);
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(${port}, '127.0.0.1');
const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 150).unref(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
`);
  const ctx = await createTestApp({
    overrides: {
      localSidecarUrl: 'http://127.0.0.1:19991',
      localSidecarApiKey: 'local-sidecar-test-key',
      localCliEntry: script,
      localLoginUrl: `http://127.0.0.1:${port}`,
    },
  });
  try {
    const started = await ctx.api('POST', '/api/onboarding/login', { forceQr: true });
    assert.equal(started.statusCode, 200);
    const waiting = await waitFor(async () => {
      const response = await ctx.api('GET', '/api/onboarding/login');
      const login = response.json().login;
      return login.status === 'waiting' && login.qrReady ? login : null;
    }, 5000);
    assert.equal(waiting.authenticated, false);
    assert.equal(waiting.available, true);

    const qrResponse = await ctx.api('GET', '/api/onboarding/login/qr.png');
    assert.equal(qrResponse.statusCode, 200);
    assert.match(String(qrResponse.headers['content-type']), /^image\/png/);
    assert.deepEqual(qrResponse.rawPayload.subarray(0, 8), png.subarray(0, 8));

    const cancelled = await ctx.api('DELETE', '/api/onboarding/login');
    assert.equal(cancelled.statusCode, 200);
    assert.equal(cancelled.json().login.status, 'cancelled');
    const final = await ctx.api('GET', '/api/onboarding/login');
    assert.equal(final.json().login.status, 'cancelled');
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
