import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeSidecar, createTestApp, waitFor } from './helpers.js';

test('原生错误归一化：非公众号链接的 article 错误保留业务码/状态且不暴露原始 JSON', async () => {
  const sidecar = await FakeSidecar.start();
  const ctx = await createTestApp();
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '错误归一化', adapter: 'sidecar',
      adapterConfig: { baseUrl: sidecar.baseUrl, apiKey: 'sc-key' },
      profile: 'balanced', warmupStartedAt: null,
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
    sidecar.protocolHandler = (_method, pathName, body) => {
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
    await sidecar.close();
  }
});
