import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// server/src/config.ts 与 server/dist/config.js 到仓库根目录都是两级
export const REPO_ROOT = path.resolve(here, '../..');

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  adminToken?: string;
  /** Web 控制台登录密码；默认 1234，可用 WX_BRIDGE_ADMIN_PASSWORD 覆盖。 */
  adminPassword: string;
  timezone: string;
  enableMock: boolean;
  enableDevRoutes: boolean;
  logLevel: string;
  webhookTimeoutMs: number;
  /** Webhook 失败后的重试延迟序列；长度即最大重试次数（另有首次尝试）。 */
  webhookRetryDelaysMs: number[];
  tickMs: number;
  webDist: string;
  isProduction: boolean;
  onebotEnabled: boolean;
  onebotToken?: string;
  onebotAccountId?: string;
  onebotReverseWsUrls: string[];
  onebotHeartbeatMs: number;
  agentEnabled: boolean;
  /** 环境变量是否显式指定了启用/禁用；显式禁用应压过控制台里保存的启用状态。 */
  agentEnabledExplicit?: boolean;
  agentProvider: 'openai' | 'mock';
  agentBaseUrl: string;
  agentApiKey?: string;
  /** 额外的 LLM HTTP 请求头（JSON 对象）；值支持 {sessionId}/{requestId} 占位符。 */
  agentHeaders: Record<string, string>;
  agentModel: string;
  agentMaxSteps: number;
  agentMaxRetries: number;
  agentTimeoutMs: number;
  agentWorkspace: string;
  agentTools: string[];
  agentAllowedWxids: string[];
  agentHistoryLimit: number;
  /** Agent 单次请求上下文容量上限（字符数估算，包含系统提示与摘要）。 */
  agentContextMaxChars: number;
  agentSystemPrompt?: string;
  mediaDir: string;
  mediaMaxBytes: number;
  /**
   * @deprecated 旧版本地 CLI 注入的独立 Native API HTTP 地址与密钥。
   * 仅用于兼容旧账号（adapterConfig.baseUrl 命中该地址时走 HTTP 模式），新 Worker 路径不再依赖。
   */
  localNativeApiUrl?: string;
  /** @deprecated 同上；Worker 通过 stdio 隔离，不再需要 apiKey。 */
  localNativeApiKey?: string;
  /** Native Worker 脚本路径（核心为每个 native-api 账号 spawn `<python> <script> --stdio`）。 */
  localNativeWorkerScript: string;
  /** 主账号（CLI 创建、未在本地注册表中的账号）的 wx alias。 */
  localNativeAccount: string;
  /** 主账号的消息事件游标文件。 */
  localNativeCursorFile: string;
  /** 本机 CLI 扫码登录页地址与 CLI 入口（仅由本地 CLI 注入）。 */
  localLoginUrl: string;
  localCliEntry: string;
  /** 本机多账号接入所需的 wx 二进制、daemon 与 Worker 启动信息（仅由本地 CLI 注入）。 */
  localWxBin?: string;
  localAgentUrl?: string;
  localAgentTokenFile?: string;
  /** @deprecated 旧独立 Native API HTTP 脚本路径，保留字段仅用于兼容旧 CLI 注入。 */
  localNativeApiScript?: string;
  localPython: string;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return value === '1' || value.toLowerCase() === 'true';
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got "${value}"`);
  }
  return parsed;
}

function boundedInt(value: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${value}"`);
  }
  return parsed;
}

function wsUrls(value: string | undefined): string[] {
  if (value === undefined || value.trim() === '') return [];
  const urls = value.split(',').map((item) => item.trim()).filter(Boolean);
  for (const raw of urls) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') throw new Error('protocol');
    } catch {
      throw new Error(`WX_BRIDGE_ONEBOT_REVERSE_WS contains an invalid ws(s) URL: "${raw}"`);
    }
  }
  return urls;
}

function list(value: string | undefined): string[] {
  if (value === undefined || value.trim() === '') return [];
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<AppConfig> = {}): AppConfig {
  const isProduction = env.NODE_ENV === 'production';
  const dataDirRaw = env.WX_BRIDGE_DATA_DIR;
  const dataDir = dataDirRaw
    ? (path.isAbsolute(dataDirRaw) ? dataDirRaw : path.resolve(REPO_ROOT, dataDirRaw))
    : path.join(REPO_ROOT, 'data');
  const timezone = env.WX_BRIDGE_TZ || 'Asia/Shanghai';
  // 非法时区尽早失败，避免调度器在后台每条消息上抛错
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone }).format(0);
  } catch {
    throw new Error(`WX_BRIDGE_TZ is not a valid IANA timezone: "${timezone}"`);
  }
  const adminToken = env.WX_BRIDGE_ADMIN_TOKEN?.trim() || undefined;
  if (adminToken !== undefined && adminToken.length < 16) {
    throw new Error('WX_BRIDGE_ADMIN_TOKEN must be at least 16 characters');
  }
  const onebotToken = env.WX_BRIDGE_ONEBOT_TOKEN?.trim() || undefined;
  if (onebotToken !== undefined && onebotToken.length < 8) {
    throw new Error('WX_BRIDGE_ONEBOT_TOKEN must be at least 8 characters');
  }
  const agentProviderRaw = (env.WX_BRIDGE_AGENT_PROVIDER || 'openai').trim().toLowerCase();
  if (agentProviderRaw !== 'openai' && agentProviderRaw !== 'mock') {
    throw new Error(`WX_BRIDGE_AGENT_PROVIDER must be "openai" or "mock", got "${agentProviderRaw}"`);
  }
  const agentApiKey = env.WX_BRIDGE_AGENT_API_KEY?.trim() || undefined;
  const agentBaseUrl = (env.WX_BRIDGE_AGENT_BASE_URL || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(agentBaseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol');
  } catch {
    throw new Error(`WX_BRIDGE_AGENT_BASE_URL must be an http(s) URL, got "${agentBaseUrl}"`);
  }
  let agentHeaders: Record<string, string> = {};
  const agentHeadersRaw = env.WX_BRIDGE_AGENT_HEADERS?.trim();
  if (agentHeadersRaw) {
    try {
      const parsed = JSON.parse(agentHeadersRaw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!name.trim() || typeof value !== 'string') throw new Error('headers values must be strings');
        headers[name.trim()] = value;
      }
      agentHeaders = headers;
    } catch {
      throw new Error('WX_BRIDGE_AGENT_HEADERS must be a JSON object with string values');
    }
  }
  const agentWorkspaceRaw = env.WX_BRIDGE_AGENT_WORKSPACE?.trim();
  const agentWorkspace = agentWorkspaceRaw
    ? (path.isAbsolute(agentWorkspaceRaw) ? agentWorkspaceRaw : path.resolve(REPO_ROOT, agentWorkspaceRaw))
    : path.join(dataDir, 'agent-workspace');
  const mediaDirRaw = env.WX_BRIDGE_MEDIA_DIR?.trim();
  const mediaDir = mediaDirRaw
    ? (path.isAbsolute(mediaDirRaw) ? mediaDirRaw : path.resolve(REPO_ROOT, mediaDirRaw))
    : path.join(dataDir, 'media');
  const localNativeAccount = env.WX_BRIDGE_LOCAL_NATIVE_ACCOUNT?.trim() || 'wxbridge';
  const localNativeWorkerScriptRaw = env.WX_BRIDGE_LOCAL_NATIVE_WORKER_SCRIPT?.trim();
  const localNativeWorkerScript = localNativeWorkerScriptRaw
    ? (path.isAbsolute(localNativeWorkerScriptRaw) ? localNativeWorkerScriptRaw : path.resolve(REPO_ROOT, localNativeWorkerScriptRaw))
    : path.join(REPO_ROOT, 'server', 'native-worker', 'worker.py');
  const localNativeCursorFileRaw = env.WX_BRIDGE_LOCAL_NATIVE_CURSOR_FILE?.trim();
  const localNativeCursorFile = localNativeCursorFileRaw
    ? (path.isAbsolute(localNativeCursorFileRaw) ? localNativeCursorFileRaw : path.resolve(dataDir, localNativeCursorFileRaw))
    : path.join(dataDir, 'local-native', `${localNativeAccount.replace(/[^A-Za-z0-9._-]/g, '_')}.cursor`);
  const agentMaxRetriesRaw = env.WX_BRIDGE_AGENT_MAX_RETRIES;
  let agentMaxRetries = 2;
  if (agentMaxRetriesRaw !== undefined && agentMaxRetriesRaw !== '') {
    const parsed = Number(agentMaxRetriesRaw);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10) {
      throw new Error(`WX_BRIDGE_AGENT_MAX_RETRIES must be an integer between 0 and 10, got "${agentMaxRetriesRaw}"`);
    }
    agentMaxRetries = parsed;
  }
  const config: AppConfig = {
    port: positiveInt(env.WX_BRIDGE_PORT, 8787, 'WX_BRIDGE_PORT'),
    host: env.WX_BRIDGE_HOST || '127.0.0.1',
    dataDir,
    adminToken,
    adminPassword: env.WX_BRIDGE_ADMIN_PASSWORD?.trim() || '1234',
    timezone,
    enableMock: bool(env.WX_BRIDGE_ENABLE_MOCK, !isProduction),
    enableDevRoutes: bool(env.WX_BRIDGE_ENABLE_DEV_ROUTES, false),
    logLevel: env.WX_BRIDGE_LOG_LEVEL || 'info',
    webhookTimeoutMs: positiveInt(env.WX_BRIDGE_WEBHOOK_TIMEOUT_MS, 8000, 'WX_BRIDGE_WEBHOOK_TIMEOUT_MS'),
    webhookRetryDelaysMs: [1000, 5000, 30000],
    tickMs: positiveInt(env.WX_BRIDGE_TICK_MS, 300, 'WX_BRIDGE_TICK_MS'),
    webDist: path.join(REPO_ROOT, 'web', 'dist'),
    isProduction,
    onebotEnabled: bool(env.WX_BRIDGE_ONEBOT_ENABLED, true),
    onebotToken,
    onebotAccountId: env.WX_BRIDGE_ONEBOT_ACCOUNT_ID?.trim() || undefined,
    onebotReverseWsUrls: wsUrls(env.WX_BRIDGE_ONEBOT_REVERSE_WS),
    onebotHeartbeatMs: positiveInt(env.WX_BRIDGE_ONEBOT_HEARTBEAT_MS, 30000, 'WX_BRIDGE_ONEBOT_HEARTBEAT_MS'),
    agentEnabled: bool(env.WX_BRIDGE_AGENT_ENABLED, agentProviderRaw === 'mock' || Boolean(agentApiKey)),
    agentEnabledExplicit: env.WX_BRIDGE_AGENT_ENABLED !== undefined && env.WX_BRIDGE_AGENT_ENABLED !== ''
      ? bool(env.WX_BRIDGE_AGENT_ENABLED, false)
      : undefined,
    agentProvider: agentProviderRaw,
    agentBaseUrl,
    agentApiKey,
    agentHeaders,
    agentModel: (env.WX_BRIDGE_AGENT_MODEL || 'deepseek-chat').trim(),
    agentMaxSteps: boundedInt(env.WX_BRIDGE_AGENT_MAX_STEPS, 6, 'WX_BRIDGE_AGENT_MAX_STEPS', 0, 200),
    agentMaxRetries,
    agentTimeoutMs: positiveInt(env.WX_BRIDGE_AGENT_TIMEOUT_MS, 60000, 'WX_BRIDGE_AGENT_TIMEOUT_MS'),
    agentWorkspace,
    agentTools: list(env.WX_BRIDGE_AGENT_TOOLS),
    agentAllowedWxids: list(env.WX_BRIDGE_AGENT_ALLOWED_WXIDS),
    agentHistoryLimit: positiveInt(env.WX_BRIDGE_AGENT_HISTORY_LIMIT, 30, 'WX_BRIDGE_AGENT_HISTORY_LIMIT'),
    agentContextMaxChars: boundedInt(env.WX_BRIDGE_AGENT_CONTEXT_MAX_CHARS, 20000, 'WX_BRIDGE_AGENT_CONTEXT_MAX_CHARS', 0, 1_000_000),
    agentSystemPrompt: env.WX_BRIDGE_AGENT_SYSTEM_PROMPT?.trim() || undefined,
    mediaDir,
    mediaMaxBytes: positiveInt(env.WX_BRIDGE_MEDIA_MAX_BYTES, 25 * 1024 * 1024, 'WX_BRIDGE_MEDIA_MAX_BYTES'),
    localNativeApiUrl: (env.WX_BRIDGE_LOCAL_NATIVE_API_URL ?? env.WX_BRIDGE_LOCAL_SIDECAR_URL)?.trim().replace(/\/+$/, '') || undefined,
    localNativeApiKey: (env.WX_BRIDGE_LOCAL_NATIVE_API_KEY ?? env.WX_BRIDGE_LOCAL_SIDECAR_API_KEY)?.trim() || undefined,
    localNativeWorkerScript,
    localNativeAccount,
    localNativeCursorFile,
    localLoginUrl: (env.WX_BRIDGE_LOCAL_LOGIN_URL?.trim() || 'http://127.0.0.1:18992').replace(/\/+$/, ''),
    localCliEntry: env.WX_BRIDGE_CLI_ENTRY?.trim() || path.join(REPO_ROOT, 'cli', 'bin', 'wx-bridge.mjs'),
    localWxBin: env.WX_BRIDGE_LOCAL_WX_BIN?.trim() || undefined,
    localAgentUrl: env.WX_BRIDGE_LOCAL_AGENT_URL?.trim().replace(/\/+$/, '') || undefined,
    localAgentTokenFile: env.WX_BRIDGE_LOCAL_AGENT_TOKEN_FILE?.trim() || undefined,
    localNativeApiScript: (env.WX_BRIDGE_LOCAL_NATIVE_API_SCRIPT ?? env.WX_BRIDGE_LOCAL_SIDECAR_SCRIPT)?.trim() || undefined,
    localPython: env.WX_BRIDGE_LOCAL_PYTHON?.trim() || process.env.WX_BRIDGE_PYTHON?.trim() || 'python3',
    ...overrides,
  };
  if (overrides.adminToken !== undefined) config.adminToken = overrides.adminToken;
  return config;
}
