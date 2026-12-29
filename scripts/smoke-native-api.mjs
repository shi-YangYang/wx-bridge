#!/usr/bin/env node
/**
 * Native API Protocol v1 冒烟脚本（用于验证 native-api 等适配器的连通性）。
 *
 * 用法：
 *   node scripts/smoke-native-api.mjs --url http://127.0.0.1:8790 --api-key <KEY>
 *   node scripts/smoke-native-api.mjs --url http://127.0.0.1:8790 --listen 10
 *   node scripts/smoke-native-api.mjs --url http://127.0.0.1:8790 --api-key <KEY> --to wxid_xxx --text "你好"
 *
 * 步骤：GET /health → 可选 GET /events 监听若干秒 → 可选 POST /messages 发送一条文本。
 */
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const baseUrl = (argValue('url', process.env.NATIVE_API_URL ?? 'http://127.0.0.1:8790')).replace(/\/+$/, '');
const apiKey = argValue('api-key', process.env.NATIVE_API_KEY ?? '');
const listenSeconds = Number(argValue('listen', '0'));
const to = argValue('to', '');
const text = argValue('text', '');
const auth = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
let failed = false;

function log(step, ...rest) {
  console.log(`[${step}]`, ...rest);
}

async function checkHealth() {
  try {
    const response = await fetch(`${baseUrl}/health`, { headers: { accept: 'application/json', ...auth }, signal: AbortSignal.timeout(5000) });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) {
      failed = true;
      log('health', `FAILED HTTP ${response.status}`, JSON.stringify(body));
      return false;
    }
    log('health', 'OK', JSON.stringify(body));
    return true;
  } catch (error) {
    failed = true;
    log('health', 'FAILED', error.message);
    return false;
  }
}

async function listenEvents(seconds) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), seconds * 1000);
  log('events', `监听 ${seconds} 秒，请用测试微信给登录账号发送一条消息…`);
  try {
    const response = await fetch(`${baseUrl}/events`, { headers: { accept: 'text/event-stream', ...auth }, signal: controller.signal });
    if (!response.ok || !response.body) {
      failed = true;
      log('events', `FAILED HTTP ${response.status}`);
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (frame.startsWith(':')) continue;
        log('event', frame.replace(/\n/g, ' | '));
      }
    }
  } catch (error) {
    if (error.name !== 'AbortError') {
      failed = true;
      log('events', 'FAILED', error.message);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function sendMessage() {
  try {
    const response = await fetch(`${baseUrl}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ conversationId: to, kind: 'text', content: text, requestId: `smoke_${Date.now()}` }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) {
      failed = true;
      log('send', `FAILED HTTP ${response.status}`, JSON.stringify(body));
      return;
    }
    log('send', 'OK', JSON.stringify(body));
  } catch (error) {
    failed = true;
    log('send', 'FAILED', error.message);
  }
}

log('config', `baseUrl=${baseUrl} apiKey=${apiKey ? '已设置' : '未设置（Native API 需未启用鉴权）'}`);
const healthy = await checkHealth();
if (healthy && listenSeconds > 0) await listenEvents(listenSeconds);
if (healthy && to && text) await sendMessage();
else if (!to !== !text) log('send', '跳过：--to 与 --text 需同时提供');
process.exit(failed ? 1 : 0);
