import fs from 'node:fs';
import path from 'node:path';
import { readSecret } from './config.mjs';
import {
  REPO_ROOT,
  isAlive,
  pingAgent,
  pingCore,
  readLogTail,
  readPid,
  removeFile,
  sidecarHealth,
  sleep,
  spawnDetached,
  waitFor,
  writePid,
} from './runtime.mjs';

function withLog(message, logFile, lines = 12) {
  const tail = readLogTail(logFile, lines);
  return tail ? `${message}\n--- 最近日志 ---\n${tail}` : message;
}

export async function ensureAgent(config) {
  if (await pingAgent(config)) return { started: false };
  const existing = readPid(config.agent.pidFile);
  if (existing && isAlive(existing)) {
    try {
      await waitFor(() => pingAgent(config), { timeoutMs: 5000, label: '等待已有原生协议 daemon' });
      return { started: false, pid: existing };
    } catch {
      // 旧进程未响应：继续尝试新启动（不擅自杀未知进程）
    }
  }
  if (!fs.existsSync(config.wxBin)) {
    throw new Error(
      `未找到 wx-bridge 原生内核 wx：${config.wxBin}\n请先运行 bash scripts/install-wx-bridge-native.sh，或设置 WX_BRIDGE_WX_BIN。`,
    );
  }
  try {
    fs.accessSync(config.wxBin, fs.constants.X_OK);
  } catch {
    throw new Error(`wx 文件不可执行：${config.wxBin}`);
  }
  fs.mkdirSync(config.agent.dataDir, { recursive: true, mode: 0o700 });
  const pid = spawnDetached(
    config.wxBin,
    [
      'serve',
      '--data-dir',
      config.agent.dataDir,
      '--listen',
      `${config.agent.host}:${config.agent.port}`,
      '--token-file',
      config.agent.tokenFile,
    ],
    { logFile: config.agent.logFile, cwd: config.agent.dataDir },
  );
  writePid(config.agent.pidFile, pid);
  try {
    await waitFor(() => pingAgent(config), { timeoutMs: 30000, intervalMs: 300, label: '等待原生协议 daemon 启动' });
  } catch (error) {
    if (!isAlive(pid)) removeFile(config.agent.pidFile);
    throw new Error(withLog(error.message, config.agent.logFile));
  }
  return { started: true, pid };
}

export async function ensureSidecar(config) {
  const current = await sidecarHealth(config);
  if (current.ok) return { started: false };
  const existing = readPid(config.sidecar.pidFile);
  if (existing && isAlive(existing)) {
    try {
      await waitFor(async () => (await sidecarHealth(config)).ok, { timeoutMs: 5000, label: '等待已有 sidecar' });
      return { started: false, pid: existing };
    } catch {
      // 继续尝试新启动
    }
  }
  const script = path.join(REPO_ROOT, 'sidecars', 'native_core', 'native_core_sidecar.py');
  if (!fs.existsSync(script)) throw new Error(`未找到 sidecar 脚本：${script}`);
  const python = process.env.WX_BRIDGE_PYTHON || 'python3';
  const pid = spawnDetached(
    python,
    [
      script,
      '--wx-bin',
      config.wxBin,
      '--server-url',
      config.agent.url,
      '--token-file',
      config.agent.tokenFile,
      '--account',
      config.agent.account,
      '--cursor-file',
      config.sidecar.cursorFile,
      '--host',
      config.sidecar.host,
      '--port',
      String(config.sidecar.port),
      '--api-key-file',
      config.sidecar.apiKeyFile,
    ],
    { logFile: config.sidecar.logFile, env: { ...process.env, PYTHONUNBUFFERED: '1' }, cwd: REPO_ROOT },
  );
  writePid(config.sidecar.pidFile, pid);
  try {
    await waitFor(async () => (await sidecarHealth(config)).ok, {
      timeoutMs: 15000,
      intervalMs: 300,
      label: '等待 sidecar 启动',
    });
  } catch (error) {
    if (!isAlive(pid)) removeFile(config.sidecar.pidFile);
    const currentHealth = await sidecarHealth(config);
    throw new Error(withLog(`${error.message}${currentHealth.error ? `（${currentHealth.error}）` : ''}`, config.sidecar.logFile));
  }
  return { started: true, pid };
}

export async function ensureCore(config) {
  if (await pingCore(config)) return { started: false };
  const existing = readPid(config.core.pidFile);
  if (existing && isAlive(existing)) {
    try {
      await waitFor(() => pingCore(config), { timeoutMs: 5000, label: '等待已有 wx-bridge 核心' });
      return { started: false, pid: existing };
    } catch {
      // 继续尝试新启动
    }
  }
  const entry = path.join(REPO_ROOT, 'server', 'dist', 'index.js');
  if (!fs.existsSync(entry)) {
    throw new Error('未找到 server/dist/index.js，请先在仓库根目录运行 npm run build。');
  }
  const adminToken = readSecret(config.core.adminTokenFile);
  const onebotConfig = config.onebot || {};
  const onebotEnabled = onebotConfig.enabled !== false;
  const onebotTokenFile = onebotConfig.tokenFile || path.join(path.dirname(config.core.adminTokenFile), 'onebot.token');
  const onebotToken = process.env.WX_BRIDGE_ONEBOT_TOKEN
    || (fs.existsSync(onebotTokenFile) ? readSecret(onebotTokenFile) : '');
  const reverseWs = process.env.WX_BRIDGE_ONEBOT_REVERSE_WS
    ?? (Array.isArray(onebotConfig.reverseWs) ? onebotConfig.reverseWs.join(',') : '');
  fs.mkdirSync(config.core.dataDir, { recursive: true, mode: 0o700 });
  const pid = spawnDetached(process.execPath, [entry], {
    logFile: config.core.logFile,
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WX_BRIDGE_PORT: String(config.core.port),
      WX_BRIDGE_HOST: config.core.host,
      WX_BRIDGE_DATA_DIR: config.core.dataDir,
      WX_BRIDGE_ADMIN_TOKEN: adminToken,
      WX_BRIDGE_ENABLE_MOCK: '0',
      WX_BRIDGE_ONEBOT_ENABLED: onebotEnabled ? '1' : '0',
      WX_BRIDGE_ONEBOT_TOKEN: onebotToken,
      // 本机 sidecar 连接与扫码登录编排：核心不需要用户手填地址/密钥
      WX_BRIDGE_LOCAL_SIDECAR_URL: config.sidecar.url,
      WX_BRIDGE_LOCAL_SIDECAR_API_KEY: readSecret(config.sidecar.apiKeyFile),
      WX_BRIDGE_LOCAL_LOGIN_URL: `http://${config.login?.host || '127.0.0.1'}:${config.login?.port || 18992}`,
      WX_BRIDGE_CLI_ENTRY: path.join(REPO_ROOT, 'cli', 'bin', 'wx-bridge.mjs'),
      WX_BRIDGE_LOCAL_WX_BIN: config.wxBin,
      WX_BRIDGE_LOCAL_AGENT_URL: config.agent.url,
      WX_BRIDGE_LOCAL_AGENT_TOKEN_FILE: config.agent.tokenFile,
      WX_BRIDGE_LOCAL_SIDECAR_SCRIPT: path.join(REPO_ROOT, 'sidecars', 'native_core', 'native_core_sidecar.py'),
      WX_BRIDGE_LOCAL_PYTHON: process.env.WX_BRIDGE_PYTHON || 'python3',
      ...(reverseWs ? { WX_BRIDGE_ONEBOT_REVERSE_WS: reverseWs } : {}),
      WX_BRIDGE_LOG_LEVEL: process.env.WX_BRIDGE_LOG_LEVEL || 'warn',
      NODE_ENV: 'production',
      WX_BRIDGE_TZ: process.env.WX_BRIDGE_TZ || 'Asia/Shanghai',
    },
  });
  writePid(config.core.pidFile, pid);
  try {
    await waitFor(() => pingCore(config), { timeoutMs: 20000, intervalMs: 300, label: '等待 wx-bridge 核心启动' });
  } catch (error) {
    if (!isAlive(pid)) removeFile(config.core.pidFile);
    throw new Error(withLog(error.message, config.core.logFile));
  }
  return { started: true, pid };
}

export async function stopService(pidFile, label) {
  const pid = readPid(pidFile);
  if (!pid) {
    removeFile(pidFile);
    return { stopped: false, label };
  }
  if (!isAlive(pid)) {
    removeFile(pidFile);
    return { stopped: false, label, stale: true };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    removeFile(pidFile);
    return { stopped: false, label };
  }
  for (let i = 0; i < 60; i += 1) {
    if (!isAlive(pid)) break;
    await sleep(100);
  }
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已退出
    }
    await sleep(200);
  }
  removeFile(pidFile);
  return { stopped: !isAlive(pid), label, pid };
}

export async function stopAll(config) {
  const results = [];
  results.push(await stopService(config.sidecar.pidFile, 'sidecar'));
  results.push(await stopService(config.core.pidFile, '核心'));
  results.push(await stopService(config.agent.pidFile, '原生协议 daemon'));
  return results;
}
