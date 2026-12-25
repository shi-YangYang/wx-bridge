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
  const config: AppConfig = {
    port: positiveInt(env.WX_BRIDGE_PORT, 8787, 'WX_BRIDGE_PORT'),
    host: env.WX_BRIDGE_HOST || '127.0.0.1',
    dataDir,
    adminToken,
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
    ...overrides,
  };
  if (overrides.adminToken !== undefined) config.adminToken = overrides.adminToken;
  return config;
}
