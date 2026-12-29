import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { FakeClock } from '../src/domain/clock.js';
import type { Bridge } from '../src/bridge.js';
import type { AuthHelper } from '../src/routes/auth.js';

export const ADMIN_TOKEN = 'test-admin-token-0123456789';
export const TEST_START = '2026-12-24T10:00:00+08:00';
export const HOUR = 3_600_000;
export const MINUTE = 60_000;

export type Api = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object | string,
  headers?: Record<string, string>,
) => Promise<LightMyRequestResponse>;

export interface TestApp {
  app: Awaited<ReturnType<typeof buildApp>>['app'];
  bridge: Bridge;
  config: AppConfig;
  auth: AuthHelper;
  clock: FakeClock;
  api: Api;
  dataDir: string;
  close(): Promise<void>;
}

export async function createTestApp(options: {
  clock?: FakeClock;
  overrides?: Partial<AppConfig>;
  env?: Record<string, string>;
  rng?: () => number;
  startScheduler?: boolean;
} = {}): Promise<TestApp> {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'wxbridge-test-'));
  const clock = options.clock ?? new FakeClock(TEST_START);
  const config = loadConfig(
    { WX_BRIDGE_DATA_DIR: dataDir, WX_BRIDGE_LOG_LEVEL: 'silent', ...options.env },
    {
      dataDir,
      adminToken: ADMIN_TOKEN,
      logLevel: 'silent',
      enableMock: true,
      enableDevRoutes: true,
      isProduction: false,
      tickMs: 300,
      webhookRetryDelaysMs: [10, 20, 30],
      webhookTimeoutMs: 2000,
      ...options.overrides,
    },
  );
  const built = await buildApp({ config, clock, rng: options.rng ?? (() => 0), startScheduler: options.startScheduler ?? false });
  const api: Api = (method, url, payload, headers = {}) =>
    built.app.inject({
      method,
      url,
      payload: payload as never,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...headers },
    });
  return {
    app: built.app,
    bridge: built.bridge,
    config: built.config,
    auth: built.auth,
    clock,
    api,
    dataDir,
    close: async () => {
      await built.app.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 3000, intervalMs = 10): Promise<T> {
  const start = Date.now();
  let lastError: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms${lastError ? `: ${(lastError as Error).message}` : ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function createMockAccount(ctx: TestApp, body: Record<string, unknown> = {}): Promise<{ id: string; name: string; [key: string]: unknown }> {
  const response = await ctx.api('POST', '/api/accounts', {
    name: '小桥',
    adapter: 'mock',
    warmupStartedAt: null,
    ...body,
  });
  if (response.statusCode !== 201) throw new Error(`createMockAccount failed: ${response.statusCode} ${response.body}`);
  const account = response.json().account as { id: string; name: string };
  await waitFor(async () => {
    const res = await ctx.api('GET', `/api/accounts/${account.id}`);
    return res.json().account.status === 'online';
  });
  return account;
}

/** 显式开启指定会话的自动回复（测试前置；v15 起新会话默认 off）。 */
export function enableAutoReplyConversations(ctx: TestApp, accountId: string, ...conversationIds: string[]): void {
  for (const conversationId of conversationIds) {
    ctx.bridge.agent.setConversationReplyMode(accountId, conversationId, 'on');
  }
}

export function inbound(ctx: TestApp, accountId: string, payload: Record<string, unknown>): Promise<LightMyRequestResponse> {
  return ctx.api('POST', `/api/dev/accounts/${accountId}/inbound`, payload);
}

export async function tick(ctx: TestApp): Promise<void> {
  await ctx.bridge.scheduler.tick();
}

export async function listOutbox(ctx: TestApp, query = ''): Promise<{ items: any[]; counts: Record<string, number> }> {
  const res = await ctx.api('GET', `/api/outbox${query ? `?${query}` : ''}`);
  if (res.statusCode !== 200) throw new Error(`listOutbox failed: ${res.statusCode} ${res.body}`);
  return res.json();
}

export async function listMessages(ctx: TestApp, accountId: string, conversationId?: string): Promise<any[]> {
  const url = `/api/messages?accountId=${encodeURIComponent(accountId)}${conversationId ? `&conversationId=${encodeURIComponent(conversationId)}` : ''}`;
  const res = await ctx.api('GET', url);
  if (res.statusCode !== 200) throw new Error(`listMessages failed: ${res.statusCode} ${res.body}`);
  return res.json().messages;
}

// ---------- 测试用 HTTP 对端 ----------

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, json: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(json));
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  rawBody: string;
  json: any;
}

/** 实现 Native API Protocol v1 的可编程假 Native API，用于协议级自动化测试。 */
export class FakeNativeApi {
  port = 0;
  requests: RecordedRequest[] = [];
  connections: ServerResponse[] = [];
  account: { wxid: string; nickname: string } = { wxid: 'wxid_native_api_1', nickname: 'Native API 号' };
  healthOk = true;
  capabilities: Record<string, unknown> = { contacts: true, contactLabels: true, friendRequests: true, friendRequestRemoteReject: false, friendRequestRemoteCancel: false, moments: true, groups: true, events: ['friend_request.updated', 'moment_feed.updated', 'moment_notice.committed'] };
  sendHandler: (body: any) => { status: number; body: unknown } = () => ({ status: 200, body: { ok: true, messageId: 'sc_msg_1' } });
  avatarHandler: (body: any) => { status: number; body: unknown } = () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x61, 0x76, 0x61, 0x74, 0x61, 0x72]);
    return { status: 200, body: { ok: true, avatar: { contentBase64: bytes.toString('base64'), contentType: 'image/png', size: bytes.length } } };
  };
  protocolHandler: ((method: string, pathName: string, body: any) => { status: number; body: unknown } | null) | null = null;
  mediaHandler: (body: any) => { status: number; body: unknown } = () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x73, 0x63, 0x2d, 0x6d, 0x65, 0x64, 0x69, 0x61]);
    return {
      status: 200,
      body: {
        ok: true,
        media: {
          contentBase64: bytes.toString('base64'),
          contentType: 'image/png',
          filename: 'media.png',
          size: bytes.length,
          sha256: 'a'.repeat(64),
        },
      },
    };
  };
  private server: ReturnType<typeof createServer> | null = null;

  static async start(): Promise<FakeNativeApi> {
    const nativeApi = new FakeNativeApi();
    nativeApi.server = createServer((req, res) => void nativeApi.handle(req, res));
    await new Promise<void>((resolve) => nativeApi.server!.listen(0, '127.0.0.1', () => resolve()));
    nativeApi.port = (nativeApi.server.address() as AddressInfo).port;
    return nativeApi;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathName = (req.url ?? '/').split('?')[0];
    const rawBody = await readBody(req);
    let json: any = null;
    try {
      json = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      json = null;
    }
    this.requests.push({ method: req.method ?? 'GET', path: pathName, headers: req.headers, rawBody, json });
    if (req.method === 'GET' && pathName === '/health') {
      if (this.healthOk) sendJson(res, 200, { ok: true, account: this.account, version: 'test', capabilities: this.capabilities });
      else sendJson(res, 503, { ok: false });
      return;
    }
    if (req.method === 'GET' && pathName === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': connected\n\n');
      this.connections.push(res);
      const cleanup = () => {
        this.connections = this.connections.filter((c) => c !== res);
      };
      req.on('close', cleanup);
      // 客户端 abort 后由响应侧的 close 事件感知连接断开
      res.on('close', cleanup);
      return;
    }
    if (req.method === 'POST' && pathName === '/messages') {
      const reply = this.sendHandler(json ?? {});
      sendJson(res, reply.status, reply.body);
      return;
    }
    if (req.method === 'POST' && pathName === '/media') {
      const reply = this.mediaHandler(json ?? {});
      sendJson(res, reply.status, reply.body);
      return;
    }
    if (req.method === 'POST' && pathName === '/avatar') {
      const reply = this.avatarHandler(json ?? {});
      sendJson(res, reply.status, reply.body);
      return;
    }
    const custom = this.protocolHandler?.(req.method ?? 'GET', pathName, json);
    if (custom) {
      sendJson(res, custom.status, custom.body);
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  }

  emit(event: string, data: unknown): void {
    for (const res of [...this.connections]) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  }

  dropConnections(): void {
    for (const res of [...this.connections]) res.end();
    this.connections = [];
  }

  async close(): Promise<void> {
    this.dropConnections();
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

export interface WebhookRecord {
  headers: IncomingMessage['headers'];
  rawBody: string;
  json: any;
}

/** 可编程 Webhook 接收端：记录每次请求，可切换响应状态码。 */
export class WebhookReceiver {
  port = 0;
  requests: WebhookRecord[] = [];
  status = 200;
  private server: ReturnType<typeof createServer> | null = null;

  static async start(): Promise<WebhookReceiver> {
    const receiver = new WebhookReceiver();
    receiver.server = createServer(async (req, res) => {
      const rawBody = await readBody(req);
      let json: any = null;
      try {
        json = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        json = null;
      }
      receiver.requests.push({ headers: req.headers, rawBody, json });
      res.writeHead(receiver.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: true }));
    });
    await new Promise<void>((resolve) => receiver.server!.listen(0, '127.0.0.1', () => resolve()));
    receiver.port = (receiver.server.address() as AddressInfo).port;
    return receiver;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/hook`;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}
