import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const CLI_VERSION = '0.1.0';
export const CLI_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function envValue(env, key, fallback) {
  const value = env[key];
  return value === undefined || value === '' ? fallback : value;
}

function positivePort(env, key, fallback) {
  const raw = envValue(env, key, String(fallback));
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${key} 必须是 1-65535 的端口`);
  return port;
}

export function resolvePaths(env = process.env, home = os.homedir()) {
  const xdgConfig = envValue(env, 'XDG_CONFIG_HOME', path.join(home, '.config'));
  const xdgData = envValue(env, 'XDG_DATA_HOME', path.join(home, '.local', 'share'));
  const xdgState = envValue(env, 'XDG_STATE_HOME', path.join(home, '.local', 'state'));
  const configDir = envValue(env, 'WX_BRIDGE_CLI_CONFIG_DIR', path.join(xdgConfig, 'wx-bridge'));
  const dataDir = envValue(env, 'WX_BRIDGE_CLI_DATA_DIR', path.join(xdgData, 'wx-bridge'));
  const stateDir = envValue(env, 'WX_BRIDGE_CLI_STATE_DIR', path.join(xdgState, 'wx-bridge'));
  return {
    home,
    configDir,
    dataDir,
    stateDir,
    configFile: path.join(configDir, 'config.json'),
    secretsDir: path.join(configDir, 'secrets'),
    logsDir: path.join(stateDir, 'logs'),
    runDir: path.join(stateDir, 'run'),
    loginDir: path.join(stateDir, 'login'),
    nativeDataDir: path.join(dataDir, 'native-core', 'data'),
    coreDataDir: path.join(dataDir, 'core'),
    wxBin: envValue(env, 'WX_BRIDGE_WX_BIN', path.join(dataDir, 'native-core', 'wx')),
  };
}

export function defaultConfig(paths, env = process.env) {
  const agentPort = positivePort(env, 'WX_BRIDGE_AGENT_PORT', 18990);
  const sidecarPort = positivePort(env, 'WX_BRIDGE_SIDECAR_PORT', 18991);
  const corePort = positivePort(env, 'WX_BRIDGE_CORE_PORT', 8789);
  const loginPort = positivePort(env, 'WX_BRIDGE_LOGIN_PORT', 18992);
  const wxBin = envValue(env, 'WX_BRIDGE_WX_BIN', paths.wxBin);
  return {
    version: 1,
    wxBin,
    agent: {
      host: '127.0.0.1',
      port: agentPort,
      url: `http://127.0.0.1:${agentPort}`,
      account: 'wxbridge',
      dataDir: paths.nativeDataDir,
      tokenFile: path.join(paths.secretsDir, 'agent.token'),
      pidFile: path.join(paths.runDir, 'native-core.pid'),
      logFile: path.join(paths.logsDir, 'native-core.log'),
    },
    sidecar: {
      host: '127.0.0.1',
      port: sidecarPort,
      url: `http://127.0.0.1:${sidecarPort}`,
      apiKeyFile: path.join(paths.secretsDir, 'sidecar.key'),
      cursorFile: path.join(paths.nativeDataDir, 'sidecar-cursor'),
      pidFile: path.join(paths.runDir, 'sidecar.pid'),
      logFile: path.join(paths.logsDir, 'sidecar.log'),
    },
    core: {
      host: '127.0.0.1',
      port: corePort,
      url: `http://127.0.0.1:${corePort}`,
      dataDir: paths.coreDataDir,
      adminTokenFile: path.join(paths.secretsDir, 'admin.token'),
      pidFile: path.join(paths.runDir, 'core.pid'),
      logFile: path.join(paths.logsDir, 'core.log'),
    },
    onebot: {
      enabled: envValue(env, 'WX_BRIDGE_ONEBOT_ENABLED', '1') !== '0',
      tokenFile: path.join(paths.secretsDir, 'onebot.token'),
      reverseWs: envValue(env, 'WX_BRIDGE_ONEBOT_REVERSE_WS', '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    },
    login: {
      host: '127.0.0.1',
      port: loginPort,
      dir: paths.loginDir,
    },
    account: {
      name: 'wx-bridge',
      profile: 'balanced',
      warmupDays: 3,
    },
  };
}

export function writePrivateFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // 某些文件系统不支持 chmod；不阻断使用
  }
}

export function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
}

function randomToken(prefix, bytes = 24) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('base64url')}`;
}

export function readSecret(file) {
  return fs.readFileSync(file, 'utf8').trim();
}

export function ensureSecrets(config) {
  const files = {
    agentToken: { file: config.agent.tokenFile, prefix: 'aw' },
    adminToken: { file: config.core.adminTokenFile, prefix: 'br' },
    sidecarKey: { file: config.sidecar.apiKeyFile, prefix: 'sc' },
    onebotToken: { file: config.onebot?.tokenFile || path.join(path.dirname(config.core.adminTokenFile), 'onebot.token'), prefix: 'ob' },
  };
  const out = {};
  for (const [name, spec] of Object.entries(files)) {
    if (!fs.existsSync(spec.file)) writePrivateFile(spec.file, randomToken(spec.prefix));
    out[name] = readSecret(spec.file);
  }
  return out;
}

/** 服务端标准环境变量 WX_BRIDGE_ADMIN_TOKEN 优先；未设置时读取 CLI 私有令牌文件。 */
export function adminTokenFor(config, env = process.env) {
  const envToken = env.WX_BRIDGE_ADMIN_TOKEN?.trim();
  if (envToken) {
    if (envToken.length < 16) throw new Error('WX_BRIDGE_ADMIN_TOKEN 至少需要 16 个字符');
    return envToken;
  }
  return readSecret(config.core.adminTokenFile);
}

function coreClientHost(bindHost) {
  if (bindHost === '0.0.0.0') return '127.0.0.1';
  if (bindHost === '::' || bindHost === '::0') return '[::1]';
  return bindHost.includes(':') && !bindHost.startsWith('[') ? `[${bindHost}]` : bindHost;
}

export function saveConfig(config, paths = resolvePaths()) {
  ensureDir(paths.configDir);
  writePrivateFile(paths.configFile, `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * 加载/创建 CLI 配置与私有目录。默认首次调用会写入私有 config.json 与三个随机 token/key。
 * 测试可通过 XDG_* 或 WX_BRIDGE_CLI_* 指向临时目录。
 */
export function loadConfig({ env = process.env, create = true, home = os.homedir() } = {}) {
  const paths = resolvePaths(env, home);
  let config;
  if (fs.existsSync(paths.configFile)) {
    try {
      config = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));
    } catch (error) {
      throw new Error(`CLI 配置文件损坏：${paths.configFile}（${error.message}）`);
    }
  } else {
    config = defaultConfig(paths, env);
    if (create) saveConfig(config, paths);
  }
  if (env.WX_BRIDGE_WX_BIN) config.wxBin = env.WX_BRIDGE_WX_BIN;
  if (env.WX_BRIDGE_AGENT_PORT) {
    config.agent.port = positivePort(env, 'WX_BRIDGE_AGENT_PORT', config.agent.port);
    config.agent.url = `http://127.0.0.1:${config.agent.port}`;
  }
  if (env.WX_BRIDGE_SIDECAR_PORT) {
    config.sidecar.port = positivePort(env, 'WX_BRIDGE_SIDECAR_PORT', config.sidecar.port);
    config.sidecar.url = `http://127.0.0.1:${config.sidecar.port}`;
  }
  // 服务端环境变量：CLI 专有变量优先，其次兼容核心/AGENTS.md 的标准 WX_BRIDGE_* 变量。
  const envCorePortKey = env.WX_BRIDGE_CORE_PORT !== undefined && env.WX_BRIDGE_CORE_PORT !== ''
    ? 'WX_BRIDGE_CORE_PORT'
    : (env.WX_BRIDGE_PORT !== undefined && env.WX_BRIDGE_PORT !== '' ? 'WX_BRIDGE_PORT' : null);
  if (envCorePortKey) config.core.port = positivePort(env, envCorePortKey, config.core.port);
  const envCoreHost = env.WX_BRIDGE_CORE_HOST?.trim() || env.WX_BRIDGE_HOST?.trim();
  if (envCoreHost) config.core.host = envCoreHost;
  config.core.url = `http://${coreClientHost(config.core.host || '127.0.0.1')}:${config.core.port}`;
  if (env.WX_BRIDGE_DATA_DIR?.trim()) {
    const rawDataDir = env.WX_BRIDGE_DATA_DIR.trim();
    config.core.dataDir = path.isAbsolute(rawDataDir) ? rawDataDir : path.resolve(CLI_REPO_ROOT, rawDataDir);
  }
  const envAdminToken = env.WX_BRIDGE_ADMIN_TOKEN?.trim();
  if (envAdminToken && envAdminToken.length < 16) {
    throw new Error('WX_BRIDGE_ADMIN_TOKEN 至少需要 16 个字符');
  }
  if (env.WX_BRIDGE_LOGIN_PORT) config.login.port = positivePort(env, 'WX_BRIDGE_LOGIN_PORT', config.login.port);
  if (!config.onebot || typeof config.onebot !== 'object') config.onebot = {};
  if (config.onebot.enabled === undefined) config.onebot.enabled = true;
  if (!config.onebot.tokenFile) config.onebot.tokenFile = path.join(paths.secretsDir, 'onebot.token');
  if (!Array.isArray(config.onebot.reverseWs)) config.onebot.reverseWs = [];
  if (env.WX_BRIDGE_ONEBOT_ENABLED !== undefined) {
    config.onebot.enabled = !['0', 'false'].includes(String(env.WX_BRIDGE_ONEBOT_ENABLED).toLowerCase());
  }
  if (env.WX_BRIDGE_ONEBOT_REVERSE_WS !== undefined) {
    config.onebot.reverseWs = String(env.WX_BRIDGE_ONEBOT_REVERSE_WS).split(',').map((item) => item.trim()).filter(Boolean);
  }
  let secrets = null;
  if (create) {
    ensureDir(paths.configDir);
    ensureDir(paths.dataDir);
    ensureDir(paths.stateDir);
    for (const dir of [
      paths.secretsDir,
      paths.logsDir,
      paths.runDir,
      paths.loginDir,
      paths.nativeDataDir,
      paths.coreDataDir,
    ]) {
      ensureDir(dir);
    }
    secrets = ensureSecrets(config);
  }
  // paths 作为不可枚举属性挂在 config 上，供自检等只读命令使用；不会被 saveConfig 持久化。
  Object.defineProperty(config, 'paths', { value: paths, enumerable: false, configurable: true });
  return { config, paths, secrets };
}
