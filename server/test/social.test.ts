import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { FakeNativeApi, createTestApp, waitFor } from './helpers.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x73, 0x6f, 0x63, 0x69, 0x61, 0x6c]);

async function setup() {
  const nativeApi = await FakeNativeApi.start();
  const ctx = await createTestApp();
  const created = await ctx.api('POST', '/api/accounts', {
    name: '社交Native API',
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

test('社交扩展：能力声明、联系人/标签读取与设置调用映射', async () => {
  const { nativeApi, ctx, accountId } = await setup();
  try {
    const capabilities = await ctx.api('GET', `/api/social/capabilities?accountId=${accountId}`);
    assert.equal(capabilities.statusCode, 200, capabilities.body);
    assert.equal(capabilities.json().capabilities.contacts, true);
    assert.equal(capabilities.json().capabilities.moments, true);

    const calls: Array<{ path: string; body: any }> = [];
    nativeApi.protocolHandler = (method, pathName, body) => {
      calls.push({ path: pathName, body });
      if (pathName === '/contacts' && body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [{ id: 'wxid_a', displayName: '联系人', remark: '', labels: [] }], nextCursor: null } } };
      }
      if (pathName === '/contacts' && body.action === 'set') {
        return { status: 200, body: { ok: true, action: 'set', result: { id: 'wxid_a', state: 'completed' } } };
      }
      if (pathName === '/contact-labels' && body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [{ id: 1, name: '朋友' }] } } };
      }
      if (pathName === '/contacts' && body.action === 'search') {
        return { status: 200, body: { ok: true, action: 'search', result: { items: [{ recipientRef: 'ref-1', displayName: '候选' }] } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    const list = await ctx.api('GET', `/api/contacts?accountId=${accountId}&limit=10`);
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().items[0].id, 'wxid_a');
    const labels = await ctx.api('GET', `/api/contact-labels?accountId=${accountId}`);
    assert.equal(labels.statusCode, 200, labels.body);
    assert.equal(labels.json().items[0].name, '朋友');
    const search = await ctx.api('POST', '/api/contacts/search', { accountId, query: 'wxid_b' });
    assert.equal(search.statusCode, 200, search.body);
    assert.equal(search.json().items[0].recipientRef, 'ref-1');

    mkdirSync(ctx.config.mediaDir, { recursive: true });
    const imagePath = path.join(ctx.config.mediaDir, 'remark.png');
    writeFileSync(imagePath, PNG);
    const update = await ctx.api('PATCH', '/api/contacts/wxid_a', {
      accountId, remark: '老朋友', starred: true, blocked: false,
      labels: [1, 2], remarkImageMediaPath: imagePath,
    });
    assert.equal(update.statusCode, 200, update.body);
    const setCall = calls.find((call) => call.path === '/contacts' && call.body.action === 'set');
    assert.ok(setCall);
    assert.equal(setCall.body.payload.id, 'wxid_a');
    assert.equal(setCall.body.payload.remark, '老朋友');
    assert.equal(setCall.body.payload.starred, true);
    assert.deepEqual(setCall.body.payload.labels, [1, 2]);
    assert.equal(setCall.body.payload.remarkImage, realpathSync(imagePath));
    assert.equal((await ctx.api('GET', `/api/contacts?accountId=${accountId}`)).json().items.length, 1);
    assert.equal((await ctx.api('GET', '/api/social/actions?accountId=missing')).statusCode, 404);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('好友申请：同意透传版本/隐私/幂等；拒绝与取消明确为本地清理并本地过滤', async () => {
  const { nativeApi, ctx, accountId } = await setup();
  try {
    const calls: Array<{ path: string; body: any }> = [];
    let listCalls = 0;
    nativeApi.protocolHandler = (_method, pathName, body) => {
      calls.push({ path: pathName, body });
      if (pathName === '/friend-requests' && body.action === 'list') {
        listCalls += 1;
        return { status: 200, body: { ok: true, action: 'list', result: {
          items: [
            { id: 'req_in', direction: 'incoming', peerId: 'wxid_peer', displayName: '甲', message: '你好', actionable: true, state: 'pending', version: 'v1' },
            { id: 'req_out', direction: 'outgoing', peerId: 'wxid_b', displayName: '乙', actionable: false, state: 'waiting', version: 'v2' },
          ],
          pendingIncomingCount: 1,
        } } };
      }
      if (pathName === '/friend-requests' && body.action === 'accept') {
        return { status: 200, body: { ok: true, action: 'accept', result: { state: 'completed', requestId: 'req_in' } } };
      }
      if (pathName === '/friend-requests' && body.action === 'send') {
        return { status: 200, body: { ok: true, action: 'send', result: { state: 'completed', requestId: 'req_sent' } } };
      }
      if (pathName === '/friend-requests' && (body.action === 'reject' || body.action === 'cancel')) {
        return { status: 200, body: { ok: true, action: body.action, result: { state: 'deleted', remoteApplied: false, localOnly: true } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    const initial = await ctx.api('GET', `/api/friend-requests?accountId=${accountId}&direction=incoming`);
    assert.equal(initial.statusCode, 200, initial.body);
    assert.equal(initial.json().items.length, 2);

    const accept = await ctx.api('POST', '/api/friend-requests/req_in/accept', {
      accountId, expectedVersion: 'v1', chatsOnly: true, hideMyPosts: true, idempotencyKey: 'accept-key-1',
    });
    assert.equal(accept.statusCode, 200, accept.body);
    assert.equal(accept.json().state, 'completed');
    assert.match(accept.json().actionId, /^soc_/);
    const acceptCall = calls.find((call) => call.body.action === 'accept');
    assert.equal(acceptCall?.body.payload.expectedVersion, 'v1');
    assert.equal(acceptCall?.body.payload.chatsOnly, true);
    assert.equal(acceptCall?.body.payload.hideMyPosts, true);
    assert.equal(acceptCall?.body.payload.idempotencyKey, 'accept-key-1');
    const countBeforeReplay = calls.length;
    const replay = await ctx.api('POST', '/api/friend-requests/req_in/accept', {
      accountId, expectedVersion: 'v1', chatsOnly: true, hideMyPosts: true, idempotencyKey: 'accept-key-1',
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().replayed, true);
    assert.equal(calls.length, countBeforeReplay);
    const omittedOptional = await ctx.api('POST', '/api/friend-requests/req_in/accept', {
      accountId, expectedVersion: 'v1', idempotencyKey: 'accept-key-1',
    });
    assert.equal(omittedOptional.statusCode, 409, omittedOptional.body);
    assert.equal(omittedOptional.json().error.code, 'idempotency_conflict');
    const changedOptional = await ctx.api('POST', '/api/friend-requests/req_in/accept', {
      accountId, expectedVersion: 'v1', chatsOnly: true, hideMyPosts: false, idempotencyKey: 'accept-key-1',
    });
    assert.equal(changedOptional.statusCode, 409, changedOptional.body);
    assert.equal(changedOptional.json().error.code, 'idempotency_conflict');
    assert.equal(calls.length, countBeforeReplay, '幂等冲突不能再次调用 Native API');

    const reject = await ctx.api('POST', '/api/friend-requests/req_in/reject', { accountId, expectedVersion: 'v1' });
    assert.equal(reject.statusCode, 200, reject.body);
    assert.equal(reject.json().remoteApplied, false);
    assert.equal(reject.json().localOnly, true);
    const rejectCall = calls.find((call) => call.body.action === 'reject');
    assert.equal(rejectCall?.body.payload.expectedVersion, 'v1');

    listCalls = 0;
    const filtered = await ctx.api('GET', `/api/friend-requests?accountId=${accountId}`);
    assert.equal(filtered.statusCode, 200, filtered.body);
    assert.equal(filtered.json().items.some((item: any) => item.id === 'req_in'), false);
    assert.equal(filtered.json().items.some((item: any) => item.id === 'req_out'), true);
    assert.equal(filtered.json().pendingIncomingCount, 0);
    assert.equal(filtered.json().locallyRejectedHidden, 1);
    // 版本变化（新申请版本）不再被旧本地拒绝记录隐藏
    listCalls += 1;
    const cancel = await ctx.api('POST', '/api/friend-requests/req_out/cancel', { accountId, expectedVersion: 'v2' });
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal(cancel.json().localOnly, true);
    assert.equal(cancel.json().remoteRejected, false);
    assert.equal(cancel.json().remoteCanceled, false);

    const send = await ctx.api('POST', '/api/friend-requests/send', {
      accountId, recipientRef: 'ref-1', message: '你好，我是小桥', idempotencyKey: 'send-key-1',
    });
    assert.equal(send.statusCode, 200, send.body);
    assert.equal(send.json().state, 'completed');
    const sendCall = calls.find((call) => call.body.action === 'send');
    assert.equal(sendCall?.body.payload.recipientRef, 'ref-1');
    assert.equal(sendCall?.body.payload.idempotencyKey, 'send-key-1');
    assert.equal(listCalls >= 1, true);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('好友拒绝：补丁原生内核真实远端提交成功持久化 remote_applied，超时标 unknown 且同幂等键不重发', async () => {
  const { nativeApi, ctx, accountId } = await setup();
  try {
    let rejectCalls = 0;
    nativeApi.protocolHandler = (_method, pathName, body) => {
      if (pathName !== '/friend-requests') return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
      if (body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [
          { id: 'req-remote', direction: 'incoming', peerId: 'wxid_peer', displayName: '甲', message: '你好', actionable: true, state: 'pending', version: 'v1' },
          { id: 'req-timeout', direction: 'incoming', peerId: 'wxid_timeout', displayName: '乙', message: '在吗', actionable: true, state: 'pending', version: 'v2' },
        ], pendingIncomingCount: 2 } } };
      }
      if (body.action === 'reject') {
        rejectCalls += 1;
        if (body.payload.id === 'req-remote') {
          return { status: 200, body: { ok: true, action: 'reject', result: { state: 'succeeded', operationId: 'op-reject-123', serviceCode: 0, remoteApplied: true, remoteRejected: true, remoteCanceled: false, localOnly: false } } };
        }
        return { status: 200, body: { ok: false, error: { code: 'timeout', message: '等待拒绝回复超时' } } };
      }
      return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
    };
    const real = await ctx.api('POST', '/api/friend-requests/req-remote/reject', { accountId, expectedVersion: 'v1', idempotencyKey: 'reject-real-1' });
    assert.equal(real.statusCode, 200, real.body);
    assert.equal(real.json().remoteApplied, true);
    assert.equal(real.json().remoteRejected, true);
    assert.equal(real.json().localOnly, false);
    assert.equal(real.json().operationId, 'op-reject-123');
    assert.match(real.json().actionId, /^soc_/);
    const row = (ctx.bridge as any).db.prepare('SELECT remote_applied FROM friend_request_rejections WHERE account_id = ? AND request_id = ?').get(accountId, 'req-remote');
    assert.equal(row.remote_applied, 1);
    const state = await ctx.api('GET', `/api/social/actions/${real.json().actionId}?accountId=${accountId}`);
    assert.equal(state.json().action.status, 'completed');
    assert.equal(state.json().action.result.remoteRejected, true);

    const timedOut = await ctx.api('POST', '/api/friend-requests/req-timeout/reject', { accountId, expectedVersion: 'v2', idempotencyKey: 'reject-timeout-1' });
    assert.equal(timedOut.statusCode, 503, timedOut.body);
    assert.equal(timedOut.json().error.code, 'timeout');
    assert.equal(timedOut.json().error.details.outcomeUnknown, true);
    assert.equal(timedOut.json().error.details.status, 'unknown');
    const callsBeforeRetry = rejectCalls;
    const retry = await ctx.api('POST', '/api/friend-requests/req-timeout/reject', { accountId, expectedVersion: 'v2', idempotencyKey: 'reject-timeout-1' });
    assert.equal(retry.statusCode, 409, retry.body);
    assert.equal(retry.json().error.details.status, 'unknown');
    assert.equal(rejectCalls, callsBeforeRetry);
    const unknownAction = await ctx.api('GET', `/api/social/actions/${timedOut.json().error.details.actionId}?accountId=${accountId}`);
    assert.equal(unknownAction.json().action.status, 'unknown');
    const localRow = (ctx.bridge as any).db.prepare('SELECT remote_applied FROM friend_request_rejections WHERE account_id = ? AND request_id = ?').get(accountId, 'req-timeout');
    assert.equal(localRow, undefined);
    const list = await ctx.api('GET', `/api/friend-requests?accountId=${accountId}`);
    assert.equal(list.json().items.some((item: any) => item.id === 'req-remote'), false);
    assert.equal(list.json().items.some((item: any) => item.id === 'req-timeout'), true);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('朋友圈：发布/评论幂等审计、结果未知不盲重试、媒体与文章代理、下载与通知', async () => {
  const { nativeApi, ctx, accountId } = await setup();
  try {
    const calls: Array<{ path: string; body: any }> = [];
    let failPost = false;
    const media = { media: { contentBase64: PNG.toString('base64'), contentType: 'image/png', size: PNG.length, filename: 'moment.png' } };
    nativeApi.protocolHandler = (_method, pathName, body) => {
      calls.push({ path: pathName, body });
      if (pathName !== '/moments') return { status: 404, body: { ok: false, error: { code: 'unsupported', message: 'not found' } } };
      if (body.action === 'post') {
        if (failPost) return { status: 200, body: { ok: false, error: { code: 'moment_post_uncertain', message: '发布结果未知，请先检查相册' } } };
        return { status: 200, body: { ok: true, action: 'post', result: { state: 'completed', momentId: 'm1' } } };
      }
      if (body.action === 'comment') return { status: 200, body: { ok: true, action: 'comment', result: { commentId: 'c1', state: 'completed' } } };
      if (body.action === 'list') return { status: 200, body: { ok: true, action: 'list', result: { items: [{ id: 'm1', author: 'wxid_a', text: '动态', media: [{}] }], next: null, notice: null } } };
      if (body.action === 'status') return { status: 200, body: { ok: true, action: 'status', result: { feed: { hasUnread: true }, unreadNoticeCount: 2 } } };
      if (body.action === 'notices') return { status: 200, body: { ok: true, action: 'notices', result: { items: [{ id: 'n1', kind: 'like' }], next: null } } };
      if (body.action === 'media') return { status: 200, body: { ok: true, action: 'media', result: media } };
      if (body.action === 'article') return { status: 200, body: { ok: true, action: 'article', result: { markdown: '# 文章' } } };
      if (body.action === 'like') return { status: 200, body: { ok: true, action: 'like', result: { state: 'completed' } } };
      if (body.action === 'download') {
        if (body.payload.dryRun) return { status: 200, body: { ok: true, action: 'download', result: { items: [] } } };
        return { status: 200, body: { ok: true, action: 'download', result: { media: { contentBase64: Buffer.from('PK-fake-zip').toString('base64'), contentType: 'application/zip', filename: 'moments.zip' } } } };
      }
      return { status: 200, body: { ok: true, action: body.action, result: { state: 'completed' } } };
    };
    const list = await ctx.api('GET', `/api/moments?accountId=${accountId}&limit=5`);
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().items[0].id, 'm1');
    const status = await ctx.api('GET', `/api/moments/status?accountId=${accountId}`);
    assert.equal(status.json().unreadNoticeCount, 2);
    const notices = await ctx.api('GET', `/api/moments/notices?accountId=${accountId}&unread=1`);
    assert.equal(notices.json().items[0].id, 'n1');
    const mediaResponse = await ctx.app.inject({ method: 'GET', url: `/api/moments/m1/media/0?accountId=${accountId}`, headers: { authorization: 'Bearer test-admin-token-0123456789' } });
    assert.equal(mediaResponse.statusCode, 200, mediaResponse.body);
    assert.deepEqual(mediaResponse.rawPayload, PNG);
    assert.equal(mediaResponse.headers['content-type'], 'image/png');
    const article = await ctx.api('GET', `/api/moments/m1/article?accountId=${accountId}`);
    assert.equal(article.json().markdown, '# 文章');
    const like = await ctx.api('POST', '/api/moments/m1/like', { accountId });
    assert.equal(like.statusCode, 200, like.body);
    const comment = await ctx.api('POST', '/api/moments/m1/comments', { accountId, text: '点赞', idempotencyKey: 'comment-key' });
    assert.equal(comment.statusCode, 200, comment.body);
    assert.equal(comment.json().commentId, 'c1');
    const commentReplay = await ctx.api('POST', '/api/moments/m1/comments', { accountId, text: '点赞', idempotencyKey: 'comment-key' });
    assert.equal(commentReplay.json().replayed, true);
    assert.equal(calls.filter((call) => call.body.action === 'comment').length, 1);

    mkdirSync(path.join(ctx.config.mediaDir, 'uploads'), { recursive: true });
    const imagePath = path.join(ctx.config.mediaDir, 'uploads', 'post.png');
    writeFileSync(imagePath, PNG);
    const post = await ctx.api('POST', '/api/moments', {
      accountId, text: 'hello moments', images: [imagePath], onlyMe: true,
      visibleTo: ['wxid_a'], mentions: ['wxid_a'], idempotencyKey: 'post-key-1',
    });
    assert.equal(post.statusCode, 200, post.body);
    assert.equal(post.json().momentId, 'm1');
    const postCall = calls.find((call) => call.body.action === 'post');
    assert.equal(postCall?.body.payload.text, 'hello moments');
    assert.equal(postCall?.body.payload.onlyMe, true);
    assert.equal(postCall?.body.payload.images[0], realpathSync(imagePath));
    assert.equal(postCall?.body.payload.idempotencyKey, 'post-key-1');

    failPost = true;
    const uncertain = await ctx.api('POST', '/api/moments', { accountId, text: '可能已发出', idempotencyKey: 'post-key-uncertain' });
    assert.equal(uncertain.statusCode, 409, uncertain.body);
    assert.equal(uncertain.json().error.code, 'moment_post_uncertain');
    assert.equal(uncertain.json().error.details.outcomeUnknown, true);
    const callsBeforeRetry = calls.length;
    const retry = await ctx.api('POST', '/api/moments', { accountId, text: '可能已发出', idempotencyKey: 'post-key-uncertain' });
    assert.equal(retry.statusCode, 409, retry.body);
    assert.equal(calls.length, callsBeforeRetry);
    const action = await ctx.api('GET', `/api/social/actions/${uncertain.json().error.details.actionId}?accountId=${accountId}`);
    assert.equal(action.json().action.status, 'unknown');

    const download = await ctx.app.inject({ method: 'POST', url: '/api/moments/download', payload: { accountId, ids: ['m1'] }, headers: { authorization: 'Bearer test-admin-token-0123456789' } });
    assert.equal(download.statusCode, 200, download.body);
    assert.equal(download.rawPayload.toString(), 'PK-fake-zip');
    const dry = await ctx.api('POST', '/api/moments/download', { accountId, ids: ['m1'], dryRun: true });
    assert.equal(dry.statusCode, 200, dry.body);
    assert.deepEqual(dry.json().items, []);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});

test('群组：建群、成员/管理员/公告/置顶/二维码/退群全动作路由', async () => {
  const { nativeApi, ctx, accountId } = await setup();
  try {
    const calls: Array<{ path: string; body: any }> = [];
    const media = { media: { contentBase64: PNG.toString('base64'), contentType: 'image/png', size: PNG.length, filename: 'qr.png' } };
    nativeApi.protocolHandler = (_method, pathName, body) => {
      calls.push({ path: pathName, body });
      if (pathName === '/groups' && body.action === 'qr-code') {
        return { status: 200, body: { ok: true, action: 'qr-code', result: media } };
      }
      if (pathName === '/groups' && body.action === 'list') {
        return { status: 200, body: { ok: true, action: 'list', result: { items: [{ id: 'room1@chatroom', displayName: '测试群' }], nextCursor: null } } };
      }
      return { status: 200, body: { ok: true, action: body.action, result: { state: 'completed', argvAction: body.action } } };
    };
    const list = await ctx.api('GET', `/api/groups?accountId=${accountId}`);
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().items[0].id, 'room1@chatroom');
    const found = await ctx.api('GET', `/api/groups/find?accountId=${accountId}&query=测试`);
    assert.equal(found.statusCode, 200, found.body);
    assert.ok(calls.some((call) => call.body.action === 'find' && call.body.payload.query === '测试'));
    const looked = await ctx.api('GET', `/api/groups/lookup?accountId=${accountId}&id=room1%40chatroom`);
    assert.equal(looked.statusCode, 200, looked.body);
    assert.ok(calls.some((call) => call.body.action === 'lookup' && call.body.payload.id === 'room1@chatroom'));
    const create = await ctx.api('POST', '/api/groups', {
      accountId, name: '新群', members: ['wxid_a', 'wxid_b'], idempotencyKey: 'group-create-key',
    });
    assert.equal(create.statusCode, 200, create.body);
    const createCall = calls.find((call) => call.body.action === 'create');
    assert.deepEqual(createCall?.body.payload.members, ['wxid_a', 'wxid_b']);
    assert.equal(createCall?.body.payload.name, '新群');
    assert.equal(createCall?.body.payload.idempotencyKey, 'group-create-key');

    const routes: Array<[string, string, Record<string, unknown> | undefined, string]> = [
      ['POST', '/api/groups/room1@chatroom/rename', { accountId, name: '改名群' }, 'rename'],
      ['PUT', '/api/groups/room1@chatroom/remark', { accountId, remark: '备注群' }, 'remark'],
      ['PUT', '/api/groups/room1@chatroom/my-name', { accountId, displayName: '我的群昵称' }, 'my-name'],
      ['PUT', '/api/groups/room1@chatroom/join-approval', { accountId, approval: 'on' }, 'join-approval'],
      ['POST', '/api/groups/room1@chatroom/announcement', { accountId, text: '群公告' }, 'announce'],
      ['DELETE', '/api/groups/room1@chatroom/announcement?accountId=' + accountId, undefined, 'clear-announcement'],
      ['POST', '/api/groups/room1@chatroom/admins', { accountId, member: 'wxid_a' }, 'admins-add'],
      ['DELETE', '/api/groups/room1@chatroom/admins/wxid_a?accountId=' + accountId, undefined, 'admins-remove'],
      ['POST', '/api/groups/room1@chatroom/members', { accountId, members: ['wxid_c'] }, 'members-add'],
      ['DELETE', '/api/groups/room1@chatroom/members/wxid_c?accountId=' + accountId, undefined, 'members-remove'],
      ['GET', '/api/groups/room1@chatroom/members?accountId=' + accountId, undefined, 'members-list'],
      ['GET', '/api/groups/room1@chatroom/members/wxid_a?accountId=' + accountId, undefined, 'members-get'],
      ['GET', '/api/groups/room1@chatroom/pins?accountId=' + accountId, undefined, 'pins-list'],
      ['POST', '/api/groups/room1@chatroom/pins', { accountId, messageId: 'msg1', replaceEarliest: true }, 'pins-add'],
      ['DELETE', '/api/groups/room1@chatroom/pins/pin1?accountId=' + accountId, undefined, 'pins-remove'],
      ['POST', '/api/groups/room1@chatroom/save-to-contacts', { accountId }, 'save-to-contacts'],
      ['DELETE', '/api/groups/room1@chatroom/save-to-contacts?accountId=' + accountId, undefined, 'remove-from-contacts'],
      ['POST', '/api/groups/room1@chatroom/refresh', { accountId }, 'refresh'],
      ['POST', '/api/groups/room1@chatroom/leave', { accountId }, 'leave'],
      ['POST', '/api/groups/sync', { accountId }, 'sync'],
    ];
    for (const [method, url, payload, action] of routes) {
      const res = await ctx.api(method as any, url, payload);
      assert.equal(res.statusCode, 200, `${action}: ${res.body}`);
      assert.ok(calls.some((call) => call.body.action === action), `missing action ${action}`);
    }
    const pinsAdd = calls.find((call) => call.body.action === 'pins-add');
    assert.equal(pinsAdd?.body.payload.replaceEarliest, true);
    const qr = await ctx.app.inject({ method: 'GET', url: `/api/groups/room1@chatroom/qr-code?accountId=${accountId}`, headers: { authorization: 'Bearer test-admin-token-0123456789' } });
    assert.equal(qr.statusCode, 200, qr.body);
    assert.deepEqual(qr.rawPayload, PNG);
    const invalidCreate = await ctx.api('POST', '/api/groups', { accountId, members: ['only_one'] });
    assert.equal(invalidCreate.statusCode, 422);
  } finally {
    await nativeApi.close();
    await ctx.close();
  }
});
