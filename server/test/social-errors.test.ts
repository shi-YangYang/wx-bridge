import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeNativeApi, createTestApp, waitFor } from './helpers.js';

test('原生错误归一化：非公众号链接的 article 错误保留业务码/状态且不暴露原始 JSON', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '错误归一化', adapter: 'native-api',
      adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'sc-key' },
      profile: 'balanced', warmupStartedAt: null,
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName === '/moments' && body.action === 'article') {
        return { status: 200, body: { ok: false, error: { code: 'article_link_required', message: 'daemon request failed (409 Conflict): article_link_required', retryable: false } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    const res = await ctx.api('GET', `/api/moments/m-link-only/article?accountId=${accountId}`);
    assert.equal(res.statusCode, 409, res.body);
    const error = res.json().error;
    assert.equal(error.code, 'article_link_required');
    assert.equal(error.message, '这条分享不含可读取的公众号文章，请直接打开原链接');
    assert.equal(String(error.message).includes('{'), false);
    assert.equal(String(error.message).includes('daemon request failed'), false);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

async function setupSocial() {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  const created = await ctx.api('POST', '/api/accounts', {
    name: '幂等边界', adapter: 'native-api',
    adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'sc-key' },
    profile: 'balanced', warmupStartedAt: null,
  });
  assert.equal(created.statusCode, 201, created.body);
  const accountId = created.json().account.id as string;
  await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
  return { nativeApi, ctx, accountId };
}

test('社交幂等键绑定动作/域/目标/请求体，unknown 同键重试 409 且不重放旧结果', async () => {
  const { nativeApi, ctx, accountId } = await setupSocial();
  try {
    let renameCalls = 0;
    let announceCalls = 0;
    let commentCalls = 0;
    let postCalls = 0;
    let uncertain = false;
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName === '/groups' && body.action === 'rename') {
        renameCalls += 1;
        return { status: 200, body: { ok: true, action: 'rename', result: { state: 'completed', renamed: body.payload.name } } };
      }
      if (pathName === '/groups' && body.action === 'announce') {
        announceCalls += 1;
        return { status: 200, body: { ok: true, action: 'announce', result: { state: 'completed' } } };
      }
      if (pathName === '/moments' && body.action === 'comment') {
        commentCalls += 1;
        return { status: 200, body: { ok: true, action: 'comment', result: { state: 'completed', commentId: 'c-1' } } };
      }
      if (pathName === '/moments' && body.action === 'post') {
        postCalls += 1;
        if (uncertain) {
          return { status: 200, body: { ok: false, error: { code: 'timeout', message: '等待发布结果超时' } } };
        }
        return { status: 200, body: { ok: true, action: 'post', result: { state: 'completed', momentId: 'm-ok' } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    const totalWrites = () => renameCalls + announceCalls + commentCalls + postCalls;

    const first = await ctx.api('POST', '/api/groups/room1@chatroom/rename', {
      accountId, name: '群一', idempotencyKey: 'idem-shared',
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().state, 'completed');
    assert.equal(renameCalls, 1);
    const writesAfterFirst = totalWrites();
    const conflicts: Array<[string, Awaited<ReturnType<typeof ctx.api>>]> = [
      ['action', await ctx.api('POST', '/api/groups/room1@chatroom/announcement', { accountId, text: '公告', idempotencyKey: 'idem-shared' })],
      ['domain', await ctx.api('POST', '/api/moments/m1/comments', { accountId, text: '评论', idempotencyKey: 'idem-shared' })],
      ['target', await ctx.api('POST', '/api/groups/room2@chatroom/rename', { accountId, name: '群一', idempotencyKey: 'idem-shared' })],
      ['body', await ctx.api('POST', '/api/groups/room1@chatroom/rename', { accountId, name: '群二', idempotencyKey: 'idem-shared' })],
    ];
    for (const [label, response] of conflicts) {
      assert.equal(response.statusCode, 409, `${label}: ${response.body}`);
      assert.equal(response.json().error.code, 'idempotency_conflict', label);
      assert.equal(response.json().error.details.status, 'completed', label);
    }
    assert.equal(totalWrites(), writesAfterFirst, '幂等冲突请求不能触达 Native API');

    const replay = await ctx.api('POST', '/api/groups/room1@chatroom/rename', {
      accountId, name: '群一', idempotencyKey: 'idem-shared',
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().renamed, '群一');
    assert.equal(totalWrites(), writesAfterFirst);

    uncertain = true;
    const failed = await ctx.api('POST', '/api/moments', {
      accountId, text: '结果未知的动态', idempotencyKey: 'idem-unknown',
    });
    assert.equal(failed.statusCode, 503, failed.body);
    assert.equal(failed.json().error.code, 'timeout');
    assert.equal(failed.json().error.details.status, 'unknown');
    assert.equal(failed.json().error.details.outcomeUnknown, true);
    assert.equal(postCalls, 1);
    const actionId = failed.json().error.details.actionId as string;
    // 即使后端已恢复正常，unknown 记录也不能被同键重放为成功。
    uncertain = false;
    const retry = await ctx.api('POST', '/api/moments', {
      accountId, text: '结果未知的动态', idempotencyKey: 'idem-unknown',
    });
    assert.equal(retry.statusCode, 409, retry.body);
    assert.equal(retry.json().error.code, 'timeout');
    assert.equal(retry.json().error.details.status, 'unknown');
    assert.equal(postCalls, 1, 'unknown 同键重试不能再次调用 Native API');
    const action = await ctx.api('GET', `/api/social/actions/${actionId}?accountId=${accountId}`);
    assert.equal(action.json().action.status, 'unknown');
    assert.equal(action.json().action.result, null);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});
