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
import type { DownloadedAvatar, DownloadedMedia, GroupMemberSummary, MessagingAdapter, StickerSummary } from './types.js';

export interface SseEvent {
  event: string;
  data: string;
}

/** 最小 SSE 解析器：支持多行 data、CRLF、注释心跳；按空行分帧。 */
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

interface NativeApiConn {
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
  '/native/me', '/native/favorites', '/native/transfers', '/native/miniprogram', '/native/messages', '/native/account-operations',
]);

/**
 * Native API Protocol v1 客户端（核心主动连接 Native API）：
 *   GET /health、GET /events (SSE)、POST /messages。
 * 断线自动重连（1s 起指数退避至 5s）；断开期间账号离线。
 */
export class NativeApiAdapter implements MessagingAdapter {
  readonly type = 'native-api' as const;
  private readonly conns = new Map<string, NativeApiConn>();

  constructor(
    private readonly config: AppConfig,
    private readonly logger: LoggerLike,
  ) {}

  start(account: Account, handlers: AdapterHandlers): void {
    this.teardown(account.id, false);
    const cfg = account.adapterConfig as Partial<NativeApiConfig>;
    if (!cfg.baseUrl) {
      void Promise.resolve(handlers.onStatus(account.id, false)).catch(() => undefined);
      return;
    }
    const conn: NativeApiConn = {
      accountId: account.id,
      baseUrl: cfg.baseUrl.replace(/\/+$/, ''),
      apiKey: cfg.apiKey,
      handlers,
      connected: false,
      stopped: false,
    };
    this.conns.set(account.id, conn);
    conn.task = this.run(conn).catch((error) => {
      this.logger.error({ err: error, accountId: account.id }, 'Native API connection loop crashed');
    });
  }

  stop(accountId: string): void {
    this.teardown(accountId, true);
  }

  async stopAll(): Promise<void> {
    for (const accountId of [...this.conns.keys()]) this.teardown(accountId, true);
  }

  private teardown(accountId: string, notifyOffline: boolean): void {
    const conn = this.conns.get(accountId);
    if (!conn) return;
    this.conns.delete(accountId);
    conn.stopped = true;
    const wasConnected = conn.connected;
    conn.connected = false;
    conn.sseAbort?.abort();
    conn.wake?.();
    if (wasConnected && notifyOffline) {
      void Promise.resolve(conn.handlers.onStatus(accountId, false)).catch(() => undefined);
    }
  }

  isConnected(accountId: string): boolean {
    return this.conns.get(accountId)?.connected === true;
  }

  reconnect(accountId: string): void {
    const conn = this.conns.get(accountId);
    if (!conn || conn.stopped) return;
    conn.reconnectRequested = true;
    conn.wake?.();
  }

  private headers(conn: NativeApiConn, extra: Record<string, string>): Record<string, string> {
    return {
      ...(conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {}),
      ...extra,
    };
  }

  private async run(conn: NativeApiConn): Promise<void> {
    let backoff = 1000;
    while (!conn.stopped) {
      let reached = false;
      try {
        await this.connectOnce(conn, () => {
          reached = true;
        });
      } catch (error) {
        if (!conn.stopped) {
          this.logger.debug({ accountId: conn.accountId, err: (error as Error).message }, 'Native API connection interrupted');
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

  private async connectOnce(conn: NativeApiConn, onConnected: () => void): Promise<void> {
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
          await this.dispatch(conn, event);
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

  private async dispatch(conn: NativeApiConn, event: SseEvent): Promise<void> {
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

  async send(
    account: Account,
    to: string,
    content: string,
    options?: { kind?: OutboxKind; mediaPath?: string | null; requestId?: string; meta?: Record<string, unknown> },
  ): Promise<SendResult> {
    const conn = this.conns.get(account.id);
    if (!conn || !conn.connected) throw new AdapterSendError('offline', 'Native API 未连接');
    const sticker = options?.meta?.sticker && typeof options.meta.sticker === 'object'
      ? options.meta.sticker as { id?: unknown; pack?: unknown }
      : null;
    const sendOptions = options?.meta?.sendOptions && typeof options.meta.sendOptions === 'object'
      ? options.meta.sendOptions as Record<string, unknown>
      : null;
    let response: Response;
    try {
      response = await fetch(`${conn.baseUrl}/messages`, {
        method: 'POST',
        headers: this.headers(conn, { 'content-type': 'application/json' }),
        body: JSON.stringify({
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
          // 同一条 outbox 任务在重试时复用 requestId；Native API 将其作为 wx --idempotency-key，
          // 避免“已送达但响应超时”后重试造成重复外发。
          requestId: options?.requestId ?? newId('req'),
        }),
        signal: AbortSignal.timeout(options?.kind && options.kind !== 'text' ? 45_000 : 15_000),
      });
    } catch (error) {
      throw new AdapterSendError('transient', `Native API 请求失败：${(error as Error).message}`);
    }
    let body: Record<string, unknown> | null = null;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      body = null;
    }
    if (response.ok && body && body.ok === true) {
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

  /** 从 Native API 下载消息附件（Base64 响应），只负责传输，大小/落盘由调用方校验。 */
  async fetchMedia(
    account: Account,
    request: { conversationId: string; messageId: string; maxBytes?: number },
  ): Promise<DownloadedMedia> {
    const conn = this.conns.get(account.id);
    if (!conn || !conn.connected) throw new AdapterSendError('offline', 'Native API 未连接');
    let response: Response;
    try {
      response = await fetch(`${conn.baseUrl}/media`, {
        method: 'POST',
        headers: this.headers(conn, { 'content-type': 'application/json' }),
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (error) {
      throw new AdapterSendError('transient', `Native API 媒体请求失败：${(error as Error).message}`);
    }
    let body: Record<string, unknown> | null = null;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      body = null;
    }
    const errorBody = (body?.error ?? {}) as { code?: string; message?: string };
    if (response.ok && body && body.ok === true) {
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
    const conn = this.conns.get(account.id);
    if (!conn || !conn.connected) throw new AdapterSendError('offline', 'Native API 未连接');
    let response: Response;
    try {
      response = await fetch(`${conn.baseUrl}/avatar`, {
        method: 'POST',
        headers: this.headers(conn, { 'content-type': 'application/json' }),
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new AdapterSendError('transient', `Native API 头像请求失败：${(error as Error).message}`);
    }
    let body: Record<string, unknown> | null = null;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      body = null;
    }
    if (!response.ok || body?.ok !== true) {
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
    const conn = this.conns.get(account.id);
    if (!conn || !conn.connected) throw new ProtocolCapabilityError('offline', 'Native API 未连接', 503);
    let response: Response;
    try {
      response = await fetch(`${conn.baseUrl}${path}`, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: this.headers(conn, payload === undefined ? {} : { 'content-type': 'application/json' }),
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = (error as Error).name;
      const isTimeout = name === 'TimeoutError' || name === 'AbortError';
      throw new ProtocolCapabilityError(isTimeout ? 'timeout' : 'transient', `Native API 协议请求失败：${(error as Error).message}`, 503);
    }
    let body: Record<string, unknown> | null = null;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      body = null;
    }
    if (response.ok && body && body.ok === true) return body;
    const errorBody = (body?.error ?? {}) as { code?: string; message?: string };
    const rawCode = typeof errorBody.code === 'string' && errorBody.code.trim() ? errorBody.code.trim() : '';
    const message = typeof errorBody.message === 'string' ? errorBody.message : `Native API 返回 HTTP ${response.status}`;
    const fallbackCode = response.status >= 500 ? 'transient' : 'invalid';
    throw new ProtocolCapabilityError(rawCode || fallbackCode, message, response.status);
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
    return this.conns.get(account.id)?.capabilities ?? {};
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

  async previewSticker(account: Account, stickerId: string): Promise<DownloadedAvatar> {
    const body = await this.protocolJson(account, '/stickers/preview', { id: stickerId }, 40_000);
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

  private sleep(conn: NativeApiConn, ms: number): Promise<void> {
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

  private async safe(fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.logger.warn({ err: (error as Error).message }, 'Native API handler failed');
    }
  }
}
