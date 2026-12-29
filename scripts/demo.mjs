#!/usr/bin/env node
/**
 * wx-bridge 演示环境脚本。
 * 用法：npm run build && npm run demo [-- --port 8787 --data-dir .demo-data]
 * 会清空并重建 data-dir，创建一个 mock 账号、示例规则、24 小时历史数据，
 * 并在启动后自动模拟几条入站消息（触发自动回复）。仅用于本地演示/截图/冒烟。
 */
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../server/dist/app.js';
import { loadConfig } from '../server/dist/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const port = Number(argValue('port', process.env.WX_BRIDGE_PORT ?? '8787'));
const dataDir = path.resolve(root, argValue('data-dir', '.demo-data'));
const HOUR = 3_600_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

rmSync(dataDir, { recursive: true, force: true });
const config = loadConfig(
  {
    ...process.env,
    WX_BRIDGE_PORT: String(port),
    WX_BRIDGE_DATA_DIR: dataDir,
    WX_BRIDGE_ENABLE_DEV_ROUTES: '1',
    WX_BRIDGE_LOG_LEVEL: 'warn',
  },
  {
    port,
    dataDir,
    enableDevRoutes: true,
    enableMock: true,
    isProduction: false,
    logLevel: 'warn',
    webDist: path.join(root, 'web', 'dist'),
  },
);

const { app, bridge, config: activeConfig } = await buildApp({ config, startScheduler: false });
await app.listen({ port: activeConfig.port, host: '127.0.0.1' });
const base = `http://127.0.0.1:${activeConfig.port}`;
const headers = { authorization: `Bearer ${activeConfig.adminToken}`, 'content-type': 'application/json' };

async function call(method, url, body) {
  const response = await fetch(`${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${url} -> ${response.status}: ${text}`);
  return data;
}

const now = Date.now();
const account = (await call('POST', '/api/accounts', {
  name: '小桥',
  adapter: 'mock',
  profile: 'balanced',
  warmupStartedAt: now - 2.5 * 24 * HOUR,
})).account;
for (let i = 0; i < 50; i += 1) {
  const current = (await call('GET', `/api/accounts/${account.id}`)).account;
  if (current.status === 'online') break;
  await sleep(20);
}

const rules = [
  { name: '被问在吗', matchType: 'exact', pattern: '在吗', replyText: '在的，{{nickname}}～有什么可以帮你？', priority: 10, cooldownSec: 120, maxPerDay: 300 },
  { name: '价格咨询', matchType: 'contains', pattern: '价格', replyText: '报价单我稍后发你，也可以先告诉我你的需求数量。', priority: 20, cooldownSec: 300, maxPerDay: 80, scope: 'private' },
  { name: '群内欢迎', matchType: 'exact', pattern: '欢迎', replyText: '欢迎 {{nickname}} 加入！有问题直接在群里 @我。', priority: 15, cooldownSec: 0, maxPerDay: 0, scope: 'group', oncePerConversation: true },
  { name: '兜底回复', matchType: 'any', replyText: '收到，我看到了，稍后回复你。', priority: 100, cooldownSec: 0, maxPerDay: 0, enabled: false },
];
for (const rule of rules) await call('POST', '/api/rules', rule);

let seq = 0;
function insertSentOutbox({ content, conversationId, ts, messageId, source = 'rule', asReply = 1, priority = 10, meta = {} }) {
  const id = `out_demo_${String(++seq).padStart(4, '0')}`;
  bridge.db.prepare(`
    INSERT INTO outbox (id, account_id, conversation_id, kind, content, source, priority, status, decision, reason,
                        not_before, next_attempt_at, attempts, message_id, meta_json, created_at, updated_at, sent_at, sent_as_reply)
    VALUES (?, ?, ?, 'text', ?, ?, ?, 'sent', 'send', ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
  `).run(
    id, account.id, conversationId, content, source, priority, asReply === 1 ? 'reply' : 'proactive',
    ts - 1500, ts, messageId ?? null, JSON.stringify(meta), ts - 1500, ts, ts, asReply,
  );
}

function seedExchange({ hoursAgo, conversationId, name, type = 'private', senderName, inbound, reply, source = 'rule', asReply = 1 }) {
  const inTs = now - Math.round(hoursAgo * HOUR);
  const outTs = inTs + 4200;
  bridge.messages.ingest(account.id, {
    externalId: `demo-in-${++seq}`,
    conversationId,
    conversationName: name,
    conversationType: type,
    senderId: type === 'group' ? `wxid_member_${seq}` : conversationId,
    senderName,
    kind: 'text',
    content: inbound,
    timestamp: inTs,
  });
  if (reply) {
    const message = bridge.messages.recordOutbound(account, {
      conversationId,
      conversationType: type,
      conversationName: name,
      content: reply,
      timestamp: outTs,
    });
    insertSentOutbox({ content: reply, conversationId, ts: outTs, messageId: message.id, source, asReply });
  }
}

const history = [
  { hoursAgo: 22.4, conversationId: 'wxid_demo_chen', name: '陈工', senderName: '陈工', inbound: '在吗', reply: '在的，陈工～有什么可以帮你？' },
  { hoursAgo: 21.6, conversationId: 'wxid_demo_chen', name: '陈工', senderName: '陈工', inbound: '价格表发我一份', reply: '报价单我稍后发你，也可以先告诉我你的需求数量。' },
  { hoursAgo: 19.2, conversationId: 'demo_room@chatroom', name: '产品交流群', type: 'group', senderName: '群友甲', inbound: '@小桥 欢迎', reply: '欢迎 群友甲 加入！有问题直接在群里 @我。' },
  { hoursAgo: 18.1, conversationId: 'wxid_demo_wang', name: '王姐', senderName: '王姐', inbound: '在吗', reply: '在的，王姐～有什么可以帮你？' },
  { hoursAgo: 16.8, conversationId: 'wxid_demo_zhao', name: '赵经理', senderName: '赵经理', inbound: '在吗', reply: '在的，赵经理～有什么可以帮你？' },
  { hoursAgo: 15.3, conversationId: 'wxid_demo_zhao', name: '赵经理', senderName: '赵经理', inbound: '想了解一下价格', reply: '报价单我稍后发你，也可以先告诉我你的需求数量。' },
  { hoursAgo: 13.9, conversationId: 'demo_room@chatroom', name: '产品交流群', type: 'group', senderName: '群友乙', inbound: '@小桥 你好呀', reply: '收到，我看到了，稍后回复你。' },
  { hoursAgo: 12.2, conversationId: 'wxid_demo_wu', name: '小吴', senderName: '小吴', inbound: '在吗', reply: '在的，小吴～有什么可以帮你？' },
  { hoursAgo: 10.7, conversationId: 'wxid_demo_wu', name: '小吴', senderName: '小吴', inbound: '价格怎么算？', reply: '报价单我稍后发你，也可以先告诉我你的需求数量。' },
  { hoursAgo: 9.4, conversationId: 'wxid_demo_chen', name: '陈工', senderName: '陈工', inbound: '收到，谢谢', reply: null },
  { hoursAgo: 8.1, conversationId: 'wxid_demo_sun', name: '孙老师', senderName: '孙老师', inbound: '在吗', reply: '在的，孙老师～有什么可以帮你？' },
  { hoursAgo: 6.8, conversationId: 'wxid_demo_qian', name: '钱同学', senderName: '钱同学', inbound: '在吗', reply: '在的，钱同学～有什么可以帮你？' },
  { hoursAgo: 5.5, conversationId: 'wxid_demo_zhou', name: '周老板', senderName: '周老板', inbound: '想咨询下价格', reply: '报价单我稍后发你，也可以先告诉我你的需求数量。' },
  { hoursAgo: 4.2, conversationId: 'demo_room@chatroom', name: '产品交流群', type: 'group', senderName: '群友丙', inbound: '@小桥 欢迎', reply: '欢迎 群友丙 加入！有问题直接在群里 @我。' },
  { hoursAgo: 3.1, conversationId: 'wxid_demo_wang', name: '王姐', senderName: '王姐', inbound: '在吗？', reply: '在的，王姐～有什么可以帮你？' },
  { hoursAgo: 2.4, conversationId: 'wxid_demo_zheng', name: '郑同学', senderName: '郑同学', inbound: '在吗', reply: '在的，郑同学～有什么可以帮你？' },
  { hoursAgo: 1.6, conversationId: 'wxid_demo_feng', name: '冯工', senderName: '冯工', inbound: '价格发我看看', reply: '报价单我稍后发你，也可以先告诉我你的需求数量。' },
  { hoursAgo: 0.9, conversationId: 'wxid_demo_chen', name: '陈工', senderName: '陈工', inbound: '在吗', reply: '在的，陈工～有什么可以帮你？' },
  { hoursAgo: 0.45, conversationId: 'wxid_demo_wang', name: '王姐', senderName: '王姐', inbound: '好的，明天聊', reply: null },
  { hoursAgo: 0.18, conversationId: 'wxid_demo_li', name: '李姐', senderName: '李姐', inbound: '在吗', reply: '在的，李姐～有什么可以帮你？' },
];
for (const item of history) seedExchange(item);

// 历史主动消息（不计入回复窗口的 proactive 用量）
for (const [hoursAgo, conversationId, content] of [
  [17.3, 'wxid_demo_zhao', '周五下午的演示安排我已经发你邮箱了，记得查收。'],
  [7.6, 'wxid_demo_wu', '报价单已经整理好，数量确认后我再发终版给你。'],
  [2.8, 'wxid_demo_zhou', '你要的样品清单我更新了一版，有空看一下。'],
]) {
  const ts = now - Math.round(hoursAgo * HOUR);
  const message = bridge.messages.recordOutbound(account, { conversationId, conversationType: 'private', content, timestamp: ts });
  insertSentOutbox({ content, conversationId, ts, messageId: message.id, source: 'dashboard', asReply: 0, priority: 5 });
}

// 队列里的历史被拦截 / 过期 / 失败 / 取消记录（仅演示，用于展示队列页的审计维度）
function seedOutboxRecord({ hoursAgo, conversationId, content, source, status, decision, reason, attempts = 0, lastError = null, priority = 5 }) {
  const ts = now - Math.round(hoursAgo * HOUR);
  bridge.db.prepare(`
    INSERT INTO outbox (id, account_id, conversation_id, kind, content, source, priority, status, decision, reason,
                        not_before, next_attempt_at, attempts, last_error, meta_json, created_at, updated_at)
    VALUES (?, ?, ?, 'text', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
  `).run(`out_demo_${String(++seq).padStart(4, '0')}`, account.id, conversationId, content, source, priority, status, decision, reason, ts, ts, attempts, lastError, ts, ts);
}
seedOutboxRecord({ hoursAgo: 6.2, conversationId: 'wxid_demo_group_a', content: '本周活动安排如下：…', source: 'api', status: 'blocked', decision: 'block', reason: 'broadcast_pattern' });
seedOutboxRecord({ hoursAgo: 5.1, conversationId: 'wxid_demo_chen', content: '在的，陈工～有什么可以帮你？', source: 'rule', status: 'blocked', decision: 'block', reason: 'duplicate_content', priority: 10 });
seedOutboxRecord({ hoursAgo: 4.8, conversationId: 'wxid_demo_night', content: '晚上好，白天的问题已经处理好了。', source: 'api', status: 'expired', decision: 'expire', reason: 'quiet_hours_reply_expired' });
seedOutboxRecord({ hoursAgo: 3.6, conversationId: 'wxid_demo_sun', content: '资料已经发送，请查收。', source: 'dashboard', status: 'failed', decision: 'fail', reason: 'send_error', attempts: 3, lastError: 'Native Worker 请求失败：连接超时' });
seedOutboxRecord({ hoursAgo: 1.1, conversationId: 'wxid_demo_qian', content: '稍后我把详细说明发给你。', source: 'dashboard', status: 'cancelled', decision: 'cancel', reason: 'cancelled_by_user' });

// 历史风控事件
const insertRisk = bridge.db.prepare('INSERT INTO risk_events (id, account_id, type, level, message, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
const riskRows = [
  ['risk_demo_01', 'risk_triggered', 'critical', '收到风控信号：操作过于频繁', { strikes: 1, durationMs: HOUR, source: 'adapter_signal' }, now - 20.5 * HOUR],
  ['risk_demo_02', 'auto_resumed', 'info', '风控暂停结束，恢复发送', {}, now - 19.5 * HOUR],
  ['risk_demo_03', 'manual_paused', 'info', '手动暂停发送', {}, now - 11.2 * HOUR],
  ['risk_demo_04', 'manual_resumed', 'info', '手动恢复发送', {}, now - 11.1 * HOUR],
  ['risk_demo_05', 'guard_blocked', 'warning', '相同内容在短时间内发往多个会话，疑似群发，已拦截', { reason: 'broadcast_pattern' }, now - 6.2 * HOUR],
];
for (const [id, type, level, message, meta, ts] of riskRows) {
  insertRisk.run(id, account.id, type, level, message, JSON.stringify(meta), ts);
}

// 让排队中的历史记录在调度器启动后自然投递：入队两条待发送消息（不同会话，避免重复守卫）
bridge.outbox.enqueue({ accountId: account.id, conversationId: 'wxid_demo_ming', content: '你好小明，资料已经准备好了，稍后发你。', source: 'api', priority: 5, meta: { demo: true } });
bridge.outbox.enqueue({ accountId: account.id, conversationId: 'wxid_demo_chen', content: '陈工，报价单已更新，请查收。', source: 'dashboard', priority: 5, meta: { demo: true } });

bridge.startScheduler();

const adminToken = readFileSync(path.join(dataDir, 'admin-token.txt'), 'utf8').trim();
console.log('wx-bridge 演示环境已启动');
console.log(`控制台地址：${base}`);
console.log(`管理令牌：  ${adminToken}`);
console.log(`数据目录：  ${dataDir}（演示数据，已加入 .gitignore）`);
console.log('按 Ctrl+C 结束演示。约 2 秒后开始模拟入站消息并自动回复。');

const timers = [];
const schedule = (delay, fn) => {
  const timer = setTimeout(() => {
    Promise.resolve(fn()).catch((error) => console.error('[demo] 模拟消息失败：', error.message));
  }, delay);
  timers.push(timer);
};
schedule(2000, () => call('POST', `/api/dev/accounts/${account.id}/inbound`, { conversationId: 'wxid_demo_ming', conversationName: '小明', senderId: 'wxid_demo_ming', senderName: '小明', content: '在吗' }));
schedule(7000, () => call('POST', `/api/dev/accounts/${account.id}/inbound`, { conversationId: 'wxid_demo_li', conversationName: '李姐', senderId: 'wxid_demo_li', senderName: '李姐', content: '想咨询下价格，怎么收费？' }));
schedule(12000, () => call('POST', `/api/dev/accounts/${account.id}/inbound`, { conversationId: 'demo_room@chatroom', conversationType: 'group', conversationName: '产品交流群', senderId: 'wxid_demo_jie', senderName: '阿杰', content: '@小桥 欢迎' }));

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  for (const timer of timers) clearTimeout(timer);
  await app.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
