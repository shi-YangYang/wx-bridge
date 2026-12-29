import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN_TOKEN, createTestApp } from './helpers.js';

test('认证：healthz 公开、未认证 401、登录 Cookie、会话查询、登出、Bearer', async () => {
  const ctx = await createTestApp();
  try {
    const health = await ctx.app.inject({ method: 'GET', url: '/api/healthz' });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().ok, true);
    assert.equal(health.json().name, 'wx-bridge');
    const canonicalHealth = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(canonicalHealth.statusCode, 200);
    assert.equal(canonicalHealth.json().ok, true);

    const anonymous = await ctx.app.inject({ method: 'GET', url: '/api/accounts' });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(anonymous.json().error.code, 'unauthorized');
    for (const encoded of ['/%61pi/accounts', '/%61pi/auth/session', '/%61pi/events']) {
      const bypass = await ctx.app.inject({ method: 'GET', url: encoded });
      assert.equal(bypass.statusCode, 401, `${encoded} 不得绕过鉴权`);
      assert.equal(bypass.json().error.code, 'unauthorized');
    }

    const badLogin = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { token: 'wrong-token' } });
    assert.equal(badLogin.statusCode, 401);
    assert.equal(badLogin.json().error.code, 'invalid_token');
    const badPassword = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: '0000' } });
    assert.equal(badPassword.statusCode, 401);
    assert.equal(badPassword.json().error.code, 'invalid_token');
    const passwordLogin = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: '1234' } });
    assert.equal(passwordLogin.statusCode, 200);
    assert.equal(passwordLogin.json().authenticated, true);

    const login = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { token: ADMIN_TOKEN } });
    assert.equal(login.statusCode, 200);
    assert.equal(login.json().authenticated, true);
    const rawCookieHeader = login.headers['set-cookie'];
    const rawCookie = Array.isArray(rawCookieHeader) ? rawCookieHeader[0] : rawCookieHeader;
    assert.ok(rawCookie);
    assert.match(rawCookie, /wxbridge_session=/);
    assert.match(rawCookie, /HttpOnly/i);
    assert.match(rawCookie, /SameSite=Strict/i);
    const cookie = rawCookie.split(';')[0];

    const withCookie = await ctx.app.inject({ method: 'GET', url: '/api/accounts', headers: { cookie } });
    assert.equal(withCookie.statusCode, 200);
    assert.deepEqual(withCookie.json().accounts, []);

    const session = await ctx.app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie } });
    assert.equal(session.statusCode, 200);
    assert.equal(session.json().authenticated, true);
    // 只有健康检查与登录允许匿名；session / logout 同样需要认证
    const sessionAnon = await ctx.app.inject({ method: 'GET', url: '/api/auth/session' });
    assert.equal(sessionAnon.statusCode, 401);
    assert.equal(sessionAnon.json().error.code, 'unauthorized');
    const logoutAnon = await ctx.app.inject({ method: 'POST', url: '/api/auth/logout' });
    assert.equal(logoutAnon.statusCode, 401);

    const logout = await ctx.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    assert.equal(logout.statusCode, 200);
    const cleared = logout.headers['set-cookie'];
    const clearedRaw = Array.isArray(cleared) ? cleared[0] : cleared;
    assert.match(String(clearedRaw), /wxbridge_session=;/);

    const bearer = await ctx.api('GET', '/api/accounts');
    assert.equal(bearer.statusCode, 200);
    const wrongBearer = await ctx.app.inject({ method: 'GET', url: '/api/accounts', headers: { authorization: 'Bearer nope' } });
    assert.equal(wrongBearer.statusCode, 401);
  } finally {
    await ctx.close();
  }
});

test('认证：管理令牌自动生成写入文件（0600）且重启后复用', async () => {
  const { mkdtempSync, readFileSync, statSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const { buildApp } = await import('../src/app.js');
  const { loadConfig } = await import('../src/config.js');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'wxbridge-token-'));
  try {
    const config = loadConfig({ WX_BRIDGE_DATA_DIR: dataDir, WX_BRIDGE_LOG_LEVEL: 'silent' }, {
      dataDir,
      adminToken: undefined,
      logLevel: 'silent',
      enableMock: true,
      enableDevRoutes: true,
      isProduction: false,
    });
    const first = await buildApp({ config, startScheduler: false });
    const tokenFile = path.join(dataDir, 'admin-token.txt');
    const token = readFileSync(tokenFile, 'utf8').trim();
    assert.ok(token.length >= 32);
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(first.config.adminToken, token);
    await first.app.close();

    const second = await buildApp({ config, startScheduler: false });
    assert.equal(second.config.adminToken, token);
    await second.app.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('认证：生产环境禁用 mock 适配器；未知接口返回 JSON 404', async () => {
  const ctx = await createTestApp({ overrides: { enableMock: false, isProduction: true } });
  try {
    const res = await ctx.api('POST', '/api/accounts', { name: '模拟', adapter: 'mock' });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error.code, 'mock_disabled');

    const missing = await ctx.api('GET', '/api/does-not-exist');
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, 'not_found');

    const invalidJson = await ctx.app.inject({
      method: 'POST',
      url: '/api/accounts',
      payload: '{not json',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
    });
    assert.equal(invalidJson.statusCode, 400);
    assert.ok(invalidJson.json().error.code);
  } finally {
    await ctx.close();
  }
});


test('就绪探针 /readyz：匿名可访问；调度器运行且数据库可查返回 200，未启动调度器返回 503', async () => {
  const notStarted = await createTestApp();
  try {
    const liveness = await notStarted.app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(liveness.statusCode, 200);
    assert.equal(liveness.json().ok, true);
    const degraded = await notStarted.app.inject({ method: 'GET', url: '/readyz' });
    assert.equal(degraded.statusCode, 503);
    const body = degraded.json();
    assert.equal(body.ok, false);
    assert.equal(body.ready, false);
    assert.equal(body.name, 'wx-bridge');
    assert.deepEqual(body.checks, { database: true, scheduler: false });
    assert.equal(typeof body.uptimeSec, 'number');
    assert.equal(JSON.stringify(body).includes('token'), false);
  } finally {
    await notStarted.close();
  }

  const ready = await createTestApp({ startScheduler: true });
  try {
    const response = await ready.app.inject({ method: 'GET', url: '/readyz' });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.ok, true);
    assert.equal(body.ready, true);
    assert.equal(body.name, 'wx-bridge');
    assert.equal(body.checks.database, true);
    assert.equal(body.checks.scheduler, true);
    assert.match(String(response.headers['cache-control']), /no-store/);

    // 数据库不可查询时即使调度器仍标记运行也必须返回 503（就绪探针失败）。
    ready.bridge.db.close();
    const failed = await ready.app.inject({ method: 'GET', url: '/readyz' });
    assert.equal(failed.statusCode, 503);
    assert.equal(failed.json().ready, false);
    assert.equal(failed.json().checks.database, false);
    assert.equal(failed.json().checks.scheduler, true);
  } finally {
    await ready.close();
  }
});
