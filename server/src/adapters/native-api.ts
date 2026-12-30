import { createHash } from 'node:crypto';
import type { AppConfig } from '../config.js';
import type { LoggerLike } from '../domain/logger.js';
import { newId } from '../domain/ids.js';
import {
  AdapterSendError,
  type Account,
  type AdapterAccountInfo,
  type AdapterHandlers,
  type InboundMessage,
  type MessageKind,
  type RiskSignal,
  type RiskSignalType,
  type SendResult,
  type NativeApiConfig,
  type OutboxKind,
} from '../domain/types.js';
import {
  NativeWorkerClient,
  NativeWorkerError,
  makeLocalWorkerTarget,
  type NativeWorkerEvent,
  type NativeWorkerOptions,
  type NativeWorkerTarget,
} from '../native/worker-client.js';
import type { DownloadedAvatar, DownloadedMedia, GroupMemberSummary, MessagingAdapter, StickerSummary } from './types.js';

export interface SseEvent {
  event: string;
  data: string;
}

/** 最小 SSE 解析器：支持多行 data、CRLF、注释心跳；按空行分帧。（旧 HTTP 兼容模式使用） */
export class SseParser {
  private buffer = '';
  private eventName = '';
  private dataLines: string[] = [];

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];
    for (;;) {
      const match = /\r?\n/.exec(this.buffer);
      if (!match) break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.processLine(line, events);
    }
    return events;
  }

  private processLine(line: string, events: SseEvent[]): void {
    if (line === '') {
      if (this.dataLines.length > 0) {
        events.push({ event: this.eventName || 'message', data: this.dataLines.join('\n') });
      }
      this.eventName = '';
      this.dataLines = [];
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.eventName = value;
    else if (field === 'data') this.dataLines.push(value);
  }
}

const RISK_TYPES: readonly RiskSignalType[] = [
  'rate_limited',
  'verification_required',
  'environment_abnormal',
  'session_expired',
  'other',
];
const MESSAGE_KINDS: readonly MessageKind[] = ['text', 'image', 'file', 'voice', 'video', 'sticker', 'chat_history', 'link', 'system', 'other'];

function toInbound(payload: unknown): InboundMessage | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload as Record<string, unknown>;
  if (typeof raw.conversationId !== 'string' || raw.conversationId.trim() === '') return null;
  const conversationId = raw.conversationId.trim();
  const conversationType = raw.conversationType === 'group' ? 'group' : 'private';
  const senderId = typeof raw.senderId === 'string' && raw.senderId.trim() !== '' ? raw.senderId.trim() : conversationId;
  const kind = MESSAGE_KINDS.includes(raw.kind as MessageKind) ? (raw.kind as MessageKind) : 'other';
  return {
    externalId: typeof raw.externalId === 'string' && raw.externalId !== '' ? raw.externalId : undefined,
    conversationId,
    conversationName: typeof raw.conversationName === 'string' ? raw.conversationName : undefined,
    conversationType,
    senderId,
    senderName: typeof raw.senderName === 'string' ? raw.senderName : undefined,
    kind,
    content: typeof raw.content === 'string' ? raw.content : String(raw.content ?? ''),
    isSelf: raw.isSelf === true,
    timestamp: typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp) ? raw.timestamp : undefined,
    ...(raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? { meta: raw.meta as Record<string, unknown> } : {}),
  };
}

interface HttpConn {
  accountId: string;
  baseUrl: string;
  apiKey?: string;
  handlers: AdapterHandlers;
  connected: boolean;
  stopped: boolean;
  sseAbort?: AbortController;
  wake?: () => void;
  reconnectRequested?: boolean;
  task?: Promise<void>;
  capabilities?: Record<string, unknown>;
}

interface WorkerConn {
  accountId: string;
  handlers: AdapterHandlers;
  client: NativeWorkerClient;
  connected: boolean;
  stopped: boolean;
  capabilities?: Record<string, unknown>;
  healthTimer?: NodeJS.Timeout;
  healthRunning: boolean;
  healthTimeouts: number;
}

export interface NativeApiAdapterOptions {
  worker?: NativeWorkerOptions;
  /** Worker 模式下健康检查（GET /health）的轮询间隔。 */
  workerHealthIntervalMs?: number;
  workerHealthTimeoutMs?: number;
  /** 连续健康检查超时次数达到该值后重启 Worker。 */
  workerHealthMaxTimeouts?: number;
  resolveWorkerTarget?: (account: Account) => NativeWorkerTarget | null;
  canStartWorker?: (account: Account) => boolean;
}

export interface NativeApiWorkerBinding {
  resolveWorkerTarget?: (account: Account) => NativeWorkerTarget | null;
  canStartWorker?: (account: Account) => boolean;
}

/** 社交扩展端点保留 Native API/daemon 的原始错误码，供核心做幂等/结果未知语义处理。 */
export class ProtocolCapabilityError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number = 200,
  ) {
    super(message);
    this.name = 'ProtocolCapabilityError';
  }
}

const SOCIAL_REQUEST_PATHS = new Set([
  '/contacts', '/contact-labels', '/friend-requests', '/moments', '/groups',
  '/native/me', '/native/favorites', '/native/transfers', '/native/miniprogram', '/native/messages',
  '/native/chats', '/native/stickers', '/native/calls', '/native/media-jobs', '/native/account-operations',
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function responseBodyOf(body: unknown): Record<string, unknown> | null {
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

/**
 * Native API 适配器。
 *
 * 传输模式：
 * - 账号 adapterConfig.baseUrl 存在：旧 HTTP 兼容模式（GET /health、GET /events SSE、POST ...），
 *   保留给外部/旧测试与旧 CLI 托管的独立 Native API。
 * - 缺省 baseUrl：核心托管 Worker 模式（每账号独立 Native Worker 子进程，stdio JSON 行 IPC）。
 *
 * 所有业务语义（发送错误分类、协议能力、社交扩展端点）在两种模式下保持一致。
 */
export class NativeApiAdapter implements MessagingAdapter {
  readonly type = 'native-api' as const;
  private readonly httpConns = new Map<string, HttpConn>();
  private readonly workerConns = new Map<string, WorkerConn>();
  /** 每账号串行化 start/stop，避免同一账号出现两个 Worker 进程。 */
  private readonly ops = new Map<string, Promise<void>>();
  private closing = false;
  private readonly workerOptions: NativeWorkerOptions;
  private readonly healthIntervalMs: number;
  private readonly healthTimeoutMs: number;
  private readonly healthMaxTimeouts: number;
  private targetResolver: (account: Account) => NativeWorkerTarget | null;
  private workerGate: (account: Account) => boolean;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: LoggerLike,
    options: NativeApiAdapterOptions = {},
  ) {
    this.workerOptions = options.worker ?? {};
    this.healthIntervalMs = options.workerHealthIntervalMs ?? 3000;
    this.healthTimeoutMs = options.workerHealthTimeoutMs ?? 5000;
    this.healthMaxTimeouts = options.workerHealthMaxTimeouts ?? 3;
    this.targetResolver = options.resolveWorkerTarget ?? ((account) => this.defaultWorkerTarget(account));
    this.workerGate = options.canStartWorker
      ?? ((account) => (account.adapterConfig as Partial<NativeApiConfig>).autoStart !== false);
  }

  /** 由组合根注入本机账号注册表解析（alias/cursor 与登录前暂不启动 Worker 的门控）。 */
  configureWorkers(binding: NativeApiWorkerBinding): void {
    if (binding.resolveWorkerTarget) this.targetResolver = binding.resolveWorkerTarget;
    if (binding.canStartWorker) this.workerGate = binding.canStartWorker;
  }

  private defaultWorkerTarget(account: Account): NativeWorkerTarget | null {
    const cfg = account.adapterConfig as Partial<NativeApiConfig>;
    if (cfg.baseUrl) return null;
    const binding = {
      alias: typeof cfg.alias === 'string' && cfg.alias.trim() ? cfg.alias.trim() : this.config.localNativeAccount,
      cursorFile: typeof cfg.cursorFile === 'string' && cfg.cursorFile.trim() ? cfg.cursorFile.trim() : this.config.localNativeCursorFile,
    };
    return makeLocalWorkerTarget(this.config, binding);
  }

  private resolveWorkerTarget(account: Account): NativeWorkerTarget | null {
    try {
      if (!this.workerGate(account)) return null;
    } catch (error) {
      this.logger.warn({ err: errorMessage(error), accountId: account.id }, 'native worker gate failed');
      return null;
    }
    try {
      return this.targetResolver(account);
    } catch (error) {
      this.logger.warn({ err: errorMessage(error), accountId: account.id }, 'native worker target resolution failed');
      return null;
    }
  }

  private enqueue(accountId: string, op: () => Promise<void>): Promise<void> {
    const previous = this.ops.get(accountId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(op);
    const tail = next.catch(() => undefined);
    this.ops.set(accountId, tail);
    void tail.then(() => {
      if (this.ops.get(accountId) === tail) this.ops.delete(accountId);
    });
    return next;
  }

  start(account: Account, handlers: AdapterHandlers): Promise<void> {
    return this.enqueue(account.id, async () => {
      if (this.closing) return;
      await this.teardownAccount(account.id, false);
      const cfg = account.adapterConfig as Partial<NativeApiConfig>;
      // 本机托管账号升级前可能仍保留旧独立 HTTP Native API 的 baseUrl/apiKey；
      // 只要注册表能解析出 Worker 绑定，就必须优先走核心托管 Worker，而不是连接已废弃端口。
      const target = this.resolveWorkerTarget(account);
      if (target) {
        this.startWorker(account.id, target, handlers);
        return;
      }
      if (cfg.baseUrl) {
        this.startHttp(account, cfg.baseUrl, cfg.apiKey, handlers);
        return;
      }
      await this.safe(() => handlers.onStatus(account.id, false));
    });
  }

  stop(accountId: string): Promise<void> {
    return this.enqueue(accountId, async () => {
      await this.teardownAccount(accountId, true);
    });
  }

  async stopAll(): Promise<void> {
    this.closing = true;
    const ids = new Set<string>([...this.httpConns.keys(), ...this.workerConns.keys(), ...this.ops.keys()]);
    await Promise.all([...ids].map((accountId) => this.stop(accountId).catch(() => undefined)));
  }

  private async teardownAccount(accountId: string, notifyOffline: boolean): Promise<void> {
    this.teardownHttp(accountId, notifyOffline);
    const worker = this.workerConns.get(accountId);
    if (!worker) return;
    this.workerConns.delete(accountId);
    worker.stopped = true;
    if (worker.healthTimer) {
      clearTimeout(worker.healthTimer);
      worker.healthTimer = undefined;
    }
    const wasConnected = worker.connected;
    worker.connected = false;
    await worker.client.stop().catch((error) => {
      this.logger.debug({ err: errorMessage(error), accountId }, 'native worker stop failed');
    });
    if (wasConnected && notifyOffline) {
      await this.safe(() => worker.handlers.onStatus(accountId, false));
    }
  }

  private startHttp(account: Account, baseUrl: string, apiKey: string | undefined, handlers: AdapterHandlers): void {
    const conn: HttpConn = {
      accountId: account.id,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      apiKey,
      handlers,
      connected: false,
      stopped: false,
    };
    this.httpConns.set(account.id, conn);
    conn.task = this.runHttp(conn).catch((error) => {
      this.logger.error({ err: error, accountId: account.id }, 'Native API connection loop crashed');
    });
  }

  private startWorker(accountId: string, target: NativeWorkerTarget, handlers: AdapterHandlers): void {
    const conn = {
      accountId,
      handlers,
      client: undefined as unknown as NativeWorkerClient,
      connected: false,
      stopped: false,
      healthRunning: false,
      healthTimeouts: 0,
    } satisfies WorkerConn;
    const client = new NativeWorkerClient(
      target,
      this.logger,
      {
        onEvent: (event) => this.dispatchWorkerEvent(conn, event),
        onReady: () => {
          if (!conn.stopped) void this.checkWorkerHealth(conn);
        },
        onExit: () => this.handleWorkerExit(conn),
      },
      this.workerOptions,
    );
    conn.client = client;
    this.workerConns.set(accountId, conn);
    this.logger.info({ accountId, workerAccount: target.account }, 'starting native worker');
    client.start();
  }

  private handleWorkerExit(conn: WorkerConn): void {
    if (conn.stopped) return;
    if (conn.healthTimer) {
      clearTimeout(conn.healthTimer);
      conn.healthTimer = undefined;
    }
    const wasConnected = conn.connected;
    conn.connected = false;
    conn.healthTimeouts = 0;
    if (wasConnected) {
      void this.safe(() => conn.handlers.onStatus(conn.accountId, false));
    }
  }

  private async checkWorkerHealth(conn: WorkerConn): Promise<void> {
    if (conn.stopped) return;
    if (conn.healthTimer) {
      clearTimeout(conn.healthTimer);
      conn.healthTimer = undefined;
    }
    if (conn.healthRunning) return;
    conn.healthRunning = true;
    try {
      const response = await conn.client.request('GET', '/health', undefined, { timeoutMs: this.healthTimeoutMs });
      if (conn.stopped || this.workerConns.get(conn.accountId) !== conn) return;
      const body = responseBodyOf(response.body) as { ok?: unknown; account?: unknown; capabilities?: unknown } | null;
      if (response.status === 200 && body?.ok === true) {
        conn.healthTimeouts = 0;
        conn.capabilities = body.capabilities && typeof body.capabilities === 'object' && !Array.isArray(body.capabilities)
          ? body.capabilities as Record<string, unknown>
          : {};
        const info = body.account && typeof body.account === 'object' && !Array.isArray(body.account)
          ? body.account as AdapterAccountInfo
          : undefined;
        conn.client.noteHealthy();
        if (!conn.connected) {
          conn.connected = true;
          await this.safe(() => conn.handlers.onStatus(conn.accountId, true, info));
        }
      } else {
        conn.healthTimeouts = 0;
        if (conn.connected) {
          conn.connected = false;
          await this.safe(() => conn.handlers.onStatus(conn.accountId, false));
        }
      }
    } catch (error) {
      if (conn.stopped || this.workerConns.get(conn.accountId) !== conn) return;
      if (error instanceof NativeWorkerError && error.code === 'timeout') {
        conn.healthTimeouts += 1;
        if (conn.healthTimeouts >= this.healthMaxTimeouts) {
          conn.healthTimeouts = 0;
          this.logger.warn({ accountId: conn.accountId }, 'native worker health check timed out repeatedly; restarting');
          conn.client.restart('health-timeout');
        }
      }
    } finally {
      conn.healthRunning = false;
      if (!conn.stopped && this.workerConns.get(conn.accountId) === conn && conn.client.isRunning()) {
        if (conn.healthTimer) clearTimeout(conn.healthTimer);
        conn.healthTimer = setTimeout(() => {
          conn.healthTimer = undefined;
          void this.checkWorkerHealth(conn);
        }, this.healthIntervalMs);
      }
    }
  }

  /** Worker 事件进入业务处理器；处理器抛错时向上抛出，客户端据此不回 ack 并等待 Worker 重放。 */
  private async dispatchWorkerEvent(conn: WorkerConn, event: NativeWorkerEvent): Promise<void> {
    if (conn.stopped) return;
    const payload = event.data;
    if (event.event === 'message') {
      const message = toInbound(payload);
      if (message) {
        await conn.handlers.onInbound(conn.accountId, message);
      } else {
        this.logger.debug({ accountId: conn.accountId }, 'ignored invalid native worker message event');
      }
      return;
    }
    if (event.event === 'risk') {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const type = RISK_TYPES.includes(raw.type as RiskSignalType) ? (raw.type as RiskSignalType) : 'other';
      const signal: RiskSignal = { type, message: typeof raw.message === 'string' ? raw.message : undefined };
      await conn.handlers.onRisk(conn.accountId, signal);
      return;
    }
    if (event.event === 'status') {
      const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      if (typeof raw.online === 'boolean') {
        const info: AdapterAccountInfo = {};
        if (typeof raw.wxid === 'string') info.wxid = raw.wxid;
        if (typeof raw.nickname === 'string') info.nickname = raw.nickname;
        await conn.handlers.onStatus(conn.accountId, raw.online === true, info);
      }
      return;
    }
    if (event.event === 'social') {
      await conn.handlers.onSocial?.(conn.accountId, payload);
      return;
    }
    this.logger.debug({ accountId: conn.accountId, event: event.event }, 'unknown native worker event ignored');
  }

  isConnected(accountId: string): boolean {
    return this.httpConns.get(accountId)?.connected === true || this.workerConns.get(accountId)?.connected === true;
  }

  reconnect(accountId: string): void {
    const http = this.httpConns.get(accountId);
    if (http && !http.stopped) {
      http.reconnectRequested = true;
      http.wake?.();
      return;
    }
    const worker = this.workerConns.get(accountId);
    if (worker && !worker.stopped) worker.client.restart('manual-reconnect');
  }

  // -------------------------------------------------------------------------
  // 旧 HTTP 模式连接循环（保持原有行为）
  // -------------------------------------------------------------------------

  private teardownHttp(accountId: string, notifyOffline: boolean): void {
    const conn = this.httpConns.get(accountId);
    if (!conn) return;
    this.httpConns.delete(accountId);
    conn.stopped = true;
    const wasConnected = conn.connected;
    conn.connected = false;
    conn.sseAbort?.abort();
    conn.wake?.();
    if (wasConnected && notifyOffline) {
      void Promise.resolve(conn.handlers.onStatus(accountId, false)).catch(() => undefined);
    }
  }

  private headers(conn: HttpConn, extra: Record<string, string>): Record<string, string> {
    return {
      ...(conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {}),
      ...extra,
    };
  }

  private async runHttp(conn: HttpConn): Promise<void> {
    let backoff = 1000;
    while (!conn.stopped) {
      let reached = false;
      try {
        await this.connectHttpOnce(conn, () => {
          reached = true;
        });
      } catch (error) {
        if (!conn.stopped) {
          this.logger.debug({ accountId: conn.accountId, err: errorMessage(error) }, 'Native API connection interrupted');
        }
      }
      if (conn.stopped) break;
      if (conn.connected) {
        conn.connected = false;
        conn.sseAbort?.abort();
        conn.sseAbort = undefined;
        await this.safe(() => conn.handlers.onStatus(conn.accountId, false));
      }
      if (conn.stopped) break;
      if (conn.reconnectRequested) {
        conn.reconnectRequested = false;
        backoff = 1000;
        continue;
      }
      await this.sleep(conn, reached ? 1000 : backoff);
      if (conn.reconnectRequested) {
        conn.reconnectRequested = false;
        backoff = 1000;
      } else {
        backoff = reached ? 1000 : Math.min(backoff * 2, 5000);
      }
    }
  }

  private async connectHttpOnce(conn: HttpConn, onConnected: () => void): Promise<void> {
    const healthResponse = await fetch(`${conn.baseUrl}/health`, {
      headers: this.headers(conn, { accept: 'application/json' }),
      signal: AbortSignal.timeout(5000),
    });
    if (!healthResponse.ok) throw new Error(`health returned HTTP ${healthResponse.status}`);
    const health = (await healthResponse.json()) as {
      ok?: boolean;
      account?: AdapterAccountInfo;
      capabilities?: Record<string, unknown>;
    };
    if (health.ok !== true) throw new Error('health reported not ok');
    if (conn.stopped) return;
    conn.capabilities = health.capabilities && typeof health.capabilities === 'object' ? health.capabilities : {};

    const abort = new AbortController();
    conn.sseAbort = abort;
    const response = await fetch(`${conn.baseUrl}/events`, {
      headers: this.headers(conn, { accept: 'text/event-stream' }),
      signal: abort.signal,
    });
    if (!response.ok || !response.body) throw new Error(`events returned HTTP ${response.status}`);
    if (conn.stopped) {
      abort.abort();
      return;
    }
    conn.connected = true;
    onConnected();
    const account = health.account && typeof health.account === 'object' ? health.account : undefined;
    await this.safe(() => conn.handlers.onStatus(conn.accountId, true, account));
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const events = parser.push(decoder.decode(value, { stream: true }));
        for (const event of events) {
          if (conn.stopped) break;
          await this.dispatchSse(conn, event);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // reader 可能已因 abort 释放
      }
    }
  }

  private async dispatchSse(conn: HttpConn, event: SseEvent): Promise<void> {
    let payload: unknown;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (event.event === 'message') {
      const message = toInbound(payload);
      if (message) await this.safe(() => conn.handlers.onInbound(conn.accountId, message));
      return;
    }
    if (event.event === 'risk') {
      const raw = (payload ?? {}) as Record<string, unknown>;
      const type = RISK_TYPES.includes(raw.type as RiskSignalType) ? (raw.type as RiskSignalType) : 'other';
      const signal: RiskSignal = { type, message: typeof raw.message === 'string' ? raw.message : undefined };
      await this.safe(() => conn.handlers.onRisk(conn.accountId, signal));
      return;
    }
    if (event.event === 'status') {
      const raw = (payload ?? {}) as Record<string, unknown>;
      if (typeof raw.online === 'boolean') {
        const info: AdapterAccountInfo = {};
        if (typeof raw.wxid === 'string') info.wxid = raw.wxid;
        if (typeof raw.nickname === 'string') info.nickname = raw.nickname;
        await this.safe(() => conn.handlers.onStatus(conn.accountId, raw.online === true, info));
      }
      return;
    }
    if (event.event === 'social') {
      await this.safe(() => conn.handlers.onSocial?.(conn.accountId, payload));
    }
  }

  private sleep(conn: HttpConn, ms: number): Promise<void> {
    if (conn.reconnectRequested) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        if (conn.wake === wake) conn.wake = undefined;
        resolve();
      };
      const timer = setTimeout(wake, ms);
      conn.wake = wake;
    });
  }

  // -------------------------------------------------------------------------
  // 统一传输调用（HTTP / Worker）
  // -------------------------------------------------------------------------

  private async callNativeJson(
    account: Account,
    method: 'GET' | 'POST',
    path: string,
    payload: Record<string, unknown> | undefined,
    timeoutMs: number,
    failureLabel: string,
  ): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const http = this.httpConns.get(account.id);
    if (http) {
      if (!http.connected) throw new AdapterSendError('offline', 'Native API 未连接');
      let response: Response;
      try {
        response = await fetch(`${http.baseUrl}${path}`, {
          method,
          headers: this.headers(http, method === 'GET' ? {} : { 'content-type': 'application/json' }),
          ...(method === 'GET' || payload === undefined ? {} : { body: JSON.stringify(payload) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new AdapterSendError('transient', `${failureLabel}：${errorMessage(error)}`);
      }
      let body: Record<string, unknown> | null = null;
      try {
        body = responseBodyOf(await response.json());
      } catch {
        body = null;
      }
      return { status: response.status, body };
    }
    const worker = this.workerConns.get(account.id);
    if (!worker) throw new AdapterSendError('offline', 'Native API 未连接');
    if (!worker.connected) throw new AdapterSendError('offline', 'Native API 未连接');
    try {
      const response = await worker.client.request(method, path, payload, { timeoutMs });
      return { status: response.status, body: responseBodyOf(response.body) };
    } catch (error) {
      if (error instanceof NativeWorkerError) {
        const code = error.code === 'offline' || error.code === 'exited' ? 'offline' : 'transient';
        throw new AdapterSendError(code, `${failureLabel}：${error.message}`);
      }
      throw new AdapterSendError('transient', `${failureLabel}：${errorMessage(error)}`);
    }
  }

  async send(
    account: Account,
    to: string,
    content: string,
    options?: { kind?: OutboxKind; mediaPath?: string | null; requestId?: string; meta?: Record<string, unknown> },
  ): Promise<SendResult> {
    const sticker = options?.meta?.sticker && typeof options.meta.sticker === 'object'
      ? options.meta.sticker as { id?: unknown; pack?: unknown }
      : null;
    const sendOptions = options?.meta?.sendOptions && typeof options.meta.sendOptions === 'object'
      ? options.meta.sendOptions as Record<string, unknown>
      : null;
    const nativeSend = options?.meta?.nativeSend && typeof options.meta.nativeSend === 'object'
      ? options.meta.nativeSend as Record<string, unknown>
      : null;
    const nativeForward = options?.meta?.nativeForward && typeof options.meta.nativeForward === 'object'
      ? options.meta.nativeForward as Record<string, unknown>
      : null;
    if (nativeSend && nativeForward) {
      throw new AdapterSendError('invalid', 'nativeSend 与 nativeForward 不能同时提供');
    }
    const response = await this.callNativeJson(
      account,
      'POST',
      '/messages',
      {
        conversationId: to,
        kind: options?.kind ?? 'text',
        content,
        ...(options?.mediaPath ? { mediaPath: options.mediaPath } : {}),
        ...(options?.kind === 'sticker' && sticker && typeof sticker.id === 'string'
          ? { stickerId: sticker.id, ...(typeof sticker.pack === 'string' ? { stickerPack: sticker.pack } : {}) }
          : {}),
        ...(sendOptions ? {
          ...(typeof sendOptions.quoteMessageId === 'string' ? { quoteMessageId: sendOptions.quoteMessageId } : {}),
          ...(typeof sendOptions.quoteServerId === 'string' ? { quoteServerId: sendOptions.quoteServerId } : {}),
          ...(typeof sendOptions.quoteText === 'string' ? { quoteText: sendOptions.quoteText } : {}),
          ...(typeof sendOptions.quoteOccurrence === 'number' ? { quoteOccurrence: sendOptions.quoteOccurrence } : {}),
          ...(Array.isArray(sendOptions.mentions) ? { mentions: sendOptions.mentions.filter((item): item is string => typeof item === 'string') } : {}),
          ...(sendOptions.mentionAll === true ? { mentionAll: true } : {}),
        } : {}),
        ...(nativeSend ? { nativeSend } : {}),
        ...(nativeForward ? { nativeForward } : {}),
        // 同一条 outbox 任务在重试时复用 requestId；Native 服务将其作为 wx --idempotency-key，
        // 避免“已送达但响应超时”后重试造成重复外发。
        requestId: options?.requestId ?? newId('req'),
      },
      nativeSend || nativeForward ? 65_000 : options?.kind && options.kind !== 'text' ? 45_000 : 15_000,
      'Native API 请求失败',
    );
    const body = response.body;
    if (response.status >= 200 && response.status < 300 && body && body.ok === true) {
      return { messageId: typeof body.messageId === 'string' ? body.messageId : undefined };
    }
    const errorBody = (body?.error ?? {}) as { code?: string; message?: string };
    const message = typeof errorBody.message === 'string' ? errorBody.message : `Native API 返回 HTTP ${response.status}`;
    if (errorBody.code === 'risk' || errorBody.code === 'transient' || errorBody.code === 'invalid' || errorBody.code === 'offline' || errorBody.code === 'unsupported') {
      throw new AdapterSendError(errorBody.code, message);
    }
    // 无法识别的错误结构按 HTTP 状态归类
    throw new AdapterSendError(response.status >= 500 ? 'transient' : 'invalid', message);
  }

  /** 从 Native 服务下载消息附件（Base64 响应），只负责传输，大小/落盘由调用方校验。 */
  async fetchMedia(
    account: Account,
    request: { conversationId: string; messageId: string; maxBytes?: number },
  ): Promise<DownloadedMedia> {
    const response = await this.callNativeJson(account, 'POST', '/media', request, 45_000, 'Native API 媒体请求失败');
    const body = response.body;
    const errorBody = (body?.error ?? {}) as { code?: string; message?: string };
    if (response.status >= 200 && response.status < 300 && body && body.ok === true) {
      const media = body.media as { contentBase64?: unknown; contentType?: unknown; filename?: unknown; sha256?: unknown } | undefined;
      if (!media || typeof media.contentBase64 !== 'string') {
        throw new AdapterSendError('transient', 'Native API 媒体响应缺少 contentBase64');
      }
      const bytes = Buffer.from(media.contentBase64, 'base64');
      const maxBytes = request.maxBytes ?? 25 * 1024 * 1024;
      if (bytes.length === 0) throw new AdapterSendError('invalid', '下载的媒体为空');
      if (bytes.length > maxBytes) throw new AdapterSendError('invalid', `媒体文件超过上限 ${maxBytes} 字节`);
      return {
        bytes,
        contentType: typeof media.contentType === 'string' ? media.contentType : 'application/octet-stream',
        filename: typeof media.filename === 'string' ? media.filename : '',
        size: bytes.length,
        sha256: typeof media.sha256 === 'string' ? media.sha256 : createHash('sha256').update(bytes).digest('hex'),
      };
    }
    const message = typeof errorBody.message === 'string' ? errorBody.message : `Native API 返回 HTTP ${response.status}`;
    if (errorBody.code === 'risk' || errorBody.code === 'transient' || errorBody.code === 'invalid' || errorBody.code === 'offline' || errorBody.code === 'unsupported') {
      throw new AdapterSendError(errorBody.code, message);
    }
    throw new AdapterSendError(response.status >= 500 ? 'transient' : 'invalid', message);
  }

  async fetchAvatar(
    account: Account,
    request: { kind: 'self' | 'contact' | 'group'; target?: string },
  ): Promise<DownloadedAvatar> {
    const response = await this.callNativeJson(account, 'POST', '/avatar', request, 30_000, 'Native API 头像请求失败');
    const body = response.body;
    if (response.status < 200 || response.status >= 300 || body?.ok !== true) {
      const errorBody = (body?.error ?? {}) as { code?: string; message?: string };
      throw new AdapterSendError(errorBody.code === 'invalid' ? 'invalid' : 'transient', errorBody.message || 'Native API 头像获取失败');
    }
    const avatar = (body.avatar ?? {}) as { contentBase64?: unknown; contentType?: unknown; size?: unknown };
    if (typeof avatar.contentBase64 !== 'string' || !avatar.contentBase64) {
      throw new AdapterSendError('invalid', 'Native API 返回的头像数据不完整');
    }
    const bytes = Buffer.from(avatar.contentBase64, 'base64');
    if (bytes.length === 0) throw new AdapterSendError('invalid', 'Native API 返回空头像');
    return {
      bytes,
      contentType: typeof avatar.contentType === 'string' && avatar.contentType ? avatar.contentType.split(';')[0].trim() : 'image/png',
      size: bytes.length,
    };
  }

  private async protocolCall(
    account: Account,
    path: string,
    payload: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const method: 'GET' | 'POST' = payload === undefined ? 'GET' : 'POST';
    const http = this.httpConns.get(account.id);
    if (http) {
      if (!http.connected) throw new ProtocolCapabilityError('offline', 'Native API 未连接', 503);
      let response: Response;
      try {
        response = await fetch(`${http.baseUrl}${path}`, {
          method,
          headers: this.headers(http, payload === undefined ? {} : { 'content-type': 'application/json' }),
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const name = (error as Error).name;
        const isTimeout = name === 'TimeoutError' || name === 'AbortError';
        throw new ProtocolCapabilityError(isTimeout ? 'timeout' : 'transient', `Native API 协议请求失败：${errorMessage(error)}`, 503);
      }
      let body: Record<string, unknown> | null = null;
      try {
        body = responseBodyOf(await response.json());
      } catch {
        body = null;
      }
      return this.protocolResult(body, response.status);
    }
    const worker = this.workerConns.get(account.id);
    if (!worker || !worker.connected) throw new ProtocolCapabilityError('offline', 'Native API 未连接', 503);
    let result: { status: number; body: unknown };
    try {
      result = await worker.client.request(method, path, payload, { timeoutMs });
    } catch (error) {
      if (error instanceof NativeWorkerError) {
        const code = error.code === 'timeout' ? 'timeout' : (error.code === 'offline' || error.code === 'exited' ? 'offline' : 'transient');
        throw new ProtocolCapabilityError(code, `Native Worker 协议请求失败：${error.message}`, 503);
      }
      throw new ProtocolCapabilityError('transient', `Native Worker 协议请求失败：${errorMessage(error)}`, 503);
    }
    return this.protocolResult(responseBodyOf(result.body), result.status);
  }

  private protocolResult(body: Record<string, unknown> | null, status: number): Record<string, unknown> {
    if (status >= 200 && status < 300 && body && body.ok === true) return body;
    const errorBody = (body?.error ?? {}) as { code?: string; message?: string };
    const rawCode = typeof errorBody.code === 'string' && errorBody.code.trim() ? errorBody.code.trim() : '';
    const message = typeof errorBody.message === 'string' ? errorBody.message : `Native API 返回 HTTP ${status}`;
    const fallbackCode = status >= 500 ? 'transient' : 'invalid';
    throw new ProtocolCapabilityError(rawCode || fallbackCode, message, status);
  }

  private async protocolJson(
    account: Account,
    path: string,
    payload: Record<string, unknown> | undefined,
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.protocolCall(account, path, payload, timeoutMs);
    } catch (error) {
      if (!(error instanceof ProtocolCapabilityError)) throw error;
      const code = error.code;
      if (code === 'risk' || code === 'transient' || code === 'invalid' || code === 'offline' || code === 'unsupported') {
        throw new AdapterSendError(code, error.message);
      }
      throw new AdapterSendError(error.httpStatus >= 500 ? 'transient' : 'invalid', error.message);
    }
  }

  async socialRequest(
    account: Account,
    request: { path: string; body: Record<string, unknown>; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    if (!SOCIAL_REQUEST_PATHS.has(request.path)) {
      throw new ProtocolCapabilityError('unsupported', `不支持的社交协议端点：${request.path}`, 404);
    }
    const body = await this.protocolCall(account, request.path, request.body, request.timeoutMs ?? 45_000);
    return body;
  }

  capabilities(account: Account): Record<string, unknown> {
    return this.httpConns.get(account.id)?.capabilities ?? this.workerConns.get(account.id)?.capabilities ?? {};
  }

  async listStickers(account: Account): Promise<{ items: StickerSummary[] }> {
    const body = await this.protocolJson(account, '/stickers', undefined, 25_000);
    const items = Array.isArray(body.items) ? body.items : [];
    return {
      items: items
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          id: String(item.id ?? ''),
          ...(typeof item.caption === 'string' && item.caption ? { caption: item.caption } : {}),
          ...(typeof item.pack === 'string' && item.pack ? { pack: item.pack } : {}),
        }))
        .filter((item) => item.id),
    };
  }

  async previewSticker(
    account: Account,
    stickerId: string,
    options?: { preparedId?: string; contactSheet?: boolean },
  ): Promise<DownloadedAvatar> {
    const body = await this.protocolJson(account, '/stickers/preview', {
      ...(stickerId ? { id: stickerId } : {}),
      ...(options?.preparedId ? { preparedId: options.preparedId } : {}),
      ...(options?.contactSheet === true ? { contactSheet: true } : {}),
    }, 40_000);
    const preview = (body.preview ?? {}) as { contentBase64?: unknown; contentType?: unknown; size?: unknown };
    if (typeof preview.contentBase64 !== 'string' || !preview.contentBase64) {
      throw new AdapterSendError('invalid', 'Native API 返回的表情预览数据不完整');
    }
    const bytes = Buffer.from(preview.contentBase64, 'base64');
    if (bytes.length === 0) throw new AdapterSendError('invalid', 'Native API 返回空表情预览');
    return {
      bytes,
      contentType: typeof preview.contentType === 'string' && preview.contentType ? preview.contentType : 'image/png',
      size: bytes.length,
    };
  }

  async chatAction(
    account: Account,
    request: { conversationId: string; action: 'get' | 'read' | 'unread' | 'mute' | 'unmute' | 'pin' | 'unpin' },
  ): Promise<{ action: string; chat?: Record<string, unknown>; result?: Record<string, unknown> }> {
    const body = await this.protocolJson(account, '/chats', request, 40_000);
    return {
      action: typeof body.action === 'string' ? body.action : request.action,
      ...(body.chat && typeof body.chat === 'object' ? { chat: body.chat as Record<string, unknown> } : {}),
      ...(body.result && typeof body.result === 'object' ? { result: body.result as Record<string, unknown> } : {}),
    };
  }

  async groupMembers(
    account: Account,
    request: { conversationId: string; limit?: number },
  ): Promise<{ items: GroupMemberSummary[] }> {
    const body = await this.protocolJson(account, '/group-members', request, 30_000);
    return {
      items: (Array.isArray(body.items) ? body.items : [])
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          id: String(item.id ?? ''),
          ...(typeof item.displayName === 'string' && item.displayName ? { displayName: item.displayName } : {}),
          ...(typeof item.nickname === 'string' && item.nickname ? { nickname: item.nickname } : {}),
          ...(typeof item.roomDisplayName === 'string' && item.roomDisplayName ? { roomDisplayName: item.roomDisplayName } : {}),
          ...(typeof item.mentionName === 'string' && item.mentionName ? { mentionName: item.mentionName } : {}),
          ...(typeof item.alias === 'string' && item.alias ? { alias: item.alias } : {}),
        }))
        .filter((item) => item.id),
    };
  }

  async recallMessage(
    account: Account,
    request: { conversationId: string; messageId: string },
  ): Promise<{ recalled: boolean; messageId: string; state?: string }> {
    const body = await this.protocolJson(account, '/messages/recall', request, 40_000);
    return {
      recalled: body.recalled === true,
      messageId: typeof body.messageId === 'string' ? body.messageId : request.messageId,
      ...(typeof body.state === 'string' ? { state: body.state } : {}),
    };
  }

  private async safe(fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.logger.warn({ err: errorMessage(error) }, 'Native API handler failed');
    }
  }
}
