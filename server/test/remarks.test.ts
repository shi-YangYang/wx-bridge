import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeNativeApi, createTestApp, waitFor } from './helpers.js';

async function register(ctx: Awaited<ReturnType<typeof createTestApp>>, nativeApi: FakeNativeApi) {
  const created = await ctx.api('POST', '/api/accounts', {
    name: '备注测试号',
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

test('备注名优先：朋友圈/点赞/评论/互动/群成员/好友申请统一覆盖真实昵称，并保留分页游标透传', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    const accountId = await register(ctx, nativeApi);
    // 先写入一条使用真实昵称的旧消息，验证联系人目录同步后会回写会话名与发送者名
    ctx.bridge.messages.ingest(accountId, {
      externalId: 'legacy-raw-name',
      conversationId: 'wxid_remark_a',
      conversationName: '真实昵称甲',
      conversationType: 'private',
      senderId: 'wxid_remark_a',
      senderName: '真实昵称甲',
      direction: 'in',
      kind: 'text',
      content: '旧消息正文',
      createdAt: ctx.clock.now() - 5000,
    } as any);

    const calls: Array<{ path: string; body: any }> = [];
    nativeApi.protocolHandler = (_method, pathName, body) => {
      calls.push({ path: pathName, body });
      if (pathName === '/contacts' && body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [
          { id: 'wxid_remark_a', displayName: '真实昵称甲', nickname: '真实昵称甲', remark: '重要客户甲', alias: 'ali_a' },
          { id: 'wxid_remark_b', displayName: '真实昵称乙', nickname: '真实昵称乙', remark: '', alias: 'ali_b' },
          { id: 'wxid_remark_c', displayName: '真实昵称丙', nickname: '真实昵称丙', remark: '家人丙', alias: '' },
        ], nextCursor: null } } };
      }
      if (pathName === '/moments' && body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [{
          id: 'm-1', author: 'wxid_remark_a', authorName: '真实昵称甲', text: '动态正文',
          likes: [{ user: 'wxid_remark_a', name: '真实昵称甲', at: 1 }, { user: 'wxid_remark_b', name: '真实昵称乙', at: 2 }],
          comments: [{ id: 'c-1', user: 'wxid_remark_a', name: '真实昵称甲', text: '评论', replyTo: 'wxid_remark_c', replyToName: '真实昵称丙' }],
        }], next: 'cursor-m-older', notice: null } } };
      }
      if (pathName === '/moments' && body.action === 'notices') {
        return { status: 200, body: { ok: true, action: 'notices', result: { items: [{ id: 'n-1', kind: 'like', user: 'wxid_remark_a', name: '真实昵称甲' }], next: null } } };
      }
      if (pathName === '/groups' && body.action === 'members-list') {
        return { status: 200, body: { ok: true, action: 'members-list', result: { items: [
          { username: 'wxid_remark_a', displayName: '真实昵称甲' },
          { username: 'wxid_remark_unknown', displayName: '无备注成员' },
        ], nextCursor: null } } };
      }
      if (pathName === '/friend-requests' && body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [
          { id: 'req-1', peerId: 'wxid_remark_c', displayName: '真实昵称丙', state: 'pending', direction: 'incoming' },
        ], nextCursor: null } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };

    const contacts = await ctx.api('GET', `/api/contacts?accountId=${accountId}&limit=100`);
    assert.equal(contacts.statusCode, 200, contacts.body);
    assert.equal(contacts.json().items[0].remark, '重要客户甲');
    // 目录同步回写已有消息/会话名
    const stored = ctx.bridge.messages.list({ accountId, conversationId: 'wxid_remark_a' });
    assert.equal(stored[0].conversationName, '重要客户甲');
    assert.equal(stored[0].senderName, '重要客户甲');
    const conversations = ctx.bridge.messages.listConversations(accountId);
    assert.equal(conversations.find((c) => c.conversationId === 'wxid_remark_a')?.name, '重要客户甲');

    const moments = await ctx.api('GET', `/api/moments?accountId=${accountId}&limit=2&before=cursor-in`);
    assert.equal(moments.statusCode, 200, moments.body);
    const listCall = calls.find((call) => call.body.action === 'list' && call.path === '/moments');
    assert.deepEqual(listCall?.body.payload, { limit: 2, before: 'cursor-in', pinned: false, refresh: false });
    const page = moments.json();
    assert.equal(page.next, 'cursor-m-older');
    const post = page.items[0];
    assert.equal(post.authorName, '重要客户甲');
    assert.deepEqual(post.likes.map((l: any) => l.name), ['重要客户甲', '真实昵称乙']);
    assert.equal(post.comments[0].name, '重要客户甲');
    assert.equal(post.comments[0].replyToName, '家人丙');

    const notices = await ctx.api('GET', `/api/moments/notices?accountId=${accountId}&limit=10`);
    assert.equal(notices.json().items[0].name, '重要客户甲');
    const members = await ctx.api('GET', `/api/groups/group-1/members?accountId=${accountId}&limit=10`);
    assert.equal(members.statusCode, 200, members.body);
    assert.equal(members.json().items[0].displayName, '重要客户甲');
    assert.equal(members.json().items[1].displayName, '无备注成员');
    const requests = await ctx.api('GET', `/api/friend-requests?accountId=${accountId}`);
    assert.equal(requests.statusCode, 200, requests.body);
    assert.equal(requests.json().items[0].displayName, '家人丙');
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});

test('联系人备注自动同步：上线后无需打开社交页即可同步目录，无备注时保留真实显示名', async () => {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  try {
    let remarkValue = '自动同步备注';
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName === '/contacts' && body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [
          { id: 'wxid_auto_remark', displayName: '真实昵称', nickname: '真实昵称', remark: remarkValue },
          { id: 'wxid_auto_plain', displayName: '真实无备注', nickname: '真实无备注', remark: '' },
        ], nextCursor: null } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    const accountId = await register(ctx, nativeApi);
    await waitFor(() => ctx.bridge.messages.remarkDirectory(accountId).get('wxid_auto_remark') === '自动同步备注');
    assert.equal(ctx.bridge.messages.remarkDirectory(accountId).get('wxid_auto_plain'), undefined);

    // 幂等：相同目录重复同步不写联系人、不重复广播 social 事件（否则前端订阅后会刷新风暴）
    let directoryEvents = 0;
    const unsubscribe = ctx.bridge.events.subscribe((event) => {
      if (event.type === 'social' && (event.data as { action?: string } | null)?.action === 'directory.updated') directoryEvents += 1;
    });
    try {
      const same = await ctx.api('GET', `/api/contacts?accountId=${accountId}&limit=100`);
      assert.equal(same.statusCode, 200, same.body);
      assert.equal(directoryEvents, 0);
      remarkValue = '新备注';
      const updated = await ctx.api('GET', `/api/contacts?accountId=${accountId}&limit=100`);
      assert.equal(updated.statusCode, 200, updated.body);
      assert.equal(directoryEvents, 1);
      assert.equal(ctx.bridge.messages.remarkDirectory(accountId).get('wxid_auto_remark'), '新备注');
      await ctx.api('GET', `/api/contacts?accountId=${accountId}&limit=100`);
      assert.equal(directoryEvents, 1, '没有实际变化时不应再次广播 social 事件');
    } finally {
      unsubscribe();
    }
  } finally {
    await ctx.close();
    await nativeApi.close();
  }
});
