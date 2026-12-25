import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { REPO_ROOT, type AppConfig } from '../config.js';
import { unprocessable } from '../domain/errors.js';
import type { LoggerLike } from '../domain/logger.js';

export type LocalLoginStatus = 'idle' | 'starting' | 'waiting' | 'success' | 'failed' | 'cancelled';

export interface LocalLoginSnapshot {
  available: boolean;
  status: LocalLoginStatus;
  message: string;
  authenticated: boolean;
  qrReady: boolean;
  /** 每次轮询的更新标记，前端用于给二维码图片地址加防缓存参数 */
  updatedAt: number;
}

interface LoginState {
  status: LocalLoginStatus;
  message: string;
  authenticated: boolean;
  qrReady: boolean;
  startedAt?: number;
  finishedAt?: number;
}

/**
 * 本机扫码登录编排：由核心启动 `wx-bridge login`（沿用已验证的 CLI 扫码流程），
 * 并通过本机一次性登录页读取二维码与登录状态。不向浏览器暴露 sidecar 地址或密钥。
 */
export class LocalLoginService {
  private child: ChildProcess | null = null;
  private state: LoginState = { status: 'idle', message: '', authenticated: false, qrReady: false };

  constructor(
    private readonly config: AppConfig,
    private readonly logger: LoggerLike,
  ) {}

  get available(): boolean {
    return Boolean(this.config.localSidecarUrl && this.config.localSidecarApiKey && existsSync(this.config.localCliEntry));
  }

  private get loginUrl(): string {
    return this.config.localLoginUrl.replace(/\/+$/, '');
  }

  private snapshotOfState(): LocalLoginSnapshot {
    return { available: this.available, ...this.state, updatedAt: Date.now() };
  }

  async start(options: { forceQr?: boolean } = {}): Promise<LocalLoginSnapshot> {
    if (!this.available) {
      throw unprocessable('local_login_unavailable', '当前服务未接管本机 sidecar，暂时无法使用扫码登录');
    }
    if (this.child) return this.snapshot();
    this.state = {
      status: 'starting',
      message: '正在启动登录服务…',
      authenticated: false,
      qrReady: false,
      startedAt: Date.now(),
    };
    const args = [this.config.localCliEntry, 'login', ...(options.forceQr === false ? [] : ['--force-qr'])];
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, args, {
        cwd: REPO_ROOT,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      this.state = { ...this.state, status: 'failed', message: '无法启动扫码登录，请重试', finishedAt: Date.now() };
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to spawn local login helper');
      return this.snapshotOfState();
    }
    this.child = child;
    // CLI 输出可能包含账号标识，只丢弃不写日志/不返回前端
    child.stdout?.resume();
    child.stderr?.resume();
    child.once('error', (error) => {
      if (this.child === child) this.child = null;
      if (this.state.status === 'cancelled' || this.state.status === 'success') return;
      this.state = { ...this.state, status: 'failed', message: '无法启动扫码登录，请重试', qrReady: false, finishedAt: Date.now() };
      this.logger.warn({ err: error.message }, 'local login process error');
    });
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.state.status === 'cancelled' || this.state.status === 'success') return;
      if (code === 0) {
        this.state = {
          ...this.state,
          status: 'success',
          message: '登录成功',
          authenticated: true,
          qrReady: false,
          finishedAt: Date.now(),
        };
      } else {
        this.state = {
          ...this.state,
          status: 'failed',
          message: signal === 'SIGINT' ? '登录已取消' : '登录未完成，请重试',
          authenticated: false,
          qrReady: false,
          finishedAt: Date.now(),
        };
        this.logger.warn({ code, signal }, 'local login helper exited before completing');
      }
    });
    return this.snapshot();
  }

  async snapshot(): Promise<LocalLoginSnapshot> {
    const child = this.child;
    if (!child) return this.snapshotOfState();
    let remote: { authenticated?: boolean; message?: string } | null = null;
    try {
      const response = await fetch(`${this.loginUrl}/state`, { cache: 'no-store', signal: AbortSignal.timeout(1500) });
      if (response.ok) remote = (await response.json()) as { authenticated?: boolean; message?: string };
    } catch {
      // 登录页尚未启动或已关闭
    }
    if (this.child !== child) return this.snapshotOfState();
    if (!remote) {
      this.state = { ...this.state, status: 'starting', message: '正在启动登录服务…', qrReady: false };
      return this.snapshotOfState();
    }
    const authenticated = remote.authenticated === true;
    let qrReady = false;
    if (!authenticated) {
      try {
        const qr = await fetch(`${this.loginUrl}/qr.png`, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(800) });
        qrReady = qr.ok;
      } catch {
        qrReady = false;
      }
    }
    if (this.child !== child) return this.snapshotOfState();
    this.state = {
      ...this.state,
      status: 'waiting',
      authenticated,
      qrReady,
      message: authenticated ? '已扫码，正在完成登录…' : remote.message || '请使用微信扫码登录',
    };
    return this.snapshotOfState();
  }

  async qr(): Promise<{ bytes: Buffer; contentType: string } | null> {
    try {
      const response = await fetch(`${this.loginUrl}/qr.png`, { cache: 'no-store', signal: AbortSignal.timeout(2000) });
      if (!response.ok) return null;
      return {
        bytes: Buffer.from(await response.arrayBuffer()),
        contentType: response.headers.get('content-type') || 'image/png',
      };
    } catch {
      return null;
    }
  }

  async cancel(): Promise<LocalLoginSnapshot> {
    const child = this.child;
    if (child) {
      this.state = { ...this.state, status: 'cancelled', message: '已取消登录', qrReady: false };
      // CLI 的 SIGINT 处理会终止二维码子进程并关闭一次性登录页
      try {
        child.kill('SIGINT');
      } catch {
        // 进程可能已退出
      }
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            child.kill('SIGTERM');
          } catch {
            // 已退出
          }
          finish();
        }, 1800);
        child.once('exit', finish);
        if (child.exitCode !== null) finish();
      });
      if (this.child === child) this.child = null;
    }
    if (this.state.status !== 'idle') {
      this.state = {
        ...this.state,
        status: 'cancelled',
        message: '已取消登录',
        authenticated: false,
        qrReady: false,
        finishedAt: Date.now(),
      };
    }
    return this.snapshotOfState();
  }

  async close(): Promise<void> {
    if (this.child) await this.cancel();
  }
}
