import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeNativeApi, createTestApp, waitFor } from './helpers.js';

async function setup(extraCapabilities: Record<string, unknown> = {}) {
  const nativeApi = await FakeNativeApi.start();
  nativeApi.capabilities = { ...nativeApi.capabilities, ...extraCapabilities };
  const ctx = await createTestApp();
  const created = await ctx.api('POST', '/api/accounts', {
    name: '原生扩展测试',
    adapter: 'native-api',
    adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'sc-key' },
    profile: 'balanced',
    warmupStartedAt: null,
  });
  assert.equal(created.statusCode, 201, created.body);
  const accountId = created.json().account.id as string;
  await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
  return { nativeApi, ctx, accountId };
}

test('原生扩展协议：能力发现、只读域代理与参数/域名白名单', async () => {
  const { nativeApi, ctx, accountId } = await setup({
    nativeExtensions: {
      domains: { me: ['get', 'qr'], favorites: ['list'], transfers: ['list'], miniprogram: ['info'], messages: ['transcribe'], 'account-operations': ['get'] },
      writes: { me: ['set'] },
    },
  });
  try {
    const calls: Array<{ path: string; body: any }> = [];
    nativeApi.protocolHandler = (_method, pathName, body) => {
      calls.push({ path: pathName, body });
      if (pathName === '/native/me' && body.action === 'get') return { status: 200, body: { ok: true, action: 'get', result: { nickname: '小桥', signature: '你好' } } };
      if (pathName === '/native/favorites' && body.action === 'list') return { status: 200, body: { ok: true, action: 'list', result: { items: [{ id: 'fav-1' }], nextCursor: null } } };
      if (pathName === '/native/messages' && body.action === 'transcribe') return { status: 200, body: { ok: true, action: 'transcribe', result: { text: '你好' } } };
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'unsupported' } } };
    };
    const caps = await ctx.api('GET', `/api/native/capabilities?accountId=${accountId}`);
    assert.equal(caps.statusCode, 200, caps.body);
    assert.deepEqual(caps.json().domains, ['me', 'favorites', 'transfers', 'miniprogram', 'messages', 'chats', 'stickers', 'calls', 'media-jobs', 'account-operations']);
    assert.ok(caps.json().capabilities.nativeExtensions.domains.me.includes('get'));

    const profile = await ctx.api('POST', '/api/native/me/get', { accountId });
    assert.equal(profile.statusCode, 200, profile.body);
    assert.equal(profile.json().nickname, '小桥');
    const favs = await ctx.api('POST', '/api/native/favorites/list', { accountId, payload: { limit: 5, type: 'image' } });
    assert.equal(favs.statusCode, 200, favs.body);
    assert.equal(favs.json().items[0].id, 'fav-1');
    const nativeCalls = calls.filter((call) => call.path !== '/contacts');
    const transcript = await ctx.api('POST', '/api/native/messages/transcribe', { accountId, payload: { id: 'msg-1' } });
    assert.equal(transcript.statusCode, 200, transcript.body);
    assert.equal(transcript.json().text, '你好');
    nativeCalls.splice(0, nativeCalls.length, ...calls.filter((call) => call.path !== '/contacts'));
    assert.deepEqual(nativeCalls.map((c) => [c.path, c.body.action]), [['/native/me', 'get'], ['/native/favorites', 'list'], ['/native/messages', 'transcribe']]);
    assert.deepEqual(nativeCalls[1]?.body.payload, { limit: 5, type: 'image' });

    assert.equal((await ctx.api('POST', '/api/native/unknown/get', { accountId })).statusCode, 404);
    assert.equal((await ctx.api('POST', '/api/native/me/GET_BAD', { accountId })).statusCode, 400);
    assert.equal((await ctx.api('POST', '/api/native/me/get', { accountId, payload: [] })).statusCode, 400);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('原生扩展协议：新域只读代理与 sends-lookup 幂等键透传', async () => {
  const { nativeApi, ctx, accountId } = await setup();
  try {
    const captured: Array<{ path: string; body: any }> = [];
    nativeApi.protocolHandler = (_method, pathName, body) => {
      captured.push({ path: pathName, body });
      if (pathName === '/native/chats' && body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [{ id: 'filehelper', displayName: '文件传输助手' }] } } };
      }
      if (pathName === '/native/messages' && body.action === 'sends-lookup') {
        return { status: 200, body: { ok: true, action: 'sends-lookup', result: { id: 'send-1', state: 'accepted' } } };
      }
      if (pathName === '/native/stickers' && body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [] } } };
      }
      if (pathName === '/native/calls' && body.action === 'status') {
        return { status: 200, body: { ok: true, action: 'status', result: { currentCall: null } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'unsupported' } } };
    };
    const chats = await ctx.api('POST', '/api/native/chats/list', { accountId, payload: { limit: 5, kind: 'direct' } });
    assert.equal(chats.statusCode, 200, chats.body);
    assert.equal(chats.json().items[0].id, 'filehelper');
    assert.deepEqual(captured[0], { path: '/native/chats', body: { action: 'list', payload: { limit: 5, kind: 'direct' } } });

    const lookup = await ctx.api('POST', '/api/native/messages/sends-lookup', {
      accountId, payload: { idempotencyKey: 'lookup-key-1' },
    });
    assert.equal(lookup.statusCode, 200, lookup.body);
    assert.equal(lookup.json().id, 'send-1');
    assert.equal(captured[1]?.body.payload.idempotencyKey, 'lookup-key-1');
    assert.equal((await ctx.api('POST', '/api/native/stickers/list', { accountId })).statusCode, 200);
    assert.equal((await ctx.api('POST', '/api/native/calls/status', { accountId })).statusCode, 200);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('原生扩展协议：写动作审计/幂等重放，未知结果不盲重试', async () => {
  const { nativeApi, ctx, accountId } = await setup();
  try {
    let removeCalls = 0;
    let setCalls = 0;
    let addTextCalls = 0;
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName === '/native/favorites' && body.action === 'add-text') {
        addTextCalls += 1;
        return { status: 200, body: { ok: true, action: 'add-text', result: { state: 'completed', text: body.payload.text } } };
      }
      if (pathName === '/native/messages' && body.action === 'translate') {
        return { status: 200, body: { ok: false, error: { code: 'transient', message: '翻译结果未知' } } };
      }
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

    // 新协议写动作：收藏文本按幂等键复用响应，不重复请求 Native API
    const added = await ctx.api('POST', '/api/native/favorites/add-text', {
      accountId, payload: { text: '收藏一段文字' }, idempotencyKey: 'native-add-1',
    });
    assert.equal(added.statusCode, 200, added.body);
    assert.ok(added.json().actionId.startsWith('soc_'));
    const addedReplay = await ctx.api('POST', '/api/native/favorites/add-text', {
      accountId, payload: { text: '收藏一段文字' }, idempotencyKey: 'native-add-1',
    });
    assert.equal(addedReplay.statusCode, 200, addedReplay.body);
    assert.equal(addedReplay.json().replayed, true);
    assert.equal(addTextCalls, 1);

    // 新协议写动作：翻译超时返回 unknown，幂等重放不重复调用 Native API
    const translated = await ctx.api('POST', '/api/native/messages/translate', {
      accountId, payload: { id: 'msg-1', to: 'en' }, idempotencyKey: 'native-tr-1',
    });
    assert.equal(translated.statusCode, 503, translated.body);
    assert.equal(translated.json().error.details.status, 'unknown');
    const translateReplay = await ctx.api('POST', '/api/native/messages/translate', {
      accountId, payload: { id: 'msg-1', to: 'en' }, idempotencyKey: 'native-tr-1',
    });
    assert.equal(translateReplay.statusCode, 409, translateReplay.body);

    const actions = await ctx.api('GET', `/api/social/actions?accountId=${accountId}&limit=20`);
    assert.equal(actions.statusCode, 200, actions.body);
    const rows = actions.json().actions;
    assert.equal(rows.some((row: any) => row.domain === 'native/favorites' && row.action === 'remove' && row.status === 'completed'), true);
    assert.equal(rows.some((row: any) => row.domain === 'native/me' && row.action === 'set' && row.status === 'unknown'), true);
    assert.equal(rows.some((row: any) => row.domain === 'native/favorites' && row.action === 'add-text' && row.status === 'completed'), true);
    assert.equal(rows.some((row: any) => row.domain === 'native/messages' && row.action === 'translate' && row.status === 'unknown'), true);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});
