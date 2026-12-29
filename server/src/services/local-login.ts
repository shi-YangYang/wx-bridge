import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { REPO_ROOT, type AppConfig } from '../config.js';
import { notFound, unprocessable } from '../domain/errors.js';
import type { LoggerLike } from '../domain/logger.js';
import type { Account } from '../domain/types.js';
import type { AccountService } from './accounts.js';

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

interface ManagedEntry {
  alias: string;
  port: number;
  keyFile: string;
  cursorFile: string;
  createdAt: number;
  /** 只有完成过一次扫码登录且未登出时才为 true；缺省视为旧版已登录账号，保持自动启动。 */
  autoStart?: boolean;
}

interface LocalLoginHooks {
  reconnectAdapter?: (accountId: string) => void;
  restartAdapter?: (accountId: string) => void;
  stopAdapter?: (accountId: string) => void;
  isAdapterConnected?: (accountId: string) => boolean;
  cancelPendingOutbox?: (accountId: string) => void;
  cancelAgentRuns?: (accountId: string) => void;
}

export interface PreparedLocalAccount {
  alias: string;
  port: number;
  baseUrl: string;
  apiKey: string;
  keyFile: string;
  cursorFile: string;
}

interface LoginJob {
  accountId: string;
  kind: 'primary' | 'managed';
  child: ChildProcess | null;
  state: LoginState;
  cancelled: boolean;
  qrDir?: string;
  nativeApiStarted?: boolean;
  previousAutoStart?: boolean;
}

const idleState = (message = ''): LoginState => ({ status: 'idle', message, authenticated: false, qrReady: false });

function normalizeUrl(value: unknown): string {
  return String(value ?? '').trim().replace(/\/+$/, '');
}

function latestQrFile(dir: string): string | null {
  let files: string[];
  try {
    files = readdirSync(dir).filter((name) => /^qr.*\.png$/i.test(name));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  const sorted = files
    .map((name) => {
      const file = path.join(dir, name);
      try {
        return { file, mtime: statSync(file).mtimeMs };
      } catch {
        return { file, mtime: 0 };
      }
    })
    .sort((a, b) => b.mtime - a.mtime);
  return sorted[0]?.file ?? null;
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * 本机微信账号管理：
 * - 主账号：沿用 CLI 托管的主 Native API 与 `wx-bridge login` 扫码流程。
 * - 新增账号：为每个账号分配独立 wx alias、端口与 Native API，直接编排 `wx auth login` + Native API 子进程；
 *   核心退出时终止自己启动的 Native API，下次启动按本地注册表恢复。
 */
export class LocalLoginService {
  private jobs = new Map<string, LoginJob>();
  private nativeApis = new Map<string, ChildProcess>();
  private registry = new Map<string, ManagedEntry>();
  private readonly registryFile: string;
  private readonly accountsDir: string;
  private readonly loginsDir: string;

  constructor(
    private readonly config: AppConfig,
    private readonly accounts: AccountService,
    private readonly logger: LoggerLike,
    private readonly hooks: LocalLoginHooks = {},
  ) {
    this.registryFile = path.join(config.dataDir, 'local-accounts.json');
    this.accountsDir = path.join(config.dataDir, 'local-accounts');
    this.loginsDir = path.join(config.dataDir, 'local-logins');
    this.loadRegistry();
  }

  private get primaryAvailable(): boolean {
    return Boolean(this.config.localNativeApiUrl && this.config.localNativeApiKey && existsSync(this.config.localCliEntry));
  }

  get managedAvailable(): boolean {
    const { localWxBin, localAgentUrl, localAgentTokenFile, localNativeApiScript, localPython, localNativeApiKey } = this.config;
    return Boolean(
      localWxBin && localAgentUrl && localAgentTokenFile && localNativeApiScript && localPython && localNativeApiKey
      && existsSync(localWxBin) && existsSync(localAgentTokenFile) && existsSync(localNativeApiScript),
    );
  }

  get available(): boolean {
    return this.primaryAvailable || this.managedAvailable;
  }

  private loadRegistry(): void {
    try {
      if (!existsSync(this.registryFile)) return;
      const parsed = JSON.parse(readFileSync(this.registryFile, 'utf8')) as Record<string, ManagedEntry>;
      for (const [accountId, entry] of Object.entries(parsed)) {
        if (entry && typeof entry.alias === 'string' && Number.isInteger(entry.port)) this.registry.set(accountId, entry);
      }
    } catch (error) {
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to load local account registry');
    }
  }

  private saveRegistry(): void {
    try {
      mkdirSync(this.config.dataDir, { recursive: true, mode: 0o700 });
      const payload = Object.fromEntries(this.registry.entries());
      writeFileSync(this.registryFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to save local account registry');
      throw error;
    }
  }

  private localAlias(accountId: string): { alias: string; entry?: ManagedEntry } | null {
    const entry = this.registry.get(accountId);
    if (entry) return { alias: entry.alias, entry };
    const account = this.accounts.find(accountId);
    if (!account) return null;
    if (this.primaryAvailable
      && account.adapter === 'native-api'
      && normalizeUrl(account.adapterConfig.baseUrl) === normalizeUrl(this.config.localNativeApiUrl)) {
      return { alias: '' };
    }
    return null;
  }

  isLocalAccount(accountId: string): boolean {
    return this.localAlias(accountId) !== null;
  }

  /** 停止某个托管 Native API，但保留注册信息与消息游标；重新启用时从原 cursor 继续。 */
  async stopManagedNativeApi(accountId: string): Promise<void> {
    const entry = this.registry.get(accountId);
    if (!entry) return;
    const nativeApi = this.nativeApis.get(entry.alias);
    if (!nativeApi) return;
    if (nativeApi.exitCode === null) {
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
            nativeApi.kill('SIGKILL');
          } catch {
            // 已退出
          }
          finish();
        }, 1500);
        nativeApi.once('exit', finish);
        try {
          nativeApi.kill('SIGTERM');
        } catch {
          finish();
        }
        if (nativeApi.exitCode !== null) finish();
      });
    }
    if (this.nativeApis.get(entry.alias) === nativeApi) this.nativeApis.delete(entry.alias);
  }

  /** 当前本机模式下的账号 ID（CLI 主账号 + Web 新增的本机账号） */
  localAccountIds(): string[] {
    const primaryUrl = normalizeUrl(this.config.localNativeApiUrl);
    const ids: string[] = [];
    for (const account of this.accounts.list()) {
      if (account.adapter !== 'native-api') continue;
      if (this.registry.has(account.id) || (primaryUrl && normalizeUrl(account.adapterConfig.baseUrl) === primaryUrl)) ids.push(account.id);
    }
    return ids;
  }

  async init(): Promise<void> {
    for (const [accountId, entry] of this.registry) {
      this.ensureManagedRunning(accountId);
    }
  }

  /** 账号启用或服务启动时，仅对已登录且未登出的本机账号恢复 Native API。 */
  ensureManagedRunning(accountId: string): void {
    const entry = this.registry.get(accountId);
    if (!entry) return;
    const account = this.accounts.find(accountId);
    if (!account || !account.enabled || entry.autoStart === false) return;
    this.startManagedNativeApi(entry);
  }

  async prepareManagedAccount(): Promise<PreparedLocalAccount> {
    if (!this.managedAvailable) {
      throw unprocessable('local_managed_unavailable', '当前服务未配置本机账号自动接入能力');
    }
    const used = new Set(Array.from(this.registry.values(), (entry) => entry.alias));
    let alias = '';
    do {
      alias = `wxweb${randomBytes(5).toString('hex')}`;
    } while (used.has(alias));
    const port = await findFreePort();
    return {
      alias,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: this.config.localNativeApiKey as string,
      keyFile: path.join(this.accountsDir, `${alias}.key`),
      cursorFile: path.join(this.accountsDir, `${alias}.cursor`),
    };
  }

  registerManagedAccount(accountId: string, prepared: PreparedLocalAccount): void {
    mkdirSync(this.accountsDir, { recursive: true, mode: 0o700 });
    writeFileSync(prepared.keyFile, `${prepared.apiKey}\n`, { mode: 0o600 });
    this.registry.set(accountId, {
      alias: prepared.alias,
      port: prepared.port,
      keyFile: prepared.keyFile,
      cursorFile: prepared.cursorFile,
      createdAt: Date.now(),
      autoStart: false,
    });
    try {
      this.saveRegistry();
    } catch (error) {
      this.registry.delete(accountId);
      try {
        rmSync(prepared.keyFile, { force: true });
      } catch {
        // 保留原始持久化错误
      }
      throw error;
    }
  }

  async removeAccount(accountId: string): Promise<void> {
    const job = this.jobs.get(accountId);
    if (job?.child) {
      try {
        job.child.kill('SIGINT');
      } catch {
        // 已退出
      }
    }
    this.jobs.delete(accountId);
    const entry = this.registry.get(accountId);
    if (!entry) return;
    const nativeApi = this.nativeApis.get(entry.alias);
    if (nativeApi && nativeApi.exitCode === null) {
      try {
        nativeApi.kill('SIGTERM');
      } catch {
        // 已退出
      }
    }
    this.nativeApis.delete(entry.alias);
    this.registry.delete(accountId);
    try {
      this.saveRegistry();
    } catch (error) {
      this.registry.set(accountId, entry);
      throw error;
    }
    for (const file of [entry.keyFile, entry.cursorFile]) {
      try {
        rmSync(file, { force: true });
      } catch {
        // 忽略清理失败
      }
    }
    try {
      rmSync(path.join(this.loginsDir, accountId), { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }

  /**
   * 登出本机账号：通知微信退出并清除本地登录凭据，同时停止该账号由核心托管的 Native API。
   * 账号记录、消息历史与本地注册信息保留，下次可重新扫码登录。
   */
  async logoutAccount(
    accountId: string,
    options: { requireRemoteLogout?: boolean } = {},
  ): Promise<{ remoteOutcome: string | null; loggedOut: boolean }> {
    this.accounts.get(accountId);
    const local = this.localAlias(accountId);
    if (!local) throw unprocessable('local_login_unavailable', '该账号不是本机账号，无法登出');
    const { alias, entry } = local;
    const accountArgs = alias ? ['--account', alias] : [];

    const logout = await this.runWx(['auth', 'logout', '--wait', '8', ...accountArgs], 15_000);
    let remoteOutcome: string | null = null;
    let logoutState: string | null = null;
    let waitExpired = false;
    try {
      const parsed = JSON.parse(logout.stdout.trim()) as {
        state?: string;
        clientWaitExpired?: boolean;
        result?: { remoteOutcome?: string };
      };
      logoutState = typeof parsed.state === 'string' ? parsed.state : null;
      waitExpired = parsed.clientWaitExpired === true;
      remoteOutcome = typeof parsed?.result?.remoteOutcome === 'string' ? parsed.result.remoteOutcome : null;
    } catch {
      // 极旧版本或异常输出可能没有 JSON；本地登出围栏仍以下方结果为准
    }
    const logoutFailure = logout.code !== 0
      || waitExpired
      || logoutState === 'failed' || logoutState === 'needs_review'
      || logoutState === 'running' || logoutState === 'submitting'
      || remoteOutcome === 'failed' || remoteOutcome === 'unknown';
    if (options.requireRemoteLogout && logoutFailure) {
      const detail = `${logout.stderr || logout.stdout || ''}`.trim().slice(-200);
      throw unprocessable(
        'remote_logout_not_confirmed',
        `微信登录尚未确认退出，账号未删除${detail ? `：${detail}` : ''}`,
      );
    }
    const forget = await this.runWx(['auth', 'forget', '--yes', ...accountArgs, '--wait', '8'], 15_000);
    let forgetState: string | null = null;
    try {
      const parsed = JSON.parse(forget.stdout.trim()) as { state?: string };
      forgetState = typeof parsed.state === 'string' ? parsed.state : null;
    } catch {
      // 兼容没有 JSON 输出的旧版本
    }
    const forgetAccepted = forget.code === 0 && (!forgetState || forgetState === 'succeeded');
    if (options.requireRemoteLogout && !forgetAccepted) {
      throw unprocessable('local_logout_failed', '清除本地登录凭据失败，账号未删除，请稍后重试');
    }
    if (logout.code !== 0 && forget.code !== 0) {
      const detail = `${logout.stderr || forget.stderr || logout.stdout || forget.stdout || ''}`.trim().slice(-200);
      throw unprocessable('local_logout_failed', `登出失败${detail ? `：${detail}` : ''}`);
    }

    if (entry) {
      entry.autoStart = false;
      this.saveRegistry();
      const nativeApi = this.nativeApis.get(entry.alias);
      if (nativeApi && nativeApi.exitCode === null) {
        try {
          nativeApi.kill('SIGTERM');
        } catch {
          // Native API 可能已退出
        }
      }
      this.nativeApis.delete(entry.alias);
    }
    // 远端登出/清除凭据已确认后立即冻结队列与 Agent，避免等待适配器断线的窗口里继续外发。
    this.hooks.cancelPendingOutbox?.(accountId);
    this.hooks.cancelAgentRuns?.(accountId);
    this.hooks.stopAdapter?.(accountId);
    if (!this.hooks.stopAdapter) {
      const deadline = Date.now() + 3000;
      while (this.hooks.isAdapterConnected?.(accountId) === true && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    this.accounts.markLoggedOut(accountId);
    return { remoteOutcome, loggedOut: true };
  }

  private resolveJob(accountId?: string): { account: Account; job: LoginJob | undefined } {
    let account: Account | undefined;
    if (accountId) {
      account = this.accounts.list().find((item) => item.id === accountId);
      if (!account) throw notFound('account_not_found', '账号不存在');
    } else {
      const primaryUrl = normalizeUrl(this.config.localNativeApiUrl);
      account = this.accounts.list().find((item) => this.registry.has(item.id) || (primaryUrl && item.adapter === 'native-api' && normalizeUrl(item.adapterConfig.baseUrl) === primaryUrl));
      if (!account) throw unprocessable('local_account_required', '请指定要登录的本机账号');
    }
    return { account, job: this.jobs.get(account.id) };
  }

  private snapshotOf(job: LoginJob | undefined): LocalLoginSnapshot {
    return {
      available: this.available,
      ...(job ? job.state : idleState()),
      updatedAt: Date.now(),
    };
  }

  async start(accountId: string | undefined, options: { forceQr?: boolean } = {}): Promise<LocalLoginSnapshot> {
    const { account, job } = this.resolveJob(accountId);
    if (!account.enabled) throw unprocessable('account_disabled', '账号已停用，请先启用后再扫码登录');
    if (job && (job.child || job.state.status === 'starting' || job.state.status === 'waiting')) {
      return this.snapshot(account.id);
    }
    if (this.registry.has(account.id)) return this.startManaged(account.id, options);
    if (this.primaryAvailable && normalizeUrl(account.adapterConfig.baseUrl) === normalizeUrl(this.config.localNativeApiUrl)) {
      return this.startPrimary(account.id, options);
    }
    throw unprocessable('local_login_unavailable', '该账号不是本机账号，无法使用本机扫码登录');
  }

  private startPrimary(accountId: string, options: { forceQr?: boolean }): LocalLoginSnapshot {
    const job: LoginJob = {
      accountId,
      kind: 'primary',
      child: null,
      cancelled: false,
      state: { status: 'starting', message: '正在启动登录服务…', authenticated: false, qrReady: false, startedAt: Date.now() },
    };
    this.jobs.set(accountId, job);
    const args = [this.config.localCliEntry, 'login', ...(options.forceQr === false ? [] : ['--force-qr'])];
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, args, { cwd: REPO_ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      job.state = { ...job.state, status: 'failed', message: '无法启动扫码登录，请重试', finishedAt: Date.now() };
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to spawn primary login helper');
      return this.snapshotOf(job);
    }
    job.child = child;
    // CLI 输出可能包含账号标识，丢弃不写日志/不返回前端
    child.stdout?.resume();
    child.stderr?.resume();
    child.once('error', (error) => {
      if (job.child === child) job.child = null;
      if (job.cancelled || job.state.status === 'cancelled' || job.state.status === 'success') return;
      job.state = { ...job.state, status: 'failed', message: '无法启动扫码登录，请重试', qrReady: false, finishedAt: Date.now() };
      this.logger.warn({ err: error.message }, 'primary login process error');
    });
    child.once('exit', (code, signal) => {
      if (job.child !== child) return;
      job.child = null;
      if (job.cancelled || job.state.status === 'cancelled' || job.state.status === 'success') return;
      if (code === 0) {
        job.state = { ...job.state, status: 'success', message: '登录成功', authenticated: true, qrReady: false, finishedAt: Date.now() };
        if (this.hooks.restartAdapter) this.hooks.restartAdapter(accountId);
        else this.hooks.reconnectAdapter?.(accountId);
      } else {
        job.state = { ...job.state, status: 'failed', message: signal === 'SIGINT' ? '登录已取消' : '登录未完成，请重试', authenticated: false, qrReady: false, finishedAt: Date.now() };
        this.logger.warn({ code, signal }, 'primary login helper exited before completing');
      }
    });
    return this.snapshotOf(job);
  }

  private async startManaged(accountId: string, options: { forceQr?: boolean }): Promise<LocalLoginSnapshot> {
    if (!this.managedAvailable) throw unprocessable('local_managed_unavailable', '当前服务未配置本机账号自动接入能力');
    const entry = this.registry.get(accountId);
    if (!entry) throw unprocessable('local_login_unavailable', '本机账号配置缺失，请重新添加账号');
    const qrDir = path.join(this.loginsDir, accountId);
    try {
      rmSync(qrDir, { recursive: true, force: true });
      mkdirSync(qrDir, { recursive: true, mode: 0o700 });
    } catch {
      // 目录清理失败时后续步骤会给出错误状态
    }
    const job: LoginJob = {
      accountId,
      kind: 'managed',
      child: null,
      cancelled: false,
      qrDir,
      state: { status: 'starting', message: '正在准备微信登录…', authenticated: false, qrReady: false, startedAt: Date.now() },
    };
    this.jobs.set(accountId, job);
    try {
      await this.ensureWxSlot(entry.alias);
    } catch (error) {
      job.state = { ...job.state, status: 'failed', message: '无法准备微信登录，请稍后重试', finishedAt: Date.now() };
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to prepare wx account slot');
      return this.snapshotOf(job);
    }
    if (job.cancelled || this.jobs.get(accountId) !== job) return this.snapshot(accountId);
    const args = [
      '--json', 'auth', 'login', '--strategy', 'qr',
      ...(options.forceQr === false ? [] : ['--force-qr']),
      '--qr-refresh', 'auto', '--max-refreshes', '3', '--timeout', '300',
      '--qr-output', path.join(qrDir, 'qr.png'),
      '--account', entry.alias,
      '--server', this.config.localAgentUrl as string,
      '--token-file', this.config.localAgentTokenFile as string,
    ];
    let child: ChildProcess;
    try {
      child = spawn(this.config.localWxBin as string, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      job.state = { ...job.state, status: 'failed', message: '无法启动微信登录，请重试', finishedAt: Date.now() };
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to spawn wx auth login');
      return this.snapshotOf(job);
    }
    job.child = child;
    // wx 输出可能包含账号标识，只丢弃
    child.stdout?.resume();
    child.stderr?.resume();
    child.once('error', (error) => {
      if (job.child === child) job.child = null;
      if (job.cancelled || job.state.status === 'cancelled' || job.state.status === 'success') return;
      job.state = { ...job.state, status: 'failed', message: '无法启动微信登录，请重试', qrReady: false, finishedAt: Date.now() };
      this.logger.warn({ err: error.message }, 'wx auth login process error');
    });
    child.once('exit', (code, signal) => {
      if (job.child !== child) return;
      job.child = null;
      if (job.cancelled || job.state.status === 'cancelled') return;
      if (code === 0) {
        job.state = { ...job.state, status: 'waiting', authenticated: true, qrReady: false, message: '已扫码，正在连接微信…' };
        void this.activateManaged(job, entry);
      } else {
        job.state = { ...job.state, status: 'failed', message: signal === 'SIGINT' ? '登录已取消' : '登录未完成，请重试', authenticated: false, qrReady: false, finishedAt: Date.now() };
        this.logger.warn({ code, signal }, 'wx auth login exited before completing');
      }
    });
    return this.snapshot(accountId);
  }

  private runWx(args: string[], timeoutMs = 12_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      const finish = (result: { code: number | null; stdout: string; stderr: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      let child: ChildProcess;
      try {
        child = spawn(this.config.localWxBin as string, ['--json', ...args, '--server', this.config.localAgentUrl as string, '--token-file', this.config.localAgentTokenFile as string], {
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch {
        resolve({ code: null, stdout: '', stderr: '' });
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // 已退出
        }
        finish({ code: null, stdout: '', stderr: '' });
      }, timeoutMs);
      child.stdout?.on('data', (chunk) => {
        stdout = (stdout + chunk.toString()).slice(-32_000);
      });
      child.stderr?.on('data', (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-8_000);
      });
      child.once('error', () => finish({ code: null, stdout: '', stderr: '' }));
      child.once('exit', (code) => finish({ code, stdout, stderr }));
    });
  }

  private async ensureWxSlot(alias: string): Promise<void> {
    const listed = await this.runWx(['accounts', 'list']);
    if (listed.code !== 0) throw new Error('accounts list failed');
    let items: Array<{ alias?: string; id?: string }> = [];
    try {
      const parsed = JSON.parse(listed.stdout.trim()) as { items?: Array<{ alias?: string; id?: string }> };
      items = Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      items = [];
    }
    if (items.some((item) => item.alias === alias || item.id === alias)) return;
    const created = await this.runWx(['accounts', 'create', '--alias', alias]);
    if (created.code !== 0) {
      const detail = `${created.stdout} ${created.stderr}`;
      if (/already exists|duplicate|已存在/i.test(detail)) return;
      throw new Error('accounts create failed');
    }
  }

  private startManagedNativeApi(entry: ManagedEntry): ChildProcess | null {
    const existing = this.nativeApis.get(entry.alias);
    if (existing && existing.exitCode === null) return existing;
    if (!this.managedAvailable) return null;
    let child: ChildProcess;
    try {
      child = spawn(this.config.localPython, [
        this.config.localNativeApiScript as string,
        '--wx-bin', this.config.localWxBin as string,
        '--server-url', this.config.localAgentUrl as string,
        '--token-file', this.config.localAgentTokenFile as string,
        '--account', entry.alias,
        '--cursor-file', entry.cursorFile,
        '--host', '127.0.0.1',
        '--port', String(entry.port),
        '--api-key-file', entry.keyFile,
      ], {
        cwd: REPO_ROOT,
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to spawn managed Native API');
      return null;
    }
    this.nativeApis.set(entry.alias, child);
    // 子进程日志可能包含账号标识，丢弃
    child.stdout?.resume();
    child.stderr?.resume();
    child.once('error', (error) => {
      this.logger.warn({ err: error.message }, 'managed Native API process error');
    });
    child.once('exit', () => {
      if (this.nativeApis.get(entry.alias) === child) this.nativeApis.delete(entry.alias);
    });
    return child;
  }

  private async waitNativeApiHealthy(job: LoginJob, entry: ManagedEntry, timeoutMs = 25_000): Promise<boolean> {
    let apiKey = '';
    try {
      apiKey = readFileSync(entry.keyFile, 'utf8').trim();
    } catch {
      apiKey = this.config.localNativeApiKey ?? '';
    }
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (job.cancelled || job.state.status === 'cancelled') return false;
      try {
        const response = await fetch(`http://127.0.0.1:${entry.port}/health`, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
          signal: AbortSignal.timeout(1500),
        });
        if (response.ok) return true;
      } catch {
        // Native API 尚未启动
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    return false;
  }

  private async activateManaged(job: LoginJob, entry: ManagedEntry): Promise<void> {
    if (job.cancelled || job.state.status === 'cancelled') return;
    const account = this.accounts.find(job.accountId);
    if (!account?.enabled) {
      job.state = { ...job.state, status: 'failed', message: '账号已停用，登录后未启动本地服务，请先启用账号', authenticated: false, qrReady: false, finishedAt: Date.now() };
      return;
    }
    const existingNativeApi = this.nativeApis.get(entry.alias);
    const hadNativeApi = Boolean(existingNativeApi && existingNativeApi.exitCode === null);
    job.previousAutoStart = entry.autoStart;
    const child = this.startManagedNativeApi(entry);
    job.nativeApiStarted = !hadNativeApi && Boolean(child);
    if (!child) {
      job.state = { ...job.state, status: 'failed', message: '微信登录成功，但本地服务启动失败，请重试', authenticated: false, qrReady: false, finishedAt: Date.now() };
      return;
    }
    const healthy = await this.waitNativeApiHealthy(job, entry);
    if (job.cancelled) return;
    if (healthy) {
      const previousAutoStart = entry.autoStart;
      try {
        entry.autoStart = true;
        this.saveRegistry();
      } catch (error) {
        entry.autoStart = previousAutoStart;
        job.state = { ...job.state, status: 'failed', message: '微信已登录，但保存本机账号配置失败，请重试', authenticated: false, qrReady: false, finishedAt: Date.now() };
        this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to persist managed account activation');
        await this.stopManagedNativeApi(job.accountId);
        return;
      }
      // 登出或禁用后适配器可能已被移除；Native API 就绪后重建连接，避免出现“登录成功但账号仍离线”。
      if (this.hooks.restartAdapter) this.hooks.restartAdapter(job.accountId);
      else this.hooks.reconnectAdapter?.(job.accountId);
      const online = await this.waitManagedAccountOnline(job);
      if (job.cancelled) return;
      job.state = online
        ? { ...job.state, status: 'success', message: '登录成功', authenticated: true, qrReady: false, finishedAt: Date.now() }
        : { ...job.state, status: 'failed', message: '微信已登录，但本地服务连接超时，请重试', authenticated: false, qrReady: false, finishedAt: Date.now() };
      if (!online) this.logger.warn({ accountId: job.accountId, port: entry.port }, 'managed account adapter did not become online after login');
    } else {
      job.state = { ...job.state, status: 'failed', message: '微信登录成功，但本地服务启动失败，请重试', authenticated: false, qrReady: false, finishedAt: Date.now() };
      this.logger.warn({ port: entry.port }, 'managed Native API did not become healthy after login');
    }
  }

  private async waitManagedAccountOnline(job: LoginJob, timeoutMs = 10_000): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (job.cancelled || job.state.status === 'cancelled') return false;
      const accountId = job.accountId;
      const connected = this.hooks.isAdapterConnected ? this.hooks.isAdapterConnected(accountId) : true;
      const status = this.accounts.find(accountId)?.status;
      // 暂停/风控暂停的账号重新登录后仍保持暂停状态，但登录流程本身已经完成。
      if (connected && (status === 'online' || status === 'paused' || status === 'risk_paused')) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  async snapshot(accountId?: string): Promise<LocalLoginSnapshot> {
    let job: LoginJob | undefined;
    try {
      job = this.resolveJob(accountId).job;
    } catch {
      return this.snapshotOf(undefined);
    }
    if (!job) return this.snapshotOf(undefined);
    if (job.kind === 'primary' && job.child) {
      let remote: { authenticated?: boolean; message?: string } | null = null;
      try {
        const response = await fetch(`${normalizeUrl(this.config.localLoginUrl)}/state`, { cache: 'no-store', signal: AbortSignal.timeout(1500) });
        if (response.ok) remote = (await response.json()) as { authenticated?: boolean; message?: string };
      } catch {
        // 登录页尚未启动
      }
      if (job.child && remote) {
        const authenticated = remote.authenticated === true;
        let qrReady = false;
        if (!authenticated) {
          try {
            const qr = await fetch(`${normalizeUrl(this.config.localLoginUrl)}/qr.png`, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(800) });
            qrReady = qr.ok;
          } catch {
            qrReady = false;
          }
        }
        job.state = {
          ...job.state,
          status: 'waiting',
          authenticated,
          qrReady,
          message: authenticated ? '已扫码，正在完成登录…' : remote.message || '请使用微信扫码登录',
        };
      } else if (job.child && job.state.status === 'starting') {
        job.state = { ...job.state, qrReady: false };
      }
    } else if (job.kind === 'managed' && job.child && job.qrDir) {
      const qrReady = Boolean(latestQrFile(job.qrDir));
      if (job.state.status === 'starting') {
        job.state = { ...job.state, status: 'waiting', qrReady, message: qrReady ? '请使用手机微信扫码登录' : '正在生成二维码…' };
      } else if (job.state.status === 'waiting') {
        job.state = { ...job.state, qrReady };
      }
    }
    return this.snapshotOf(job);
  }

  async qr(accountId?: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    let job: LoginJob | undefined;
    try {
      job = this.resolveJob(accountId).job;
    } catch {
      return null;
    }
    if (!job) return null;
    if (job.kind === 'primary') {
      try {
        const response = await fetch(`${normalizeUrl(this.config.localLoginUrl)}/qr.png`, { cache: 'no-store', signal: AbortSignal.timeout(2000) });
        if (!response.ok) return null;
        return { bytes: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') || 'image/png' };
      } catch {
        return null;
      }
    }
    if (!job.qrDir) return null;
    const file = latestQrFile(job.qrDir);
    if (!file) return null;
    try {
      return { bytes: readFileSync(file), contentType: 'image/png' };
    } catch {
      return null;
    }
  }

  async cancel(accountId?: string): Promise<LocalLoginSnapshot> {
    let job: LoginJob | undefined;
    try {
      job = this.resolveJob(accountId).job;
    } catch {
      return this.snapshotOf(undefined);
    }
    if (!job) return this.snapshotOf(undefined);
    if (job.state.status === 'success' || job.state.status === 'failed' || job.state.status === 'cancelled') {
      return this.snapshotOf(job);
    }
    job.cancelled = true;
    const child = job.child;
    job.state = { ...job.state, status: 'cancelled', message: '已取消登录', authenticated: false, qrReady: false, finishedAt: Date.now() };
    if (child) {
      try {
        child.kill('SIGINT');
      } catch {
        // 已退出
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
      if (job.child === child) job.child = null;
    }
    if (job.nativeApiStarted) {
      await this.stopManagedNativeApi(accountId ?? job.accountId);
      const entry = this.registry.get(job.accountId);
      if (entry && job.previousAutoStart !== undefined && entry.autoStart !== job.previousAutoStart) {
        entry.autoStart = job.previousAutoStart;
        try {
          this.saveRegistry();
        } catch {
          // 取消登录时尽量回滚持久状态，保留取消结果
        }
      }
      job.nativeApiStarted = false;
    }
    return this.snapshotOf(job);
  }

  async close(): Promise<void> {
    for (const job of this.jobs.values()) {
      if (!job.child) continue;
      job.cancelled = true;
      try {
        job.child.kill('SIGINT');
      } catch {
        // 已退出
      }
    }
    for (const child of this.nativeApis.values()) {
      if (child.exitCode !== null) continue;
      try {
        child.kill('SIGTERM');
      } catch {
        // 已退出
      }
    }
    this.nativeApis.clear();
  }
}
