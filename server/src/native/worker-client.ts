import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { REPO_ROOT, type AppConfig } from '../config.js';
import type { LoggerLike } from '../domain/logger.js';

/** 启动一个账号 Native Worker 所需的全部参数（不包含任何 HTTP host/port/apiKey）。 */
export interface NativeWorkerTarget {
  python: string;
  script: string;
  wxBin: string;
  serverUrl: string;
  tokenFile: string;
  account: string;
  cursorFile: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface NativeWorkerBinding {
  alias: string;
  cursorFile: string;
}

/** 从核心配置与本机账号绑定构造 Worker 启动参数；缺配置或文件不存在时返回 null（账号保持离线）。 */
export function makeLocalWorkerTarget(config: AppConfig, binding: NativeWorkerBinding): NativeWorkerTarget | null {
  const { localPython, localNativeWorkerScript, localWxBin, localAgentUrl, localAgentTokenFile } = config;
  if (!localPython || !localNativeWorkerScript || !localWxBin || !localAgentUrl || !localAgentTokenFile) return null;
  if (!binding.alias.trim() || !binding.cursorFile.trim()) return null;
  // 只要求 Worker 脚本存在；wx/token 是否可用由 Worker 自身健康检查反映（便于测试替身与延迟挂载场景）。
  if (!existsSync(localNativeWorkerScript)) return null;
  return {
    python: localPython,
    script: localNativeWorkerScript,
    wxBin: localWxBin,
    serverUrl: localAgentUrl,
    tokenFile: localAgentTokenFile,
    account: binding.alias,
    cursorFile: binding.cursorFile,
    cwd: REPO_ROOT,
  };
}

export interface NativeWorkerOptions {
  /** 等待首条 ready 的时间；超时杀掉进程并进入重启退避。 */
  readyTimeoutMs?: number;
  /** 未显式传入 timeoutMs 的默认请求超时。 */
  requestTimeoutMs?: number;
  /** SIGTERM 后等待进程退出的宽限时间，超时 SIGKILL。 */
  stopGraceMs?: number;
  /** stdout 单行 JSON 上限，防止恶意/异常的大输出撑爆内存（默认 64MiB，容纳 25MB 媒体 base64）。 */
  maxLineBytes?: number;
  /** stderr 单行缓冲上限。 */
  maxStderrLineBytes?: number;
  /** 同账号同时在途请求上限。 */
  maxConcurrentRequests?: number;
  /** 同账号等待发送的请求队列上限。 */
  maxQueuedRequests?: number;
  /** 待处理事件队列上限（溢出丢弃，未 ack 的事件会由 Worker 重放）。 */
  maxEventQueue?: number;
  /** 子进程异常退出后的指数退避重启基数。 */
  restartBaseDelayMs?: number;
  restartMaxDelayMs?: number;
  restartFactor?: number;
  /** Worker ready 后稳定运行这么久，重置退避计数。 */
  stableResetMs?: number;
}

export interface ResolvedNativeWorkerOptions {
  readyTimeoutMs: number;
  requestTimeoutMs: number;
  stopGraceMs: number;
  maxLineBytes: number;
  maxStderrLineBytes: number;
  maxConcurrentRequests: number;
  maxQueuedRequests: number;
  maxEventQueue: number;
  restartBaseDelayMs: number;
  restartMaxDelayMs: number;
  restartFactor: number;
  stableResetMs: number;
}

export const DEFAULT_NATIVE_WORKER_OPTIONS: ResolvedNativeWorkerOptions = {
  readyTimeoutMs: 15_000,
  requestTimeoutMs: 30_000,
  stopGraceMs: 2000,
  maxLineBytes: 64 * 1024 * 1024,
  maxStderrLineBytes: 8 * 1024,
  maxConcurrentRequests: 4,
  maxQueuedRequests: 64,
  maxEventQueue: 512,
  restartBaseDelayMs: 1000,
  restartMaxDelayMs: 30_000,
  restartFactor: 2,
  stableResetMs: 30_000,
};

function resolveOptions(options: NativeWorkerOptions = {}): ResolvedNativeWorkerOptions {
  const resolved = { ...DEFAULT_NATIVE_WORKER_OPTIONS };
  for (const key of Object.keys(resolved) as Array<keyof ResolvedNativeWorkerOptions>) {
    const value = options[key];
    if (value !== undefined && Number.isFinite(value) && value > 0) resolved[key] = value;
  }
  resolved.maxConcurrentRequests = Math.max(1, Math.floor(resolved.maxConcurrentRequests));
  resolved.restartMaxDelayMs = Math.max(resolved.restartBaseDelayMs, resolved.restartMaxDelayMs);
  resolved.restartFactor = Math.max(1, resolved.restartFactor);
  return resolved;
}

export type NativeWorkerErrorCode = 'offline' | 'exited' | 'timeout' | 'cancelled' | 'overloaded' | 'protocol';

export class NativeWorkerError extends Error {
  constructor(
    readonly code: NativeWorkerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'NativeWorkerError';
  }
}

export interface NativeWorkerEvent {
  event: string;
  data: unknown;
  eventId?: string;
  cursor?: string;
}

export interface NativeWorkerHandlers {
  /** 事件业务处理（抛错时核心不回 ack，Worker 会按旧游标重放）。 */
  onEvent(event: NativeWorkerEvent): void | Promise<void>;
  /** 收到 ready 后调用（可用于立即健康检查）。 */
  onReady?(): void | Promise<void>;
  /** 子进程退出时调用（expected=true 表示核心主动 stop 或重启）。 */
  onExit?(info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean }): void;
}

export interface NativeWorkerResponse {
  status: number;
  body: unknown;
}

export interface NativeWorkerRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface PendingRequest {
  id: string;
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
  resolve: (response: NativeWorkerResponse) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  abortCleanup?: () => void;
  settled: boolean;
}

/** 脱敏后再写日志，避免 Worker stderr 中意外出现的 token/密钥进入核心日志。 */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(access[_-]?token|refresh[_-]?token|api[_-]?key|token|secret|password|authorization)\b(\s*[:=]\s*|\s+)([^\s,;]+)/gi, '$1$2[redacted]');
}

/** 逐行切分子进程输出，按字节限制单行大小；内存占用只与当前行和块列表有关。 */
class LineSplitter {
  private chunks: Buffer[] = [];
  private length = 0;

  push(chunk: Buffer, maxBytes: number, onLine: (line: Buffer) => void): boolean {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset);
      if (newline === -1) {
        const part = chunk.subarray(offset);
        this.chunks.push(part);
        this.length += part.length;
        if (this.length > maxBytes) {
          this.reset();
          return false;
        }
        return true;
      }
      const part = chunk.subarray(offset, newline);
      if (part.length > 0) {
        this.chunks.push(part);
        this.length += part.length;
      }
      if (this.length > maxBytes) {
        this.reset();
        return false;
      }
      const line = this.chunks.length === 0
        ? Buffer.alloc(0)
        : (this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.length));
      this.chunks = [];
      this.length = 0;
      onLine(line);
      offset = newline + 1;
    }
    return true;
  }

  reset(): void {
    this.chunks = [];
    this.length = 0;
  }
}

/**
 * 单账号 Native Worker（Node 子进程运行 Python stdio Worker）的客户端：
 * - 每账号独立进程、请求队列/并发上限、请求 id 关联、超时与 AbortSignal 取消；
 * - 子进程退出时所有 pending 请求失败；按指数退避自动重启，stop 后不再重启；
 * - stdout 只解析 JSON 协议行（stderr 单独脱敏转核心日志）；
 * - 事件按到达顺序串行交给业务处理器，带 cursor 的事件只在处理成功后 ack；
 *   处理失败不回 ack，并屏蔽后续游标事件直到 Worker 从旧游标重放该事件。
 */
export class NativeWorkerClient {
  private readonly opts: ResolvedNativeWorkerOptions;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly queuedIds: string[] = [];
  private readonly inflightIds = new Set<string>();
  private readonly stdout = new LineSplitter();
  private stderrBuffer = '';
  private child: ChildProcess | null = null;
  private generation = 0;
  private seq = 0;
  private stopped = false;
  private ready = false;
  private restartAttempt = 0;
  private forceImmediateRestart = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private eventQueue: NativeWorkerEvent[] = [];
  private eventDraining = false;
  private blockedCursor: string | null = null;

  constructor(
    readonly target: NativeWorkerTarget,
    private readonly logger: LoggerLike,
    private readonly handlers: NativeWorkerHandlers,
    options: NativeWorkerOptions = {},
  ) {
    this.opts = resolveOptions(options);
  }

  get options(): ResolvedNativeWorkerOptions {
    return this.opts;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  isRunning(): boolean {
    return this.child !== null;
  }

  isReady(): boolean {
    return this.ready && this.child !== null && !this.stopped;
  }

  start(): void {
    if (this.stopped) return;
    if (this.child || this.restartTimer) return;
    this.spawnWorker();
  }

  /** 立即打断退避/当前进程并重启（外部依赖就绪或健康检查判定卡死时使用）。 */
  restart(reason = 'manual'): void {
    if (this.stopped) return;
    this.restartAttempt = 0;
    this.forceImmediateRestart = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.child) {
      this.logger.info({ account: this.target.account, reason }, 'restarting native worker');
      this.killChild(reason);
    } else {
      this.spawnWorker();
    }
  }

  /** 健康检查成功后调用，避免长期稳定运行的 Worker 偶发退出后仍背负高退避。 */
  noteHealthy(): void {
    this.restartAttempt = 0;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    this.rejectAllPending(new NativeWorkerError('offline', 'Native Worker 已停止'));
    this.eventQueue = [];
    this.stdout.reset();
    this.stderrBuffer = '';
    const child = this.child;
    if (!child || child.exitCode !== null) {
      this.child = null;
      return;
    }
    this.killChild('stop');
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 已退出
        }
        finish();
      }, this.opts.stopGraceMs + 500);
      child.once('exit', finish);
      if (child.exitCode !== null) finish();
    });
  }

  request(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    options: NativeWorkerRequestOptions = {},
  ): Promise<NativeWorkerResponse> {
    return new Promise<NativeWorkerResponse>((resolve, reject) => {
      if (this.stopped) {
        reject(new NativeWorkerError('offline', 'Native Worker 已停止'));
        return;
      }
      if (this.pending.size >= this.opts.maxConcurrentRequests + this.opts.maxQueuedRequests) {
        reject(new NativeWorkerError('overloaded', 'Native Worker 请求队列已满'));
        return;
      }
      if (options.signal?.aborted) {
        reject(new NativeWorkerError('cancelled', '请求已取消'));
        return;
      }
      const timeoutMs = options.timeoutMs ?? this.opts.requestTimeoutMs;
      const id = `w${++this.seq}`;
      const pending: PendingRequest = { id, method, path, body, resolve, reject, settled: false };
      this.pending.set(id, pending);
      this.queuedIds.push(id);
      pending.timer = setTimeout(() => {
        this.failPending(pending, new NativeWorkerError('timeout', `Native Worker 请求超时 (${timeoutMs}ms)：${method} ${path}`));
      }, timeoutMs);
      if (options.signal) {
        const onAbort = () => this.failPending(pending, new NativeWorkerError('cancelled', '请求已取消'));
        options.signal.addEventListener('abort', onAbort, { once: true });
        pending.abortCleanup = () => options.signal?.removeEventListener('abort', onAbort);
      }
      this.pump();
    });
  }

  private spawnWorker(): void {
    if (this.stopped || this.child) return;
    const gen = ++this.generation;
    this.ready = false;
    this.stdout.reset();
    this.stderrBuffer = '';
    let child: ChildProcess;
    try {
      child = spawn(
        this.target.python,
        [
          this.target.script,
          '--wx-bin', this.target.wxBin,
          '--server-url', this.target.serverUrl,
          '--token-file', this.target.tokenFile,
          '--account', this.target.account,
          '--cursor-file', this.target.cursorFile,
          '--stdio',
        ],
        {
          cwd: this.target.cwd ?? REPO_ROOT,
          env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1', ...(this.target.env ?? {}) },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
    } catch (error) {
      this.logger.warn(
        { account: this.target.account, err: error instanceof Error ? error.message : String(error) },
        'failed to spawn native worker',
      );
      this.scheduleRestart('spawn-failed');
      return;
    }
    this.child = child;
    this.logger.info({ account: this.target.account, pid: child.pid }, 'native worker spawned');
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.child === child && this.generation === gen) this.onStdout(gen, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.child === child && this.generation === gen) this.onStderr(chunk);
    });
    child.stdin?.on('error', (error) => {
      if (this.child === child && this.generation === gen) {
        this.logger.debug({ account: this.target.account, err: error.message }, 'native worker stdin error');
      }
    });
    child.once('error', (error) => {
      this.logger.warn(
        { account: this.target.account, err: error.message },
        'native worker process error',
      );
      this.handleExit(gen, child, null, null);
    });
    child.once('exit', (code, signal) => {
      this.handleExit(gen, child, code, signal);
    });
    this.readyTimer = setTimeout(() => {
      if (this.child === child && this.generation === gen && !this.ready) {
        this.logger.warn({ account: this.target.account, timeoutMs: this.opts.readyTimeoutMs }, 'native worker did not become ready in time');
        this.killChild('ready-timeout');
      }
    }, this.opts.readyTimeoutMs);
  }

  private handleExit(gen: number, child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child || this.generation !== gen) return;
    this.child = null;
    this.generation += 1;
    this.ready = false;
    this.clearTimers();
    this.stdout.reset();
    this.stderrBuffer = '';
    this.eventQueue = [];
    const expected = this.stopped;
    this.rejectAllPending(new NativeWorkerError('exited', `Native Worker 已退出 (code=${code ?? '-'}, signal=${signal ?? '-'})`));
    try {
      this.handlers.onExit?.({ code, signal, expected });
    } catch (error) {
      this.logger.warn(
        { account: this.target.account, err: error instanceof Error ? error.message : String(error) },
        'native worker onExit handler failed',
      );
    }
    if (!this.stopped) this.scheduleRestart('exit');
  }

  private scheduleRestart(reason: string): void {
    if (this.stopped || this.restartTimer) return;
    const immediate = this.forceImmediateRestart;
    this.forceImmediateRestart = false;
    const delay = immediate
      ? 0
      : Math.min(
        this.opts.restartBaseDelayMs * Math.pow(this.opts.restartFactor, this.restartAttempt),
        this.opts.restartMaxDelayMs,
      );
    this.restartAttempt = Math.min(this.restartAttempt + 1, 30);
    this.logger.debug(
      { account: this.target.account, reason, delayMs: delay, attempt: this.restartAttempt },
      'scheduling native worker restart',
    );
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopped) this.spawnWorker();
    }, delay);
  }

  private killChild(reason: string): void {
    const child = this.child;
    if (!child) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // 已退出
    }
    const timer = setTimeout(() => {
      if (this.child === child && child.exitCode === null) {
        this.logger.warn({ account: this.target.account, reason }, 'native worker did not exit after SIGTERM; killing');
        try {
          child.kill('SIGKILL');
        } catch {
          // 已退出
        }
      }
    }, this.opts.stopGraceMs);
    timer.unref?.();
  }

  private clearTimers(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.readyTimer = null;
    this.stableTimer = null;
    this.restartTimer = null;
  }

  private onStdout(gen: number, chunk: Buffer): void {
    const ok = this.stdout.push(chunk, this.opts.maxLineBytes, (line) => {
      if (this.generation !== gen || this.stopped) return;
      this.onLine(gen, line.toString('utf8').replace(/\r$/, ''));
    });
    if (!ok && this.generation === gen && !this.stopped) {
      this.protocolViolation(`Native Worker stdout 单行超过上限 ${this.opts.maxLineBytes} 字节`);
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrBuffer += chunk.toString('utf8');
    for (;;) {
      const newline = this.stderrBuffer.indexOf('\n');
      if (newline === -1) break;
      const line = this.stderrBuffer.slice(0, newline).replace(/\r$/, '');
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      this.logStderrLine(line);
    }
    if (this.stderrBuffer.length > this.opts.maxStderrLineBytes) {
      this.logStderrLine(this.stderrBuffer.slice(0, this.opts.maxStderrLineBytes));
      this.stderrBuffer = '';
    }
  }

  private logStderrLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    this.logger.info(
      { account: this.target.account, stream: 'stderr', line: redactSensitiveText(trimmed).slice(0, 2000) },
      'native worker',
    );
  }

  private protocolViolation(message: string): void {
    this.logger.error({ account: this.target.account }, message);
    this.rejectAllPending(new NativeWorkerError('protocol', message));
    this.stdout.reset();
    this.killChild('protocol-violation');
  }

  private onLine(gen: number, line: string): void {
    if (this.generation !== gen || this.stopped) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.logger.debug(
        { account: this.target.account, line: redactSensitiveText(trimmed).slice(0, 500) },
        'native worker non-JSON stdout ignored',
      );
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const frame = parsed as Record<string, unknown>;
    if (frame.type === 'ready') {
      this.onReady(gen);
      return;
    }
    if (frame.type === 'response') {
      const id = typeof frame.id === 'string' ? frame.id : '';
      const pending = this.pending.get(id);
      if (!pending) {
        this.logger.debug({ account: this.target.account, id }, 'native worker response for unknown/expired request ignored');
        return;
      }
      const status = typeof frame.status === 'number' && Number.isFinite(frame.status) ? frame.status : 500;
      this.resolvePending(pending, { status, body: frame.body });
      return;
    }
    if (frame.type === 'event') {
      if (typeof frame.event !== 'string' || !frame.event) return;
      const eventId = typeof frame.eventId === 'string' && frame.eventId ? frame.eventId : undefined;
      const cursor = frame.cursor !== undefined && frame.cursor !== null && String(frame.cursor).trim() !== ''
        ? String(frame.cursor)
        : undefined;
      this.enqueueEvent({ event: frame.event, data: frame.data, eventId, cursor });
      return;
    }
    this.logger.debug({ account: this.target.account, type: String(frame.type ?? '') }, 'native worker unknown frame ignored');
  }

  private onReady(gen: number): void {
    if (this.ready || this.generation !== gen) return;
    this.ready = true;
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = setTimeout(() => {
      if (this.generation === gen && this.ready) this.restartAttempt = 0;
    }, this.opts.stableResetMs);
    this.pump();
    try {
      const result = this.handlers.onReady?.();
      if (result instanceof Promise) {
        void result.catch((error) => {
          this.logger.warn(
            { account: this.target.account, err: error instanceof Error ? error.message : String(error) },
            'native worker onReady handler failed',
          );
        });
      }
    } catch (error) {
      this.logger.warn(
        { account: this.target.account, err: error instanceof Error ? error.message : String(error) },
        'native worker onReady handler failed',
      );
    }
  }

  private enqueueEvent(event: NativeWorkerEvent): void {
    if (this.stopped) return;
    if (this.eventQueue.length >= this.opts.maxEventQueue) {
      this.logger.warn({ account: this.target.account, event: event.event }, 'native worker event queue full; dropping event');
      return;
    }
    this.eventQueue.push(event);
    if (!this.eventDraining) void this.drainEvents();
  }

  private async drainEvents(): Promise<void> {
    if (this.eventDraining) return;
    this.eventDraining = true;
    try {
      while (!this.stopped && this.eventQueue.length > 0) {
        const event = this.eventQueue.shift() as NativeWorkerEvent;
        await this.dispatchEvent(event);
      }
    } finally {
      this.eventDraining = false;
      if (!this.stopped && this.eventQueue.length > 0) void this.drainEvents();
    }
  }

  private async dispatchEvent(event: NativeWorkerEvent): Promise<void> {
    const cursor = event.cursor;
    // 之前某个游标事件处理失败：不回 ack，并忽略后续游标事件，等待 Worker 从旧游标重放。
    if (cursor !== undefined && this.blockedCursor !== null && cursor !== this.blockedCursor) {
      this.logger.debug(
        { account: this.target.account, event: event.event, cursor, blockedCursor: this.blockedCursor },
        'skipping native worker cursor event while waiting for replay',
      );
      return;
    }
    try {
      await this.handlers.onEvent(event);
    } catch (error) {
      if (cursor !== undefined) {
        this.blockedCursor = cursor;
        this.logger.warn(
          {
            account: this.target.account,
            event: event.event,
            eventId: event.eventId,
            cursor,
            err: error instanceof Error ? error.message : String(error),
          },
          'native worker event handler failed; ack withheld until replay',
        );
      } else {
        this.logger.warn(
          {
            account: this.target.account,
            event: event.event,
            eventId: event.eventId,
            err: error instanceof Error ? error.message : String(error),
          },
          'native worker event handler failed',
        );
      }
      return;
    }
    if (cursor !== undefined) {
      if (this.blockedCursor !== null && cursor === this.blockedCursor) this.blockedCursor = null;
      this.acknowledge(event);
    }
  }

  private acknowledge(event: NativeWorkerEvent): void {
    if (event.cursor === undefined) return;
    const frame: Record<string, unknown> = event.eventId
      ? { type: 'ack', eventId: event.eventId }
      : { type: 'ack', cursor: event.cursor };
    if (!this.writeFrame(frame)) {
      this.logger.debug(
        { account: this.target.account, eventId: event.eventId, cursor: event.cursor },
        'failed to write native worker ack',
      );
    }
  }

  private writeFrame(frame: Record<string, unknown>): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(`${JSON.stringify(frame)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private pump(): void {
    if (!this.ready || this.stopped || !this.child) return;
    while (this.inflightIds.size < this.opts.maxConcurrentRequests && this.queuedIds.length > 0) {
      const id = this.queuedIds.shift() as string;
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.inflightIds.add(id);
      const frame: Record<string, unknown> = { id: pending.id, method: pending.method, path: pending.path };
      if (pending.body !== undefined) frame.body = pending.body;
      if (!this.writeFrame(frame)) {
        this.failPending(pending, new NativeWorkerError('offline', 'Native Worker stdin 不可用'));
      }
    }
  }

  private resolvePending(pending: PendingRequest, response: NativeWorkerResponse): void {
    if (pending.settled) return;
    pending.settled = true;
    if (pending.timer) clearTimeout(pending.timer);
    pending.abortCleanup?.();
    this.pending.delete(pending.id);
    const removedInflight = this.inflightIds.delete(pending.id);
    pending.resolve(response);
    if (removedInflight) this.pump();
  }

  private failPending(pending: PendingRequest, error: Error): void {
    if (pending.settled) return;
    pending.settled = true;
    if (pending.timer) clearTimeout(pending.timer);
    pending.abortCleanup?.();
    this.pending.delete(pending.id);
    const index = this.queuedIds.indexOf(pending.id);
    if (index >= 0) this.queuedIds.splice(index, 1);
    const removedInflight = this.inflightIds.delete(pending.id);
    pending.reject(error);
    if (removedInflight) this.pump();
  }

  private rejectAllPending(error: Error): void {
    for (const pending of [...this.pending.values()]) this.failPending(pending, error);
  }
}
