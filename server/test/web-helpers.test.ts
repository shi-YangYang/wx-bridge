import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, cleanErrorMessage, errorMessage, responseErrorMessage } from '../../web/src/lib/api.js';
import { friendRequestStatus, friendRequestStatusMeta, linkHost, outboxDisplayStatus, outboxStatusMeta, safeHttpUrl } from '../../web/src/lib/format.js';
import { EVENT_TYPES } from '../../web/src/lib/useBridgeEvents.js';

test('Web 错误归一化：嵌套 JSON/daemon 前缀/裸错误码均转可读中文且不泄漏原始对象', async () => {
  const raw = JSON.stringify({ error: { code: 'article_link_required', message: 'daemon request failed (409 Conflict): article_link_required', retryable: false } });
  const cases: Array<[unknown, string | undefined, string]> = [
    [raw, 'unknown', '这条分享不含可读取的公众号文章，请直接打开原链接'],
    [raw, undefined, '这条分享不含可读取的公众号文章，请直接打开原链接'],
    ['daemon request failed (409 Conflict): article_link_required', 'article_link_required', '这条分享不含可读取的公众号文章，请直接打开原链接'],
    [JSON.stringify({ error: { code: 'article_link_required', message: raw } }), 'unknown', '这条分享不含可读取的公众号文章，请直接打开原链接'],
    ['rate_limited', 'rate_limited', '操作过于频繁，请稍后再试'],
    ['免打扰开始时间与结束时间不能相同', 'invalid', '免打扰开始时间与结束时间不能相同'],
    ['invalid', 'invalid', '请求参数不正确'],
    ['unknown', 'unknown', '服务暂时无法完成该操作，请稍后重试'],
  ];
  for (const [message, code, expected] of cases) {
    const actual = cleanErrorMessage(message, code);
    assert.equal(actual, expected);
    assert.equal(/[{}]/.test(actual), false);
    assert.equal(actual.includes('daemon request failed'), false);
  }
  assert.equal(errorMessage(new Error(raw)), '这条分享不含可读取的公众号文章，请直接打开原链接');
  assert.equal(errorMessage(new ApiError('请求失败（HTTP 500）', 500, 'http_error')), '请求失败（HTTP 500）');
  assert.equal(errorMessage({ error: { code: 'article_link_required', message: raw } }), '这条分享不含可读取的公众号文章，请直接打开原链接');
  assert.equal(errorMessage(new Error('daemon request failed (409 Conflict): ' + raw)), '这条分享不含可读取的公众号文章，请直接打开原链接');
  assert.equal(errorMessage({ error: { code: 'unknown', message: 'daemon request failed (422): ' + raw } }), '这条分享不含可读取的公众号文章，请直接打开原链接');
  assert.doesNotMatch(errorMessage({ error: { code: 'not_authenticated' } }), /\{/);
  for (const message of ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.', 'The network connection was lost.']) {
    assert.equal(errorMessage(new TypeError(message)), '无法连接 wx-bridge 服务，请确认服务已启动');
    assert.equal(cleanErrorMessage(message), '无法连接 wx-bridge 服务，请确认服务已启动');
  }
  const rawBody = JSON.stringify({ error: { code: 'article_link_required', message: 'daemon request failed (409 Conflict): article_link_required' } });
  const response = await responseErrorMessage(new Response(rawBody, { status: 409, headers: { 'content-type': 'application/json' } }));
  assert.equal(response, '这条分享不含可读取的公众号文章，请直接打开原链接');
  const plain = await responseErrorMessage(new Response('upstream failed', { status: 502 }));
  assert.equal(plain, '请求失败（HTTP 502）');
  assert.equal(plain.includes('{'), false);
});

test('Web 安全外链：只放行 http/https，拒绝脚本/数据协议与超长链接', () => {
  assert.equal(safeHttpUrl('https://mp.weixin.qq.com/s/abc'), 'https://mp.weixin.qq.com/s/abc');
  assert.equal(safeHttpUrl(' http://example.com/a?b=1 '), 'http://example.com/a?b=1');
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', 'vbscript:msgbox(1)', 'not a url', '', `https://example.com/${'a'.repeat(5000)}`]) {
    assert.equal(safeHttpUrl(bad), null, `应拒绝：${bad.slice(0, 40)}`);
  }
  assert.equal(linkHost('https://www.example.com/a'), 'example.com');
  assert.equal(linkHost('not-a-url'), '');
});

test('Web SSE 事件订阅覆盖 social，确保好友/群组/朋友圈事件能驱动缓存刷新', () => {
  for (const type of ['message', 'account', 'outbox', 'risk', 'social']) assert.ok((EVENT_TYPES as readonly string[]).includes(type), `EVENT_TYPES 应包含 ${type}`);
  assert.doesNotThrow(() => new Set(EVENT_TYPES));
});

test('发送队列状态归一：只保留发送中/已发送/发送失败三态', () => {
  assert.equal(outboxDisplayStatus('pending'), 'pending');
  assert.equal(outboxDisplayStatus('sending'), 'pending');
  assert.equal(outboxStatusMeta('pending').label, '发送中');
  assert.equal(outboxDisplayStatus('sent'), 'sent');
  assert.equal(outboxStatusMeta('sent').label, '已发送');
  for (const raw of ['failed', 'blocked', 'expired', 'cancelled'] as const) {
    assert.equal(outboxDisplayStatus(raw), 'failed');
    assert.equal(outboxStatusMeta(raw).label, '发送失败');
  }
});

test('好友申请状态归一：只保留申请中/已添加/已拒绝', () => {
  const labels = new Set<string>();
  for (const item of [{ state: 'pending' }, { state: 'waiting' }, { state: 'sent' }, { actionable: true }]) {
    assert.equal(friendRequestStatus(item), 'pending');
    labels.add(friendRequestStatusMeta(item).label);
  }
  for (const item of [{ state: 'accepted' }, { state: 'contact' }, { isContact: true }]) {
    assert.equal(friendRequestStatus(item), 'added');
    labels.add(friendRequestStatusMeta(item).label);
  }
  for (const item of [{ state: 'rejected' }, { state: 'ignored' }, { state: 'canceled' }, { state: 'cancelled' }, { state: 'expired' }, { state: 'unknown-closed' }]) {
    assert.equal(friendRequestStatus(item), 'rejected');
    labels.add(friendRequestStatusMeta(item).label);
  }
  assert.deepEqual([...labels].sort(), ['已拒绝', '已添加', '申请中']);
});
