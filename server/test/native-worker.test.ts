import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AdapterSendError } from '../src/domain/types.js';
import type { LoggerLike } from '../src/domain/logger.js';
import { ProtocolCapabilityError, type NativeApiAdapter } from '../src/adapters/native-api.js';
import {
  NativeWorkerClient,
  NativeWorkerError,
  type NativeWorkerEvent,
  type NativeWorkerHandlers,
  type NativeWorkerOptions,
  type NativeWorkerTarget,
} from '../src/native/worker-client.js';
import { createTestApp, sleep, waitFor } from './helpers.js';
import { writeFakeNativeWorker, type FakeWorkerEnv } from './fake-worker.js';

interface LogRecord {
  level: string;
  obj: unknown;
  msg?: string;
}

function captureLogger(): { logger: LoggerLike; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const push = (level: string) => (obj: unknown, msg?: string) => {
    records.push({ level, obj, msg });
  };
  return {
    records,
    logger: { info: push('info'), warn: push('warn'), error: push('error'), debug: push('debug') },
  };
}

function makeClient(
  env: FakeWorkerEnv,
  account: string,
  handlers: NativeWorkerHandlers,
  options: NativeWorkerOptions = {},
): { client: NativeWorkerClient; records: LogRecord[]; target: NativeWorkerTarget; cursorFile: string } {
  const cursorFile = path.join(env.dir, `${account}.cursor`);
  const target: NativeWorkerTarget = {
    python: process.execPath,
    script: env.script,
    wxBin: path.join(env.dir, 'fake-wx'),
    serverUrl: 'http://127.0.0.1:19990',
    tokenFile: path.join(env.dir, 'agent.token'),
    account,
    cursorFile,
    cwd: env.dir,
  };
  const { logger, records } = captureLogger();
  const client = new NativeWorkerClient(target, logger, handlers, {
    readyTimeoutMs: 3000,
    restartBaseDelayMs: 80,
    restartMaxDelayMs: 400,
    stopGraceMs: 500,
    ...options,
  });
  return { client, records, target, cursorFile };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

test('Worker 协议：ready 前请求排队、并发请求按 id 对应、stderr 不污染协议且脱敏', async () => {
  const dir = makeTempDir('wxbridge-worker-proto-');
  const env = writeFakeNativeWorker(dir, { startDelayMs: 80, responseDelayMs: 0, stderrNoise: true });
  const { client, records } = makeClient(env, 'test-account', { onEvent: async () => undefined });
  try {
    client.start();
    const delays = [90, 10, 60, 20, 40];
    // 在 ready 之前就并发排队 5 个请求，响应乱序返回也必须按 id 对应到各自 Promise。
    const results = await Promise.all(delays.map((delayMs, n) => client.request('POST', '/echo', { n, delayMs }, { timeoutMs: 3000 })));
    results.forEach((result, n) => {
      assert.equal(result.status, 200);
      const body = result.body as { ok: boolean; echo: { n: number }; requestId: string };
      assert.equal(body.ok, true);
      assert.equal(body.echo.n, n);
      assert.ok(body.requestId.startsWith('w'));
    });
    const requests = env.readLog('test-account').filter((item) => item.event === 'request');
    assert.equal(requests.length, 5);
    assert.equal(new Set(requests.map((item) => item.id)).size, 5, '每个请求应有唯一 id');
    const stderrRecords = records.filter((record) => record.level === 'info' && (record.obj as { stream?: string } | null)?.stream === 'stderr');
    assert.ok(stderrRecords.length >= 1, 'Worker stderr 应转核心日志');
    for (const record of stderrRecords) {
      const line = String((record.obj as { line?: unknown }).line ?? '');
      assert.ok(!line.includes('super-secret-token'), 'stderr 中的 Bearer token 必须脱敏');
      assert.ok(line.includes('[redacted]'));
    }
    assert.ok(records.some((record) => record.level === 'debug' && String(record.msg ?? '').includes('non-JSON stdout')) === false);
  } finally {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Worker 请求超时/AbortSignal 取消：迟到响应按 id 丢弃且不影响后续请求', async () => {
  const dir = makeTempDir('wxbridge-worker-timeout-');
  const env = writeFakeNativeWorker(dir);
  const { client } = makeClient(env, 'test-account', { onEvent: async () => undefined });
  try {
    client.start();
    await waitFor(() => client.isReady(), 3000);
    await assert.rejects(
      client.request('POST', '/echo', { n: 1, delayMs: 220 }, { timeoutMs: 50 }),
      (error: unknown) => error instanceof NativeWorkerError && error.code === 'timeout',
    );
    // 等迟到响应返回并被忽略，再验证同一 Worker 仍可正常处理新请求。
    await sleep(260);
    const afterTimeout = await client.request('POST', '/echo', { n: 2 }, { timeoutMs: 1500 });
    assert.equal((afterTimeout.body as { echo: { n: number } }).echo.n, 2);

    const controller = new AbortController();
    const cancelled = client.request(
      'POST',
      '/echo',
      { n: 3, delayMs: 400 },
      { timeoutMs: 3000, signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(cancelled, (error: unknown) => error instanceof NativeWorkerError && error.code === 'cancelled');
    const afterCancel = await client.request('POST', '/echo', { n: 4 }, { timeoutMs: 1500 });
    assert.equal((afterCancel.body as { echo: { n: number } }).echo.n, 4);

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      client.request('POST', '/echo', { n: 5 }, { signal: aborted.signal }),
      (error: unknown) => error instanceof NativeWorkerError && error.code === 'cancelled',
    );
    assert.equal(env.readLog('test-account').filter((item) => item.event === 'request').length, 4);
  } finally {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Worker 事件 ack：业务处理成功后才 ack，失败不回 ack 并阻断后续游标直到重放，cursor 只在 ack 后写入', async () => {
  const dir = makeTempDir('wxbridge-worker-ack-');
  const env = writeFakeNativeWorker(dir);
  env.setConfig({ ackTimeoutMs: 140, replayUnacked: true }, 'test-account');
  const processed: string[] = [];
  const seen: (string | undefined)[] = [];
  let failFirst = true;
  const { client, cursorFile } = makeClient(env, 'test-account', {
    onEvent: async (event: NativeWorkerEvent) => {
      seen.push(event.cursor);
      if (event.cursor === '101' && failFirst) {
        failFirst = false;
        throw new Error('simulated business failure');
      }
      if (event.cursor) processed.push(event.cursor);
    },
  });
  try {
    client.start();
    await waitFor(() => client.isReady(), 3000);
    env.emitEvent('test-account', {
      event: 'message',
      cursor: '101',
      data: { conversationId: 'wxid_a', conversationType: 'private', senderId: 'wxid_a', kind: 'text', content: '一', externalId: 'm1' },
    });
    env.emitEvent('test-account', {
      event: 'message',
      cursor: '102',
      data: { conversationId: 'wxid_a', conversationType: 'private', senderId: 'wxid_a', kind: 'text', content: '二', externalId: 'm2' },
    });
    await waitFor(() => processed.length === 2, 4000);
    assert.deepEqual(processed, ['101', '102']);
    // 首个 102 在 101 未 ack 期间被跳过（不交给业务，也不 ack），等重放后才成功处理。
    assert.deepEqual(seen.slice(0, 2), ['101', '101']);
    assert.equal(seen.filter((cursor) => cursor === '102').length, 1);
    assert.equal(existsSync(cursorFile), true);
    assert.deepEqual(JSON.parse(readFileSync(cursorFile, 'utf8')), { cursor: '102' });
    const log = env.readLog('test-account');
    const firstEmits = log.filter((item) => item.event === 'emit' && (item.cursor === '101' || item.cursor === '102')).slice(0, 2);
    const acks = log.filter((item) => item.event === 'ack');
    assert.equal(acks.length, 2, '只对成功处理的两个游标事件各 ack 一次');
    for (const ack of acks) {
      assert.ok(!firstEmits.some((emit) => emit.eventId === ack.eventId), '失败的首轮事件不能被 ack');
    }
    assert.ok(log.filter((item) => item.event === 'replay').length >= 2);
    const cursorWrites = log.filter((item) => item.event === 'cursor').map((item) => item.cursor);
    assert.deepEqual(cursorWrites, ['101', '102']);

    // 无 cursor 的事件（如 status）不需要 ack。
    env.emitEvent('test-account', { event: 'status', data: { online: true, wxid: 'wxid_a' } });
    await sleep(120);
    assert.equal(env.readLog('test-account').filter((item) => item.event === 'ack').length, 2);
  } finally {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Worker 崩溃重启：pending 请求以 exited 失败、指数退避重启、stop 后不再重启', async () => {
  const dir = makeTempDir('wxbridge-worker-exit-');
  const env = writeFakeNativeWorker(dir, { hangPaths: ['/hang'] });
  const exits: Array<{ code: number | null; signal: NodeJS.Signals | null; expected: boolean }> = [];
  const { client, records } = makeClient(
    env,
    'test-account',
    { onEvent: async () => undefined, onExit: (info) => exits.push(info) },
    { restartBaseDelayMs: 100, restartMaxDelayMs: 500, restartFactor: 2, stableResetMs: 60_000 },
  );
  try {
    client.start();
    await waitFor(() => client.isReady(), 3000);
    assert.equal(env.readLog('test-account').filter((item) => item.event === 'start').length, 1);
    const pending = client.request('POST', '/hang', {}, { timeoutMs: 10_000 });
    env.crash('test-account');
    await assert.rejects(pending, (error: unknown) => error instanceof NativeWorkerError && error.code === 'exited');
    await waitFor(() => client.isReady(), 3000);
    assert.equal(env.readLog('test-account').filter((item) => item.event === 'start').length, 2);
    assert.equal((await client.request('POST', '/echo', { ok: 1 })).status, 200);

    env.crash('test-account');
    await waitFor(async () => {
      return client.isReady() && env.readLog('test-account').filter((item) => item.event === 'start').length === 3;
    }, 3000);
    assert.equal(env.readLog('test-account').filter((item) => item.event === 'start').length, 3);
    const restartDelays = records
      .filter((record) => record.level === 'debug' && record.msg === 'scheduling native worker restart')
      .map((record) => (record.obj as { delayMs?: number }).delayMs);
    assert.deepEqual(restartDelays.slice(0, 2), [100, 200], '连续崩溃应按指数退避重启');
    assert.equal(exits.filter((item) => item.expected === false).length, 2);

    await client.stop();
    assert.equal(client.isRunning(), false);
    assert.equal(exits.at(-1)?.expected, true);
    const startsAfterStop = env.readLog('test-account').filter((item) => item.event === 'start').length;
    await sleep(350);
    assert.equal(env.readLog('test-account').filter((item) => item.event === 'start').length, startsAfterStop, 'stop 后不再重启');
  } finally {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Worker max line 防爆：非 JSON 短行忽略，超长 stdout 行触发协议违规并重启', async () => {
  const dir = makeTempDir('wxbridge-worker-line-');
  const env = writeFakeNativeWorker(dir, { hangPaths: ['/hang'] });
  const { client } = makeClient(env, 'test-account', { onEvent: async () => undefined }, { maxLineBytes: 256 });
  try {
    client.start();
    await waitFor(() => client.isReady(), 3000);
    env.rawStdout('test-account', 'not-json-noise');
    await sleep(80);
    assert.equal((await client.request('POST', '/echo', { ok: 1 })).status, 200, '短的非 JSON stdout 行应被忽略');
    assert.equal(env.readLog('test-account').filter((item) => item.event === 'start').length, 1);

    const pending = client.request('POST', '/hang', {}, { timeoutMs: 5000 });
    env.rawStdout('test-account', 'x'.repeat(600));
    await assert.rejects(pending, (error: unknown) => error instanceof NativeWorkerError && error.code === 'protocol');
    await waitFor(() => client.isReady() && env.readLog('test-account').filter((item) => item.event === 'start').length === 2, 4000);
    assert.equal((await client.request('POST', '/echo', { ok: 2 })).status, 200, '重启后应恢复协议');
  } finally {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Worker 崩溃后旧游标未提交：重启后同一 cursor 事件可重放并成功 ack 写入游标', async () => {
  const dir = makeTempDir('wxbridge-worker-cursor-replay-');
  const env = writeFakeNativeWorker(dir);
  env.setConfig({ ackTimeoutMs: 5000, replayUnacked: false }, 'test-account');
  let attempts = 0;
  const processed: string[] = [];
  const { client, cursorFile } = makeClient(env, 'test-account', {
    onEvent: async (event: NativeWorkerEvent) => {
      if (event.cursor === '301') {
        attempts += 1;
        if (attempts === 1) throw new Error('first delivery failed');
        processed.push(event.cursor);
      }
    },
  });
  try {
    client.start();
    await waitFor(() => client.isReady(), 3000);
    env.emitEvent('test-account', {
      event: 'message',
      cursor: '301',
      data: { conversationId: 'wxid_b', conversationType: 'private', senderId: 'wxid_b', kind: 'text', content: '重放', externalId: 'm301' },
    });
    await waitFor(() => attempts === 1, 2000);
    assert.equal(existsSync(cursorFile), false, '业务处理失败时不得提交游标');
    env.crash('test-account');
    await waitFor(() => env.readLog('test-account').filter((item) => item.event === 'start').length === 2 && client.isReady(), 4000);
    assert.equal(existsSync(cursorFile), false, '进程崩溃后仍保持旧游标');
    // 模拟 Worker 从旧 committed cursor 重新 watch 并重放该事件
    env.emitEvent('test-account', {
      event: 'message',
      cursor: '301',
      data: { conversationId: 'wxid_b', conversationType: 'private', senderId: 'wxid_b', kind: 'text', content: '重放', externalId: 'm301' },
    });
    await waitFor(() => processed.length === 1 && existsSync(cursorFile), 3000);
    assert.deepEqual(JSON.parse(readFileSync(cursorFile, 'utf8')), { cursor: '301' });
    assert.equal(attempts, 2);
  } finally {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('多账号隔离：每个账号独立 Worker 进程，一个 Worker 崩溃/停用/删除不影响其他账号', async () => {
  const dir = makeTempDir('wxbridge-worker-isolation-');
  const tokenFile = path.join(dir, 'agent.token');
  writeFileSync(tokenFile, 'fake-agent-token\n');
  const fakeWx = path.join(dir, 'fake-wx');
  writeFileSync(fakeWx, `#!/bin/sh\ncase "$*" in\n  *logout*) printf '%s\\n' '{"state":"succeeded","result":{"remoteOutcome":"ok"}}' ;;\n  *forget*) printf '%s\\n' '{"state":"succeeded","result":{}}' ;;\n  *) printf '%s\\n' '{"state":"succeeded","result":{}}' ;;\nesac\n`);
  chmodSync(fakeWx, 0o755);
  const env = writeFakeNativeWorker(dir);
  const ctx = await createTestApp({
    overrides: {
      localNativeApiUrl: undefined,
      localNativeApiKey: undefined,
      localNativeApiScript: undefined,
      localNativeWorkerScript: env.script,
      localNativeAccount: 'wxbridge',
      localNativeCursorFile: path.join(dir, 'primary.cursor'),
      localWxBin: fakeWx,
      localAgentUrl: 'http://127.0.0.1:19990',
      localAgentTokenFile: tokenFile,
      localPython: process.execPath,
      localCliEntry: process.execPath,
    },
  });
  try {
    const a = await ctx.api('POST', '/api/accounts', {
      name: '账号 A', adapter: 'native-api', adapterConfig: { alias: 'workerA', cursorFile: path.join(dir, 'a.cursor') },
    });
    const b = await ctx.api('POST', '/api/accounts', {
      name: '账号 B', adapter: 'native-api', adapterConfig: { alias: 'workerB', cursorFile: path.join(dir, 'b.cursor') },
    });
    assert.equal(a.statusCode, 201, a.body);
    assert.equal(b.statusCode, 201, b.body);
    const aId = a.json().account.id as string;
    const bId = b.json().account.id as string;
    await waitFor(async () => {
      const accA = (await ctx.api('GET', `/api/accounts/${aId}`)).json().account;
      const accB = (await ctx.api('GET', `/api/accounts/${bId}`)).json().account;
      return accA.status === 'online' && accB.status === 'online';
    }, 5000);
    const startA = env.readLog('workerA').filter((item) => item.event === 'start');
    const startB = env.readLog('workerB').filter((item) => item.event === 'start');
    assert.equal(startA.length, 1);
    assert.equal(startB.length, 1);
    assert.notEqual(startA[0].pid, startB[0].pid, '每个账号必须有自己的 Worker 进程');
    const pidA = startA[0].pid as number;
    const pidB = startB[0].pid as number;

    // 杀掉 A 的 Worker：A 离线并自动重启，B 仍在线且进程 PID 不变。
    env.crash('workerA');
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${aId}`)).json().account.status === 'offline', 3000);
    const bDuring = (await ctx.api('GET', `/api/accounts/${bId}`)).json().account;
    assert.equal(bDuring.status, 'online');
    assert.equal(bDuring.connected, true);
    assert.equal(env.readLog('workerB').filter((item) => item.event === 'start').length, 1);
    await waitFor(async () => {
      const accA = (await ctx.api('GET', `/api/accounts/${aId}`)).json().account;
      return accA.status === 'online' && env.readLog('workerA').filter((item) => item.event === 'start').length === 2;
    }, 6000);
    assert.equal(env.readLog('workerB').filter((item) => item.event === 'start')[0].pid, pidB);
    assert.equal(env.readLog('workerA').filter((item) => item.event === 'start')[1].pid === pidA, false);

    // 停用 A：只终止 A 的新 Worker，B 不受影响。
    const disabled = await ctx.api('POST', `/api/accounts/${aId}/disable`);
    assert.equal(disabled.statusCode, 200, disabled.body);
    await waitFor(() => processGone(pidA), 4000);
    const restartedPidA = env.readLog('workerA').filter((item) => item.event === 'start')[1].pid as number;
    await waitFor(() => processGone(restartedPidA), 4000);
    assert.equal((await ctx.api('GET', `/api/accounts/${bId}`)).json().account.status, 'online');
    assert.equal(env.readLog('workerB').filter((item) => item.event === 'start').length, 1);

    // 删除 B：终止 B 的 Worker，不遗留子进程。
    const deleted = await ctx.api('DELETE', `/api/accounts/${bId}`);
    assert.equal(deleted.statusCode, 200, deleted.body);
    await waitFor(() => processGone(pidB), 4000);
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

test('Worker 事件业务处理失败不回 ack，等待 Worker 按旧游标重放后成功入库并提交游标', async () => {
  const dir = makeTempDir('wxbridge-worker-replay-');
  const tokenFile = path.join(dir, 'agent.token');
  writeFileSync(tokenFile, 'fake-agent-token\n');
  const env = writeFakeNativeWorker(dir);
  env.setConfig({ ackTimeoutMs: 150 }, 'workerReplay');
  const ctx = await createTestApp({
    overrides: {
      localNativeApiUrl: undefined,
      localNativeApiKey: undefined,
      localNativeApiScript: undefined,
      localNativeWorkerScript: env.script,
      localNativeAccount: 'wxbridge',
      localNativeCursorFile: path.join(dir, 'primary.cursor'),
      localWxBin: process.execPath,
      localAgentUrl: 'http://127.0.0.1:19990',
      localAgentTokenFile: tokenFile,
      localPython: process.execPath,
      localCliEntry: process.execPath,
    },
  });
  const originalIngest = ctx.bridge.messages.ingest.bind(ctx.bridge.messages);
  let failFirst = true;
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '重放测试号', adapter: 'native-api', adapterConfig: { alias: 'workerReplay', cursorFile: path.join(dir, 'replay.cursor') },
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online', 5000);

    // 首次业务入库失败：事件不得被 ack，游标不得推进。
    (ctx.bridge.messages as unknown as { ingest: typeof ctx.bridge.messages.ingest }).ingest = ((...args: Parameters<typeof originalIngest>) => {
      if (failFirst) {
        failFirst = false;
        throw new Error('simulated sqlite failure');
      }
      return originalIngest(...args);
    }) as typeof ctx.bridge.messages.ingest;
    const cursorFile = path.join(dir, 'replay.cursor');
    env.emitEvent('workerReplay', {
      event: 'message',
      cursor: '601',
      data: {
        conversationId: 'wxid_replay', conversationName: '重放会话', conversationType: 'private',
        senderId: 'wxid_replay', senderName: '重放', kind: 'text', content: '失败后重放', externalId: 'replay_evt_1', timestamp: Date.now(),
      },
    });
    const messages = await waitFor(async () => {
      const items = (await ctx.api('GET', `/api/messages?accountId=${accountId}&conversationId=wxid_replay`)).json().messages;
      return items.length === 1 ? items : null;
    }, 4000);
    assert.equal(messages[0].content, '失败后重放');
    await waitFor(() => existsSync(cursorFile) && readFileSync(cursorFile, 'utf8').includes('601'), 3000);
    const log = env.readLog('workerReplay');
    const emits = log.filter((item) => item.event === 'emit' && item.cursor === '601');
    assert.ok(emits.length >= 2, '首个失败事件应由 Worker 重放');
    const acks = log.filter((item) => item.event === 'ack');
    assert.equal(acks.length, 1);
    assert.notEqual(acks[0].eventId, emits[0].eventId, '首次失败事件不能被 ack');
    assert.ok(emits.slice(1).some((item) => item.eventId === acks[0].eventId));
    assert.equal(env.readLog('workerReplay').filter((item) => item.event === 'cursor').at(-1).cursor, '601');
  } finally {
    (ctx.bridge.messages as unknown as { ingest: typeof ctx.bridge.messages.ingest }).ingest = originalIngest;
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Worker 模式适配器：send/media/avatar/stickers/chatAction/groupMembers/recall/social/capabilities 与错误分类', async () => {
  const dir = makeTempDir('wxbridge-worker-adapter-');
  const tokenFile = path.join(dir, 'agent.token');
  writeFileSync(tokenFile, 'fake-agent-token\n');
  const env = writeFakeNativeWorker(dir);
  const png = Buffer.from('fake-png-bytes');
  const protocolResponses: Record<string, { status: number; body: unknown }> = {
    '/media': { status: 200, body: { ok: true, media: { contentBase64: Buffer.from('media-bytes').toString('base64'), contentType: 'image/png', filename: 'a.png' } } },
    '/avatar': { status: 200, body: { ok: true, avatar: { contentBase64: png.toString('base64'), contentType: 'image/png', size: png.length } } },
    '/stickers': { status: 200, body: { ok: true, items: [{ id: 's1', caption: '表情', pack: 'p1' }] } },
    '/stickers/preview': { status: 200, body: { ok: true, preview: { contentBase64: png.toString('base64'), contentType: 'image/png', size: png.length } } },
    '/chats': { status: 200, body: { ok: true, action: 'mute', chat: { id: 'wxid_c' }, result: { changed: true } } },
    '/group-members': { status: 200, body: { ok: true, items: [{ id: 'u1', displayName: '成员', nickname: 'nick' }] } },
    '/messages/recall': { status: 200, body: { ok: true, recalled: true, messageId: 'm1', state: 'recalled' } },
    '/contacts': { status: 200, body: { ok: true, action: 'list', result: { items: [{ id: 'wxid_c', nickname: '联系人' }] } } },
    '/moments': { status: 200, body: { ok: false, error: { code: 'transient', message: '朋友圈暂时不可用' } } },
  };
  env.setConfig({ protocolResponses, ackTimeoutMs: 2000 }, 'workerMethods');
  const ctx = await createTestApp({
    overrides: {
      localNativeApiUrl: undefined,
      localNativeApiKey: undefined,
      localNativeApiScript: undefined,
      localNativeWorkerScript: env.script,
      localNativeAccount: 'wxbridge',
      localNativeCursorFile: path.join(dir, 'primary.cursor'),
      localWxBin: process.execPath,
      localAgentUrl: 'http://127.0.0.1:19990',
      localAgentTokenFile: tokenFile,
      localPython: process.execPath,
      localCliEntry: process.execPath,
    },
  });
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: 'Worker 方法号', adapter: 'native-api', adapterConfig: { alias: 'workerMethods', cursorFile: path.join(dir, 'methods.cursor') },
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => {
      const account = (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account;
      return account.status === 'online' && account.connected === true;
    }, 5000);
    const account = ctx.bridge.accounts.get(accountId);
    const adapter = ctx.bridge.adapters.get('native-api') as NativeApiAdapter;
    assert.equal(adapter.capabilities(account).contacts, true);

    const sent = await adapter.send(account, 'wxid_c', 'Worker 发送', { kind: 'text', requestId: 'req-fixed' });
    assert.ok(sent.messageId?.startsWith('fake_msg_'));
    const sendRequest = env.readLog('workerMethods').filter((item) => item.event === 'request' && item.path === '/messages').at(-1);
    assert.equal(sendRequest.body.content, 'Worker 发送');
    assert.equal(sendRequest.body.requestId, 'req-fixed');

    const media = await adapter.fetchMedia(account, { conversationId: 'wxid_c', messageId: 'm1' });
    assert.equal(media.bytes.toString('utf8'), 'media-bytes');
    assert.equal(media.contentType, 'image/png');
    const avatar = await adapter.fetchAvatar(account, { kind: 'self' });
    assert.deepEqual(avatar.bytes, png);
    assert.equal((await adapter.listStickers(account)).items[0].id, 's1');
    assert.deepEqual((await adapter.previewSticker(account, 's1')).bytes, png);
    const chat = await adapter.chatAction(account, { conversationId: 'wxid_c', action: 'mute' });
    assert.equal(chat.action, 'mute');
    assert.deepEqual(chat.chat, { id: 'wxid_c' });
    assert.equal((await adapter.groupMembers(account, { conversationId: 'wxid_c' })).items[0].displayName, '成员');
    const recalled = await adapter.recallMessage(account, { conversationId: 'wxid_c', messageId: 'm1' });
    assert.equal(recalled.recalled, true);
    const social = await adapter.socialRequest(account, { path: '/contacts', body: { action: 'list', payload: {} } });
    assert.equal(social.ok, true);
    await assert.rejects(
      adapter.socialRequest(account, { path: '/moments', body: { action: 'list', payload: {} } }),
      (error: unknown) => error instanceof ProtocolCapabilityError && error.code === 'transient',
    );
    await assert.rejects(
      adapter.socialRequest(account, { path: '/not-allowed', body: {} }),
      (error: unknown) => error instanceof ProtocolCapabilityError && error.code === 'unsupported',
    );

    // Worker 事件进入对应账号的 AdapterHandlers：message/social/risk/status。
    const socialEvents: Array<Record<string, unknown>> = [];
    ctx.bridge.events.subscribe((event) => {
      if (event.type === 'social') socialEvents.push(event.data as Record<string, unknown>);
    });
    const cursorFile = path.join(dir, 'methods.cursor');
    env.emitEvent('workerMethods', {
      event: 'message',
      cursor: '501',
      data: {
        conversationId: 'wxid_evt', conversationName: '事件会话', conversationType: 'private',
        senderId: 'wxid_evt', senderName: '事件', kind: 'text', content: '来自 Worker 的消息', externalId: 'worker_evt_1', timestamp: Date.now(),
      },
    });
    await waitFor(async () => {
      const messages = (await ctx.api('GET', `/api/messages?accountId=${accountId}&conversationId=wxid_evt`)).json().messages;
      return messages.length === 1 ? messages : null;
    }, 4000);
    await waitFor(() => existsSync(cursorFile) && readFileSync(cursorFile, 'utf8').includes('501'), 3000);
    const ackCount = env.readLog('workerMethods').filter((item) => item.event === 'ack').length;
    assert.equal(ackCount, 1, '带 cursor 的 message 事件应在业务处理后 ack');

    env.emitEvent('workerMethods', { event: 'status', data: { online: false } });
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'offline', 3000);
    env.emitEvent('workerMethods', { event: 'status', data: { online: true, wxid: 'wxid_fake_worker', nickname: 'Fake Worker' } });
    await waitFor(async () => {
      const current = (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account;
      return current.status === 'online' && current.wxid === 'wxid_fake_worker';
    }, 3000);

    env.emitEvent('workerMethods', { event: 'risk', data: { type: 'environment_abnormal', message: '环境异常' } });
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'risk_paused', 3000);
    assert.equal((await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.riskReason, 'environment_abnormal');
    const resumed = await ctx.api('POST', `/api/accounts/${accountId}/resume`);
    assert.equal(resumed.statusCode, 200, resumed.body);
    await waitFor(async () => (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account.status === 'online', 3000);

    env.emitEvent('workerMethods', { event: 'social', data: { kind: 'contact.updated', data: { id: 'wxid_c' } } });
    await waitFor(() => socialEvents.length >= 1, 3000);
    assert.equal(socialEvents[0].accountId, accountId);
    assert.equal(env.readLog('workerMethods').filter((item) => item.event === 'ack').length, ackCount, '无 cursor 的事件不需要 ack');

    // protocolJson 的错误分类保留：risk 映射为 AdapterSendError('risk')。
    env.setConfig({
      protocolResponses: {
        ...protocolResponses,
        '/stickers': { status: 200, body: { ok: false, error: { code: 'risk', message: '风控' } } },
      },
    }, 'workerMethods');
    await assert.rejects(
      adapter.listStickers(account),
      (error: unknown) => error instanceof AdapterSendError && error.code === 'risk' && error.message === '风控',
    );
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('升级兼容：旧账号保留 baseUrl/apiKey 时仍优先使用核心托管 Worker', async () => {
  const dir = makeTempDir('wxbridge-worker-legacy-');
  const tokenFile = path.join(dir, 'agent.token');
  writeFileSync(tokenFile, 'fake-agent-token\n');
  const env = writeFakeNativeWorker(dir);
  const ctx = await createTestApp({
    overrides: {
      localNativeApiUrl: 'http://127.0.0.1:19991',
      localNativeApiKey: 'old-key',
      localNativeApiScript: undefined,
      localNativeWorkerScript: env.script,
      localNativeAccount: 'legacyWorker',
      localNativeCursorFile: path.join(dir, 'legacy.cursor'),
      localWxBin: process.execPath,
      localAgentUrl: 'http://127.0.0.1:19990',
      localAgentTokenFile: tokenFile,
      localPython: process.execPath,
      localCliEntry: process.execPath,
    },
  });
  try {
    const created = await ctx.api('POST', '/api/accounts', {
      name: '旧 HTTP 配置升级号',
      adapter: 'native-api',
      adapterConfig: { baseUrl: 'http://127.0.0.1:19991', apiKey: 'old-key', autoStart: true },
    });
    assert.equal(created.statusCode, 201, created.body);
    const accountId = created.json().account.id as string;
    await waitFor(async () => {
      const account = (await ctx.api('GET', `/api/accounts/${accountId}`)).json().account;
      return account.status === 'online' && account.connected === true;
    }, 5000);
    const start = env.readLog('legacyWorker').filter((item) => item.event === 'start');
    assert.equal(start.length, 1, '旧 baseUrl 账号应由核心拉起 Worker');
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
