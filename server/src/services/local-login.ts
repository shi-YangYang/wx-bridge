import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, type AppConfig } from '../config.js';
import { notFound, unprocessable } from '../domain/errors.js';
import type { LoggerLike } from '../domain/logger.js';
import type { Account, NativeApiConfig } from '../domain/types.js';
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
  cursorFile: string;
  createdAt: number;
  /** 只有完成过一次扫码登录且未登出时才为 true；缺省视为旧版已登录账号，保持自动启动。 */
  autoStart?: boolean;
}

interface LocalLoginHooks {
  reconnectAdapter?: (accountId: string) => void;
  restartAdapter?: (accountId: string) => void;
  stopAdapter?: (accountId: string) => void | Promise<void>;
  isAdapterConnected?: (accountId: string) => boolean;
  cancelPendingOutbox?: (accountId: string) => void;
  cancelAgentRuns?: (accountId: string) => void;
}

export interface PreparedLocalAccount {
  alias: string;
  cursorFile: string;
}

interface LoginJob {
  accountId: string;
  kind: 'primary' | 'managed';
  child: ChildProcess | null;
  state: LoginState;
  cancelled: boolean;
  qrDir?: string;
  workerStarted?: boolean;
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

interface ManagedLoginOperation {
  state?: string;
  result?: Record<string, unknown>;
  clientWaitExpired?: boolean;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function describeManagedLoginFailure(
  operation: ManagedLoginOperation | null,
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  if (signal === 'SIGINT' || signal === 'SIGTERM') return '登录已取消';
  const state = typeof operation?.state === 'string' ? operation.state : '';
  const detail = operation?.result && typeof operation.result === 'object' ? operation.result : {};
  const errorCode = typeof detail.code === 'string' ? detail.code : '';
  const reason = typeof detail.reason === 'string' ? detail.reason : '';
  const database = typeof detail.database === 'string' ? detail.database : '';
  if (errorCode === 'account_database_password_mismatch') {
    return `微信端登录已确认，但本地微信数据库密钥不匹配${database ? `（${database}）` : ''}，请先重置该账号本地配置后重新扫码`;
  }
  if (operation?.clientWaitExpired === true || state === 'expired' || reason === 'attempt_deadline') {
    return '登录二维码已过期，请重新获取二维码';
  }
  if (reason === 'no_usable_saved_trust') return '保存的登录信任不可用，请重新扫码登录';
  if (errorCode === 'account_identity_mismatch') return '微信账号身份与本地账号不一致，请确认扫描的是该账号对应的微信';
  if (errorCode === 'account_device_mismatch') return '本机设备信息与微信登录设备不一致，请重新扫码登录';
  if (state === 'cancelled') return '登录已取消';
  const detailCode = errorCode || reason;
  return `登录未完成${detailCode ? `（${detailCode}）` : ''}，请重试`;
}

/**
 * 本机微信账号管理：
 * - 主账号：沿用 `wx-bridge login` 扫码流程；Worker 由 NativeApiAdapter 按配置的主账号 alias/cursor 启动。
 * - 新增账号：为每个账号分配独立 wx alias 与 cursor 文件，直接编排 `wx auth login`；
 *   扫码成功并标记 autoStart 后，由 NativeApiAdapter 负责启动/停止对应 Native Worker（不再需要端口与密钥）。
 * - 核心退出时 Worker 随适配器停止；下次启动按本地注册表与账号启用状态恢复。
 */
export class LocalLoginService {
  private jobs = new Map<string, LoginJob>();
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

  /** Worker 配置是否完整（用于判定本机账号归属；wx/token 暂不可用也允许 Worker 起来后自行上报离线）。 */
  private get workerConfigured(): boolean {
    const { localWxBin, localAgentUrl, localAgentTokenFile, localNativeWorkerScript, localPython } = this.config;
    return Boolean(
      localWxBin && localAgentUrl && localAgentTokenFile && localNativeWorkerScript && localPython
      && existsSync(localNativeWorkerScript),
    );
  }

  /** 本机扫码接入能力完整（需要 wx 二进制与 daemon token 文件真实存在）。 */
  private get localWorkerAvailable(): boolean {
    const { localWxBin, localAgentUrl, localAgentTokenFile, localNativeWorkerScript, localPython } = this.config;
    return Boolean(
      localWxBin && localAgentUrl && localAgentTokenFile && localNativeWorkerScript && localPython
      && existsSync(localWxBin) && existsSync(localAgentTokenFile) && existsSync(localNativeWorkerScript),
    );
  }

  private get primaryAvailable(): boolean {
    // 旧 CLI 模式仍可能注入 localNativeApiUrl/Key；新 Worker 模式只需要本地登录入口与 Worker 配置。
    return existsSync(this.config.localCliEntry)
      && (this.workerConfigured || Boolean(this.config.localNativeApiUrl && this.config.localNativeApiKey));
  }

  get managedAvailable(): boolean {
    return this.workerConfigured;
  }

  get available(): boolean {
    return this.primaryAvailable || this.managedAvailable;
  }

  private loadRegistry(): void {
    try {
      if (!existsSync(this.registryFile)) return;
      const parsed = JSON.parse(readFileSync(this.registryFile, 'utf8')) as Record<string, Partial<ManagedEntry>>;
      for (const [accountId, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry.alias !== 'string' || !entry.alias.trim()) continue;
        const alias = entry.alias.trim();
        // 兼容旧注册表（只有 alias + port/keyFile）：游标路径回退到 accountsDir/<alias>.cursor，旧 port/key 忽略。
        const cursorFile = typeof entry.cursorFile === 'string' && entry.cursorFile.trim()
          ? entry.cursorFile
          : path.join(this.accountsDir, `${alias}.cursor`);
        this.registry.set(accountId, {
          alias,
          cursorFile,
          createdAt: typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now(),
          ...(typeof entry.autoStart === 'boolean' ? { autoStart: entry.autoStart } : {}),
        });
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

  private isPrimaryAccount(account: Account): boolean {
    if (account.adapter !== 'native-api' || this.registry.has(account.id)) return false;
    const cfg = account.adapterConfig as Partial<NativeApiConfig>;
    if (cfg.baseUrl) {
      return Boolean(this.config.localNativeApiUrl && normalizeUrl(cfg.baseUrl) === normalizeUrl(this.config.localNativeApiUrl));
    }
    return this.localWorkerAvailable;
  }

  private localAlias(accountId: string): { alias: string; entry?: ManagedEntry } | null {
    const entry = this.registry.get(accountId);
    if (entry) return { alias: entry.alias, entry };
    const account = this.accounts.find(accountId);
    if (!account || !this.isPrimaryAccount(account)) return null;
    const cfg = account.adapterConfig as Partial<NativeApiConfig>;
    // 旧 CLI 主账号沿用不带 --account 的 wx 调用，保持原有登出/登录行为。
    if (cfg.baseUrl) return { alias: '' };
    return {
      alias: typeof cfg.alias === 'string' && cfg.alias.trim() ? cfg.alias.trim() : this.config.localNativeAccount,
    };
  }

  /** Native Worker 门控：仅完成扫码登录（autoStart !== false）的账号才启动 Worker。 */
  canStartWorker(account: Account): boolean {
    const entry = this.registry.get(account.id);
    if (entry) return entry.autoStart !== false;
    const cfg = account.adapterConfig as Partial<NativeApiConfig>;
    return cfg.autoStart !== false;
  }

  /** 是否为注册表托管的本地新增账号（旧 HTTP 主账号不应被强行切换为 Worker）。 */
  hasManagedRegistryEntry(accountId: string): boolean {
    return this.registry.has(accountId);
  }

  /** 解析账号对应的 Worker alias 与 cursor 文件（注册表优先，其次是账号配置 / 主账号默认值）。 */
  resolveWorkerBinding(account: Account): { alias: string; cursorFile: string } | null {
    const entry = this.registry.get(account.id);
    if (entry) return { alias: entry.alias, cursorFile: entry.cursorFile };
    if (!this.isPrimaryAccount(account)) return null;
    const cfg = account.adapterConfig as Partial<NativeApiConfig>;
    return {
      alias: typeof cfg.alias === 'string' && cfg.alias.trim() ? cfg.alias.trim() : this.config.localNativeAccount,
      cursorFile: typeof cfg.cursorFile === 'string' && cfg.cursorFile.trim() ? cfg.cursorFile.trim() : this.config.localNativeCursorFile,
    };
  }

  isLocalAccount(accountId: string): boolean {
    return this.localAlias(accountId) !== null;
  }

  /** 停止该账号的 Native Worker，但保留注册信息与消息游标；重新启用时从原 cursor 继续。 */
  async stopManagedNativeApi(accountId: string): Promise<void> {
    await this.hooks.stopAdapter?.(accountId);
  }

  /** 当前本机模式下的账号 ID（CLI 主账号 + Web 新增的本机账号） */
  localAccountIds(): string[] {
    const ids: string[] = [];
    for (const account of this.accounts.list()) {
      if (account.adapter !== 'native-api') continue;
      if (this.registry.has(account.id) || this.isPrimaryAccount(account)) ids.push(account.id);
    }
    return ids;
  }

  async init(): Promise<void> {
    // Worker 生命周期由 NativeApiAdapter 按账号启用状态与 registry.autoStart 统一管理；
    // 这里保留钩子供组合根按相同顺序调用，不再启动独立 Native API 进程/端口。
  }

  /** 兼容既有调用：账号启用时 runtime.setEnabled(true) 已启动适配器并由其拉起 Worker。 */
  ensureManagedRunning(_accountId: string): void {
    // no-op：Worker 与账号适配器同生命周期，避免出现第二个 Worker 进程。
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
    return {
      alias,
      cursorFile: path.join(this.accountsDir, `${alias}.cursor`),
    };
  }

  registerManagedAccount(accountId: string, prepared: PreparedLocalAccount): void {
    mkdirSync(this.accountsDir, { recursive: true, mode: 0o700 });
    mkdirSync(path.dirname(prepared.cursorFile), { recursive: true, mode: 0o700 });
    this.registry.set(accountId, {
      alias: prepared.alias,
      cursorFile: prepared.cursorFile,
      createdAt: Date.now(),
      autoStart: false,
    });
    try {
      this.saveRegistry();
    } catch (error) {
      this.registry.delete(accountId);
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
    try {
      await this.hooks.stopAdapter?.(accountId);
    } catch (error) {
      this.logger.warn({ err: error instanceof Error ? error.message : String(error), accountId }, 'failed to stop adapter for removed account');
    }
    const entry = this.registry.get(accountId);
    if (!entry) return;
    this.registry.delete(accountId);
    try {
      this.saveRegistry();
    } catch (error) {
      this.registry.set(accountId, entry);
      throw error;
    }
    // 清理游标与旧版本遗留的 Native API key 文件（新 Worker 模式不写 key）。
    for (const file of [entry.cursorFile, path.join(this.accountsDir, `${entry.alias}.key`)]) {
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
   * 登出本机账号：通知微信退出并清除本地登录凭据，同时停止该账号由核心托管的 Native Worker。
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
    }
    // 远端登出/清除凭据已确认后立即冻结队列与 Agent，避免等待适配器断线的窗口里继续外发。
    this.hooks.cancelPendingOutbox?.(accountId);
    this.hooks.cancelAgentRuns?.(accountId);
    await this.hooks.stopAdapter?.(accountId);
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
      account = this.accounts.list().find((item) => this.registry.has(item.id) || this.isPrimaryAccount(item));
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
    if (this.primaryAvailable && this.isPrimaryAccount(account)) {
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
    // 只保留受限长度的输出用于解析最终结果和进度事件，绝不写入日志/响应中的原始内容。
    let stdout = '';
    let stderr = '';
    let stderrPartial = '';
    const appendBounded = (current: string, chunk: string) => `${current}${chunk}`.slice(-65_536);
    const handleProgressLine = (line: string) => {
      if (!line.trim().startsWith('{')) return;
      const event = parseJsonObject(line);
      if (!event || event.event !== 'login.progress' || job.child !== child || job.cancelled) return;
      if (event.state === 'awaiting_approval') {
        job.state = {
          ...job.state,
          status: 'waiting',
          authenticated: true,
          qrReady: false,
          message: '已扫码，请在手机上确认登录',
        };
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout = appendBounded(stdout, chunk); });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendBounded(stderr, chunk);
      stderrPartial += chunk;
      const lines = stderrPartial.split(/\r?\n/);
      stderrPartial = lines.pop() ?? '';
      for (const line of lines) handleProgressLine(line);
    });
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
      if (stderrPartial) handleProgressLine(stderrPartial);
      const stdoutOperation = parseJsonObject(stdout);
      const stderrOperation = parseJsonObject(stderr);
      // stderr 还可能包含 login.progress 事件；只有最终操作 JSON 才能决定退出结果。
      const operation = (
        stdoutOperation && !('event' in stdoutOperation)
          ? stdoutOperation
          : (stderrOperation && !('event' in stderrOperation) ? stderrOperation : null)
      ) as ManagedLoginOperation | null;
      const succeeded = code === 0 && (!operation || operation.state === undefined || operation.state === 'succeeded');
      if (succeeded) {
        job.state = { ...job.state, status: 'waiting', authenticated: true, qrReady: false, message: '已扫码，正在连接微信…' };
        void this.activateManaged(job, entry);
      } else {
        const message = describeManagedLoginFailure(operation, code, signal);
        const detail = operation?.result && typeof operation.result === 'object' ? operation.result : {};
        const errorCode = typeof detail.code === 'string' ? detail.code : (typeof detail.reason === 'string' ? detail.reason : null);
        job.state = { ...job.state, status: 'failed', message, authenticated: false, qrReady: false, finishedAt: Date.now() };
        this.logger.warn(
          { code, signal, state: operation?.state ?? null, errorCode, database: typeof detail.database === 'string' ? detail.database : null },
          'wx auth login exited before completing',
        );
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

  private async activateManaged(job: LoginJob, entry: ManagedEntry): Promise<void> {
    if (job.cancelled || job.state.status === 'cancelled') return;
    const account = this.accounts.find(job.accountId);
    if (!account?.enabled) {
      job.state = { ...job.state, status: 'failed', message: '账号已停用，登录后未启动本地服务，请先启用账号', authenticated: false, qrReady: false, finishedAt: Date.now() };
      return;
    }
    const previousAutoStart = entry.autoStart;
    job.previousAutoStart = previousAutoStart;
    job.workerStarted = previousAutoStart === false;
    try {
      entry.autoStart = true;
      this.saveRegistry();
    } catch (error) {
      entry.autoStart = previousAutoStart;
      job.workerStarted = false;
      job.state = { ...job.state, status: 'failed', message: '微信已登录，但保存本机账号配置失败，请重试', authenticated: false, qrReady: false, finishedAt: Date.now() };
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to persist managed account activation');
      return;
    }
    // 登录成功：适配器按 registry.autoStart=true 为该账号启动 Worker（从原 cursor 续读）。
    // 若之前未启动过 Worker，记录以便取消激活时回滚并停止它。
    if (this.hooks.restartAdapter) this.hooks.restartAdapter(job.accountId);
    else this.hooks.reconnectAdapter?.(job.accountId);
    const online = await this.waitManagedAccountOnline(job);
    if (job.cancelled) return;
    job.state = online
      ? { ...job.state, status: 'success', message: '登录成功', authenticated: true, qrReady: false, finishedAt: Date.now() }
      : { ...job.state, status: 'failed', message: '微信已登录，但本地服务连接超时，请重试', authenticated: false, qrReady: false, finishedAt: Date.now() };
    if (!online) this.logger.warn({ accountId: job.accountId }, 'managed account adapter did not become online after login');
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
    if (job.workerStarted) {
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
      job.workerStarted = false;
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
  }
}
