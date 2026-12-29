import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeNativeApi, createTestApp, waitFor } from './helpers.js';

async function register(ctx: Awaited<ReturnType<typeof createTestApp>>, nativeApi: FakeNativeApi): Promise<string> {
  const created = await ctx.api('POST', '/api/accounts', {
    name: '联系人同步测试号',
    adapter: 'native-api',
    adapterConfig: { baseUrl: nativeApi.baseUrl, apiKey: 'sc-key' },
    profile: 'balanced',
    warmupStartedAt: null,
  });
  assert.equal(created.statusCode, 201, created.body);
  const accountId = created.json().account.id as string;
  await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online');
  return accountId;
}

test('联系人目录同步：完整分页后按权威快照删除远端已移除联系人、更新备注；部分快照不误删', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    let directory: Array<Record<string, unknown>> = [
      { id: 'wxid_a', nickname: '真实昵称A', remark: '旧备注A' },
      { id: 'wxid_b', nickname: '真实昵称B', remark: '' },
      { id: 'wxid_c', nickname: '真实昵称C', remark: '备注C' },
    ];
    const listCalls: any[] = [];
    let partialCoverage = false;
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName === '/contacts' && body.action === 'list') {
        listCalls.push(body);
        const limit = Number(body.payload?.limit ?? 50);
        if (limit === 1) {
          // 模拟 /api/contacts?limit=1 的单页读取：非完整目录，不能触发删除。
          return {
            status: 200,
            body: { ok: true, action: 'list', result: { items: [directory[0]], nextCursor: 'partial-more' } },
          };
        }
        const offset = Number(body.payload?.cursor ?? 0);
        const pageSize = 2;
        const items = directory.slice(offset, offset + pageSize);
        const next = offset + pageSize < directory.length ? String(offset + pageSize) : null;
        return {
          status: 200,
          body: {
            ok: true,
            action: 'list',
            result: { items, nextCursor: next, ...(partialCoverage ? { coverage: { partial: true } } : {}) },
          },
        };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    const accountId = await register(ctx, nativeApi);
    await waitFor(() => ctx.bridge.messages.listContacts(accountId).length === 3);
    assert.deepEqual(
      ctx.bridge.messages.listContacts(accountId).map((contact) => contact.id).sort(),
      ['wxid_a', 'wxid_b', 'wxid_c'],
    );
    // 分页拉全：按 nextCursor 继续读取第二页，而不是只取第一页。
    const fullCalls = listCalls.filter((call) => Number(call.payload?.limit ?? 0) !== 1);
    assert.ok(fullCalls.length >= 2, `应有分页读取，实际调用 ${fullCalls.length} 次`);
    assert.equal(fullCalls[0].payload.cursor, undefined);
    assert.equal(fullCalls[1].payload.cursor, '2');

    // 先写入一条使用真实昵称的消息，验证后续备注更新会回写消息显示名。
    ctx.bridge.messages.ingest(accountId, {
      externalId: 'contacts-sync-1',
      conversationId: 'wxid_a',
      conversationName: '真实昵称A',
      conversationType: 'private',
      senderId: 'wxid_a',
      senderName: '真实昵称A',
      direction: 'in',
      kind: 'text',
      content: '旧消息',
      createdAt: ctx.clock.now() - 1000,
    } as any);
    assert.equal(ctx.bridge.messages.list({ accountId, conversationId: 'wxid_a' })[0]?.senderName, '真实昵称A');

    // 远端变化：A 改备注、B 被删除、新增 D。
    directory = [
      { id: 'wxid_a', nickname: '真实昵称A', remark: '新备注A' },
      { id: 'wxid_b', deleted: true }, // NativePage tombstone：已删除资源不进入目录
      { id: 'wxid_c', nickname: '真实昵称C', remark: '备注C' },
      { id: 'wxid_d', nickname: '真实昵称D', remark: '' },
    ];
    await ctx.bridge.runtime.refreshContactDirectory(accountId, true);
    const after = ctx.bridge.messages.listContacts(accountId);
    assert.deepEqual(after.map((contact) => contact.id).sort(), ['wxid_a', 'wxid_c', 'wxid_d']);
    assert.equal(after.find((contact) => contact.id === 'wxid_a')?.remark, '新备注A');
    const stored = ctx.bridge.messages.list({ accountId, conversationId: 'wxid_a' });
    assert.equal(stored[0].conversationName, '新备注A');
    assert.equal(stored[0].senderName, '新备注A');

    // 非完整快照（单页 + nextCursor 未结束）只做 upsert，不能删掉本地其余联系人。
    const partial = await ctx.api('GET', `/api/contacts?accountId=${accountId}&limit=1`);
    assert.equal(partial.statusCode, 200, partial.body);
    assert.equal(partial.json().items.length, 1);
    assert.deepEqual(
      ctx.bridge.messages.listContacts(accountId).map((contact) => contact.id).sort(),
      ['wxid_a', 'wxid_c', 'wxid_d'],
    );

    // 覆盖不完整（coverage.partial=true）时即使翻到最后一页也不视为权威快照，不删除本地联系人。
    partialCoverage = true;
    directory = [{ id: 'wxid_a', nickname: '真实昵称A', remark: '新备注A' }];
    await ctx.bridge.runtime.refreshContactDirectory(accountId, true);
    assert.deepEqual(
      ctx.bridge.messages.listContacts(accountId).map((contact) => contact.id).sort(),
      ['wxid_a', 'wxid_c', 'wxid_d'],
    );
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('联系人目录同步：分页拉全超过 500 条，不再被单页/500 条截断', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    const total = 620;
    const directory = Array.from({ length: total }, (_, index) => ({
      id: `wxid_bulk_${String(index).padStart(4, '0')}`,
      nickname: `批量用户${index}`,
      remark: index % 7 === 0 ? `备注${index}` : '',
    }));
    let calls = 0;
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName === '/contacts' && body.action === 'list') {
        calls += 1;
        const offset = Number(body.payload?.cursor ?? 0);
        const items = directory.slice(offset, offset + 200);
        const next = offset + 200 < directory.length ? String(offset + 200) : null;
        return { status: 200, body: { ok: true, action: 'list', result: { items, nextCursor: next } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    const accountId = await register(ctx, nativeApi);
    await waitFor(() => ctx.bridge.messages.listContacts(accountId).length === total, 8000);
    assert.equal(calls, 4);
    const stored = ctx.bridge.messages.listContacts(accountId);
    assert.equal(stored.length, total);
    assert.equal(stored.find((contact) => contact.id === 'wxid_bulk_0007')?.remark, '备注7');
    assert.equal(stored.find((contact) => contact.id === 'wxid_bulk_0006')?.remark, null);
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('联系人 sync：原生同步完成后分页刷新本地目录并清理远端已删除联系人', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    let directory = [
      { id: 'wxid_sync_a', nickname: '同步甲', remark: '备注甲' },
      { id: 'wxid_sync_b', nickname: '同步乙', remark: '' },
    ];
    const actions: string[] = [];
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName !== '/contacts') return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
      actions.push(String(body.action));
      if (body.action === 'sync') {
        return { status: 200, body: { ok: true, action: 'sync', result: { state: 'completed' } } };
      }
      if (body.action === 'list') {
        return {
          status: 200,
          body: {
            ok: true,
            action: 'list',
            result: {
              items: directory.slice(0, 1),
              nextCursor: directory.length > 1 ? 'page-2' : null,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    // 第二页根据游标返回其余联系人（重新注册 handler 的简单分页实现）。
    const firstHandler = nativeApi.protocolHandler;
    nativeApi.protocolHandler = (method, pathName, body) => {
      if (pathName === '/contacts' && body.action === 'list' && body.payload?.cursor === 'page-2') {
        actions.push('list');
        return {
          status: 200,
          body: { ok: true, action: 'list', result: { items: directory.slice(1), nextCursor: null } },
        };
      }
      return firstHandler(method, pathName, body);
    };
    const accountId = await register(ctx, nativeApi);
    await waitFor(() => ctx.bridge.messages.listContacts(accountId).length === 2);
    assert.deepEqual(ctx.bridge.messages.listContacts(accountId).map((item) => item.id).sort(), ['wxid_sync_a', 'wxid_sync_b']);

    directory = [
      { id: 'wxid_sync_a', nickname: '同步甲', remark: '新备注甲' },
      { id: 'wxid_sync_c', nickname: '同步丙', remark: '' },
    ];
    const sync = await ctx.api('POST', '/api/contacts/sync', { accountId });
    assert.equal(sync.statusCode, 200, sync.body);
    assert.equal(sync.json().state, 'completed');
    assert.ok(actions.includes('sync'), '应调用原生 contacts sync');
    const after = ctx.bridge.messages.listContacts(accountId);
    assert.deepEqual(after.map((item) => item.id).sort(), ['wxid_sync_a', 'wxid_sync_c']);
    assert.equal(after.find((item) => item.id === 'wxid_sync_a')?.remark, '新备注甲');
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});
