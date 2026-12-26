import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeSidecar, createTestApp, waitFor } from './helpers.js';

async function setup(extraCapabilities: Record<string, unknown> = {}) {
  const sidecar = await FakeSidecar.start();
  sidecar.capabilities = { ...sidecar.capabilities, ...extraCapabilities };
  const ctx = await createTestApp();
  const created = await ctx.api('POST', '/api/accounts', {
    name: '原生扩展测试',
    adapter: 'sidecar',
    adapterConfig: { baseUrl: sidecar.baseUrl, apiKey: 'sc-key' },
    profile: 'balanced',
    warmupStartedAt: null,
  });
  assert.equal(created.statusCode, 201, created.body);
  const accountId = created.json().account.id as string;
  await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
  return { sidecar, ctx, accountId };
}

test('原生扩展协议：能力发现、只读域代理与参数/域名白名单', async () => {
  const { sidecar, ctx, accountId } = await setup({
    nativeExtensions: {
      domains: { me: ['get', 'qr'], favorites: ['list'], transfers: ['list'], miniprogram: ['info'], 'account-operations': ['get'] },
      writes: { me: ['set'] },
    },
  });
  try {
    const calls: Array<{ path: string; body: any }> = [];
    sidecar.protocolHandler = (_method, pathName, body) => {
      calls.push({ path: pathName, body });
      if (pathName === '/native/me' && body.action === 'get') return { status: 200, body: { ok: true, action: 'get', result: { nickname: '小桥', signature: '你好' } } };
      if (pathName === '/native/favorites' && body.action === 'list') return { status: 200, body: { ok: true, action: 'list', result: { items: [{ id: 'fav-1' }], nextCursor: null } } };
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'unsupported' } } };
    };
    const caps = await ctx.api('GET', `/api/native/capabilities?accountId=${accountId}`);
    assert.equal(caps.statusCode, 200, caps.body);
    assert.deepEqual(caps.json().domains, ['me', 'favorites', 'transfers', 'miniprogram', 'account-operations']);
    assert.ok(caps.json().capabilities.nativeExtensions.domains.me.includes('get'));

    const profile = await ctx.api('POST', '/api/native/me/get', { accountId });
    assert.equal(profile.statusCode, 200, profile.body);
    assert.equal(profile.json().nickname, '小桥');
    const favs = await ctx.api('POST', '/api/native/favorites/list', { accountId, payload: { limit: 5, type: 'image' } });
    assert.equal(favs.statusCode, 200, favs.body);
    assert.equal(favs.json().items[0].id, 'fav-1');
    assert.deepEqual(calls.map((c) => [c.path, c.body.action]), [['/native/me', 'get'], ['/native/favorites', 'list']]);
    assert.deepEqual(calls[1]?.body.payload, { limit: 5, type: 'image' });

    assert.equal((await ctx.api('POST', '/api/native/unknown/get', { accountId })).statusCode, 404);
    assert.equal((await ctx.api('POST', '/api/native/me/GET_BAD', { accountId })).statusCode, 400);
    assert.equal((await ctx.api('POST', '/api/native/me/get', { accountId, payload: [] })).statusCode, 400);
  } finally {
    await sidecar.close();
    await ctx.close();
  }
});

test('原生扩展协议：写动作审计/幂等重放，未知结果不盲重试', async () => {
  const { sidecar, ctx, accountId } = await setup();
  try {
    let removeCalls = 0;
    let setCalls = 0;
    sidecar.protocolHandler = (_method, pathName, body) => {
      if (pathName === '/native/favorites' && body.action === 'remove') {
        removeCalls += 1;
        return { status: 200, body: { ok: true, action: 'remove', result: { removed: body.payload.ids } } };
      }
      if (pathName === '/native/me' && body.action === 'set') {
        setCalls += 1;
        return { status: 200, body: { ok: false, error: { code: 'transient', message: 'wx 命令超时' } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'unsupported' } } };
    };
    const removed = await ctx.api('POST', '/api/native/favorites/remove', {
      accountId, payload: { ids: ['fav-1', 'fav-2'] }, idempotencyKey: 'native-rm-1',
    });
    assert.equal(removed.statusCode, 200, removed.body);
    assert.deepEqual(removed.json().removed, ['fav-1', 'fav-2']);
    assert.ok(removed.json().actionId.startsWith('soc_'));
    const replay = await ctx.api('POST', '/api/native/favorites/remove', {
      accountId, payload: { ids: ['fav-1', 'fav-2'] }, idempotencyKey: 'native-rm-1',
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().replayed, true);
    assert.equal(removeCalls, 1);

    const set = await ctx.api('POST', '/api/native/me/set', {
      accountId, payload: { nickname: '新昵称' }, idempotencyKey: 'native-profile-1',
    });
    assert.equal(set.statusCode, 503, set.body);
    const err = set.json().error;
    assert.equal(err.code, 'transient');
    assert.equal(err.details.status, 'unknown');
    const retry = await ctx.api('POST', '/api/native/me/set', {
      accountId, payload: { nickname: '新昵称' }, idempotencyKey: 'native-profile-1',
    });
    assert.equal(retry.statusCode, 409, retry.body);
    assert.equal(retry.json().error.code, 'transient');
    assert.equal(retry.json().error.details.status, 'unknown');
    assert.equal(setCalls, 1);

    const actions = await ctx.api('GET', `/api/social/actions?accountId=${accountId}&limit=20`);
    assert.equal(actions.statusCode, 200, actions.body);
    const rows = actions.json().actions;
    assert.equal(rows.some((row: any) => row.domain === 'native/favorites' && row.action === 'remove' && row.status === 'completed'), true);
    assert.equal(rows.some((row: any) => row.domain === 'native/me' && row.action === 'set' && row.status === 'unknown'), true);
  } finally {
    await sidecar.close();
    await ctx.close();
  }
});
