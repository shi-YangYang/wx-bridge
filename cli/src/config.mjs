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
  const nativeApiPortKey = env.WX_BRIDGE_NATIVE_API_PORT !== undefined && env.WX_BRIDGE_NATIVE_API_PORT !== ''
    ? 'WX_BRIDGE_NATIVE_API_PORT'
    : (env.WX_BRIDGE_SIDECAR_PORT !== undefined && env.WX_BRIDGE_SIDECAR_PORT !== '' ? 'WX_BRIDGE_SIDECAR_PORT' : 'WX_BRIDGE_NATIVE_API_PORT');
  const nativeApiPort = positivePort(env, nativeApiPortKey, 18991);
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
    nativeApi: {
      host: '127.0.0.1',
      port: nativeApiPort,
      url: `http://127.0.0.1:${nativeApiPort}`,
      apiKeyFile: path.join(paths.secretsDir, 'native-api.key'),
      cursorFile: path.join(paths.nativeDataDir, 'native-api-cursor'),
      pidFile: path.join(paths.runDir, 'native-api.pid'),
      logFile: path.join(paths.logsDir, 'native-api.log'),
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
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 原子替换：先写同目录私有临时文件，再 rename，避免进程中断留下截断的配置/令牌。
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temp, content, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // 临时文件可能未创建
    }
    throw error;
  }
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
    nativeApiKey: { file: config.nativeApi.apiKeyFile, prefix: 'na' },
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
  if (config.core?.remote) throw new Error('远程核心模式（WX_BRIDGE_CORE_URL）必须设置 WX_BRIDGE_ADMIN_TOKEN，不使用本地令牌文件');
  return readSecret(config.core.adminTokenFile);
}

export function isRemoteCore(config) {
  return config.core?.remote === true;
}

/** 解析远程核心地址：只允许 http(s)，不接受嵌入凭证、查询串或 hash，去掉尾部斜杠。 */
export function normalizeRemoteCoreUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    throw new Error(`WX_BRIDGE_CORE_URL 不是合法 URL：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('WX_BRIDGE_CORE_URL 只支持 http:// 或 https://');
  if (url.username || url.password) throw new Error('WX_BRIDGE_CORE_URL 不能包含用户名或密码，请使用 WX_BRIDGE_ADMIN_TOKEN');
  if (url.search || url.hash) throw new Error('WX_BRIDGE_CORE_URL 不能包含查询参数或 hash');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function coreClientHost(bindHost) {
  if (bindHost === '0.0.0.0') return '127.0.0.1';
  if (bindHost === '::' || bindHost === '::0') return '[::1]';
  return bindHost.includes(':') && !bindHost.startsWith('[') ? `[${bindHost}]` : bindHost;
}

export function saveConfig(config, paths = config?.paths || resolvePaths()) {
  ensureDir(paths.configDir);
  const serializable = { ...config };
  for (const name of ['core', 'agent', 'nativeApi', 'login', 'onebot']) {
    serializable[name] = { ...(config[name] || {}) };
  }
  delete serializable.core.remote;
  // 环境变量只做运行时覆盖：写回时恢复加载时磁盘上的值，防止 ensureAgentSlot 等 saveConfig
  // 把 WX_BRIDGE_HOST/PORT/CORE_URL/DATA_DIR 等临时部署参数固化进配置文件。
  const overrideMeta = config?.envOverrides;
  if (overrideMeta) {
    for (const field of overrideMeta.fields) {
      const [section, key] = field.split('.');
      if (section === 'wxBin') serializable.wxBin = overrideMeta.snapshot.wxBin;
      else serializable[section][key] = overrideMeta.snapshot[section]?.[key];
    }
  }
  writePrivateFile(paths.configFile, `${JSON.stringify(serializable, null, 2)}\n`);
}

function validPort(value, label) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`CLI 配置损坏：${label} 必须是 1-65535 的端口`);
  return value;
}

/** 校验并补全旧版/部分 CLI 配置：缺失的分组和字段回退到当前路径下的默认值。 */
function normalizeConfig(raw, paths) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('CLI 配置文件损坏：根节点必须是 JSON 对象');
  const defaults = defaultConfig(paths, {});
  const section = (name) => {
    const value = raw[name];
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  };
  const nativeApiSection = section('nativeApi');
  // 兼容旧配置：sidecar 分组仅在未出现 nativeApi 时作为回退，下次写回自动迁移为 nativeApi。
  const legacyNativeApiSection = Object.keys(nativeApiSection).length > 0 ? nativeApiSection : section('sidecar');
  const next = {
    ...defaults,
    version: Number.isInteger(raw.version) ? raw.version : defaults.version,
    wxBin: typeof raw.wxBin === 'string' && raw.wxBin.trim() ? raw.wxBin : defaults.wxBin,
    core: { ...defaults.core, ...section('core') },
    agent: { ...defaults.agent, ...section('agent') },
    nativeApi: { ...defaults.nativeApi, ...legacyNativeApiSection },
    login: { ...defaults.login, ...section('login') },
    onebot: { ...defaults.onebot, ...section('onebot') },
    account: { ...defaults.account, ...section('account') },
  };
  delete next.core.remote;
  for (const [name, key] of [['core', 'WX_BRIDGE_CORE_PORT'], ['agent', 'WX_BRIDGE_AGENT_PORT'], ['nativeApi', 'WX_BRIDGE_NATIVE_API_PORT'], ['login', 'WX_BRIDGE_LOGIN_PORT']]) {
    next[name].port = validPort(next[name].port, key);
  }
  if (!section('core').url) next.core.url = `http://${coreClientHost(next.core.host || '127.0.0.1')}:${next.core.port}`;
  if (!section('agent').url) next.agent.url = `http://${next.agent.host || '127.0.0.1'}:${next.agent.port}`;
  if (!legacyNativeApiSection.url) next.nativeApi.url = `http://${next.nativeApi.host || '127.0.0.1'}:${next.nativeApi.port}`;
  return next;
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
      config = normalizeConfig(JSON.parse(fs.readFileSync(paths.configFile, 'utf8')), paths);
    } catch (error) {
      throw new Error(`CLI 配置文件损坏：${paths.configFile}（${error.message}）`);
    }
  } else {
    config = defaultConfig(paths, env);
    if (create) saveConfig(defaultConfig(paths, {}), paths);
  }
  // 在任何环境变量覆盖之前记录持久化快照；只对确实被环境覆盖的字段做写回屏蔽。
  const persistedSnapshot = JSON.parse(JSON.stringify(config));
  const envOverrideFields = [];
  if (env.WX_BRIDGE_WX_BIN) {
    config.wxBin = env.WX_BRIDGE_WX_BIN;
    envOverrideFields.push('wxBin');
  }
  if (env.WX_BRIDGE_AGENT_PORT) {
    config.agent.port = positivePort(env, 'WX_BRIDGE_AGENT_PORT', config.agent.port);
    config.agent.url = `http://127.0.0.1:${config.agent.port}`;
    envOverrideFields.push('agent.port', 'agent.url');
  }
  const nativeApiPortEnv = env.WX_BRIDGE_NATIVE_API_PORT
    ? 'WX_BRIDGE_NATIVE_API_PORT'
    : (env.WX_BRIDGE_SIDECAR_PORT ? 'WX_BRIDGE_SIDECAR_PORT' : null);
  if (nativeApiPortEnv) {
    config.nativeApi.port = positivePort(env, nativeApiPortEnv, config.nativeApi.port);
    config.nativeApi.url = `http://127.0.0.1:${config.nativeApi.port}`;
    envOverrideFields.push('nativeApi.port', 'nativeApi.url');
  }
  // 服务端环境变量：CLI 专有变量优先，其次兼容核心/AGENTS.md 的标准 WX_BRIDGE_* 变量。
  const envCorePortKey = env.WX_BRIDGE_CORE_PORT !== undefined && env.WX_BRIDGE_CORE_PORT !== ''
    ? 'WX_BRIDGE_CORE_PORT'
    : (env.WX_BRIDGE_PORT !== undefined && env.WX_BRIDGE_PORT !== '' ? 'WX_BRIDGE_PORT' : null);
  if (envCorePortKey) {
    config.core.port = positivePort(env, envCorePortKey, config.core.port);
    envOverrideFields.push('core.port', 'core.url');
  }
  const envCoreHost = env.WX_BRIDGE_CORE_HOST?.trim() || env.WX_BRIDGE_HOST?.trim();
  if (envCoreHost) {
    config.core.host = envCoreHost;
    envOverrideFields.push('core.host', 'core.url');
  }
  config.core.url = `http://${coreClientHost(config.core.host || '127.0.0.1')}:${config.core.port}`;
  config.core.remote = false;
  if (env.WX_BRIDGE_CORE_URL?.trim()) {
    config.core.url = normalizeRemoteCoreUrl(env.WX_BRIDGE_CORE_URL);
    config.core.remote = true;
    envOverrideFields.push('core.url');
  }
  if (env.WX_BRIDGE_DATA_DIR?.trim()) {
    const rawDataDir = env.WX_BRIDGE_DATA_DIR.trim();
    config.core.dataDir = path.isAbsolute(rawDataDir) ? rawDataDir : path.resolve(CLI_REPO_ROOT, rawDataDir);
    envOverrideFields.push('core.dataDir');
  }
  const envAdminToken = env.WX_BRIDGE_ADMIN_TOKEN?.trim();
  if (envAdminToken && envAdminToken.length < 16) {
    throw new Error('WX_BRIDGE_ADMIN_TOKEN 至少需要 16 个字符');
  }
  if (env.WX_BRIDGE_LOGIN_PORT) {
    config.login.port = positivePort(env, 'WX_BRIDGE_LOGIN_PORT', config.login.port);
    envOverrideFields.push('login.port');
  }
  if (!config.onebot || typeof config.onebot !== 'object') config.onebot = {};
  if (config.onebot.enabled === undefined) config.onebot.enabled = true;
  if (!config.onebot.tokenFile) config.onebot.tokenFile = path.join(paths.secretsDir, 'onebot.token');
  if (!Array.isArray(config.onebot.reverseWs)) config.onebot.reverseWs = [];
  if (env.WX_BRIDGE_ONEBOT_ENABLED !== undefined) {
    config.onebot.enabled = !['0', 'false'].includes(String(env.WX_BRIDGE_ONEBOT_ENABLED).toLowerCase());
    envOverrideFields.push('onebot.enabled');
  }
  if (env.WX_BRIDGE_ONEBOT_REVERSE_WS !== undefined) {
    config.onebot.reverseWs = String(env.WX_BRIDGE_ONEBOT_REVERSE_WS).split(',').map((item) => item.trim()).filter(Boolean);
    envOverrideFields.push('onebot.reverseWs');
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
  // paths / persisted 作为不可枚举属性挂在 config 上，供自检/saveConfig 使用；不会持久化。
  Object.defineProperty(config, 'paths', { value: paths, enumerable: false, configurable: true });
  Object.defineProperty(config, 'envOverrides', {
    value: { snapshot: persistedSnapshot, fields: [...new Set(envOverrideFields)] },
    enumerable: false,
    configurable: true,
  });
  return { config, paths, secrets };
}
