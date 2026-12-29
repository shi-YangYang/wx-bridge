import fs from 'node:fs';
import path from 'node:path';
import { adminTokenFor, readSecret } from './config.mjs';
import {
  REPO_ROOT,
  adminApi,
  isAlive,
  pingAgent,
  pingReady,
  pingCore,
  readLogTail,
  readPid,
  removeFile,
  nativeApiHealth,
  sleep,
  spawnDetached,
  waitFor,
  wxJson,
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
      `未找到 wx-bridge 原生内核 wx：${config.wxBin}\n请先运行 bash scripts/build-native-core.sh，或设置 WX_BRIDGE_WX_BIN。`,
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
    if (isAlive(pid)) await stopService(config.agent.pidFile, '原生协议 daemon').catch(() => undefined);
    else removeFile(config.agent.pidFile);
    throw new Error(withLog(error.message, config.agent.logFile));
  }
  return { started: true, pid };
}

export async function ensureNativeApi(config) {
  const current = await nativeApiHealth(config);
  if (current.ok) return { started: false };
  const existing = readPid(config.nativeApi.pidFile);
  if (existing && isAlive(existing)) {
    try {
      await waitFor(async () => (await nativeApiHealth(config)).ok, { timeoutMs: 5000, label: '等待已有 Native API' });
      return { started: false, pid: existing };
    } catch {
      // 继续尝试新启动
    }
  }
  const script = path.join(REPO_ROOT, 'native-api', 'native_api.py');
  if (!fs.existsSync(script)) throw new Error(`未找到 Native API 脚本：${script}`);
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
      config.nativeApi.cursorFile,
      '--host',
      config.nativeApi.host,
      '--port',
      String(config.nativeApi.port),
      '--api-key-file',
      config.nativeApi.apiKeyFile,
    ],
    { logFile: config.nativeApi.logFile, env: { ...process.env, PYTHONUNBUFFERED: '1' }, cwd: REPO_ROOT },
  );
  writePid(config.nativeApi.pidFile, pid);
  try {
    await waitFor(async () => (await nativeApiHealth(config)).ok, {
      timeoutMs: 15000,
      intervalMs: 300,
      label: '等待 Native API 启动',
    });
  } catch (error) {
    if (isAlive(pid)) await stopService(config.nativeApi.pidFile, 'Native API').catch(() => undefined);
    else removeFile(config.nativeApi.pidFile);
    const currentHealth = await nativeApiHealth(config);
    throw new Error(withLog(`${error.message}${currentHealth.error ? `（${currentHealth.error}）` : ''}`, config.nativeApi.logFile));
  }
  return { started: true, pid };
}

export async function ensureCore(config) {
  if (await pingCore(config)) {
    // 存活的旧实例若 /readyz 明确未就绪（数据库/调度器），不要把它当可复用核心。
    const readiness = await pingReady(config);
    if (readiness.supported && readiness.ready === false) {
      throw new Error(`核心地址 ${config.core.url} 已存活但未就绪（database=${readiness.checks?.database === true}，scheduler=${readiness.checks?.scheduler === true}）；请检查核心日志后重启`);
    }
    // 端口上已有服务不代表它属于当前 CLI/令牌：先验证管理鉴权，避免后续账号步骤只报 401。
    try {
      await adminApi(config, '/api/accounts', { timeoutMs: 3000 });
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) {
        throw new Error(`核心地址 ${config.core.url} 已有服务在运行，但管理令牌不匹配；请停止现有核心或改用其他 WX_BRIDGE_CORE_PORT / WX_BRIDGE_CORE_URL`);
      }
    }
    return { started: false };
  }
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
  const adminToken = adminTokenFor(config);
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
      // 本机 Native API 连接与扫码登录编排：核心不需要用户手填地址/密钥
      WX_BRIDGE_LOCAL_NATIVE_API_URL: config.nativeApi.url,
      WX_BRIDGE_LOCAL_NATIVE_API_KEY: readSecret(config.nativeApi.apiKeyFile),
      WX_BRIDGE_LOCAL_LOGIN_URL: `http://${config.login?.host || '127.0.0.1'}:${config.login?.port || 18992}`,
      WX_BRIDGE_CLI_ENTRY: path.join(REPO_ROOT, 'cli', 'bin', 'wx-bridge.mjs'),
      WX_BRIDGE_LOCAL_WX_BIN: config.wxBin,
      WX_BRIDGE_LOCAL_AGENT_URL: config.agent.url,
      WX_BRIDGE_LOCAL_AGENT_TOKEN_FILE: config.agent.tokenFile,
      WX_BRIDGE_LOCAL_NATIVE_API_SCRIPT: path.join(REPO_ROOT, 'native-api', 'native_api.py'),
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
    if (isAlive(pid)) await stopService(config.core.pidFile, '核心').catch(() => undefined);
    else removeFile(config.core.pidFile);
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
  results.push(await stopService(config.nativeApi.pidFile, 'Native API'));
  results.push(await stopService(config.core.pidFile, '核心'));
  results.push(await stopService(config.agent.pidFile, '原生协议 daemon'));
  return results;
}

/**
 * 正常关闭微信会话：先让原生 daemon 向微信提交退出登录，再清除本地登录凭据。
 * 这样关闭后不会留下服务端/本地“幽灵会话”，下次启动必须重新扫码登录。
 */
export async function logoutBeforeStop(config) {
  const pid = readPid(config.agent.pidFile);
  if (!pid || !isAlive(pid)) {
    return { attempted: false, skipped: 'daemon_not_running' };
  }
  const logout = await wxJson(config, ['auth', 'logout', '--wait', '8'], { timeoutMs: 15000 });
  const logoutOp = logout.json && typeof logout.json === 'object' ? logout.json : null;
  const forget = await wxJson(config, ['auth', 'forget', '--yes'], { timeoutMs: 10000 });
  const forgetOp = forget.json && typeof forget.json === 'object' ? forget.json : null;
  return {
    attempted: true,
    logoutState: logoutOp?.state || null,
    remoteOutcome: logoutOp?.result?.remoteOutcome || null,
    logoutError: logout.code === 0
      ? null
      : (logout.error?.message || logout.stderr?.trim().slice(-300) || (logout.timedOut ? 'timeout' : `exit ${logout.code}`)),
    forgot: forget.code === 0 && forgetOp?.state === 'succeeded' && forgetOp?.result?.credentialsRetained === false,
    forgetError: forget.code === 0 && forgetOp?.state === 'succeeded'
      ? null
      : (forget.error?.message || forget.stderr?.trim().slice(-300) || (forget.timedOut ? 'timeout' : `exit ${forget.code}`)),
  };
}

export async function stopAllGracefully(config) {
  const logout = await logoutBeforeStop(config);
  const results = await stopAll(config);
  return { logout, results };
}

/**
 * 启动事务回滚：只停止本次调用中新拉起的服务（按逆序），
 * 不触碰调用前已经在运行的进程，避免 up/login 失败后留下半套服务。
 */
export async function rollbackStarted(started) {
  const results = [];
  for (const item of [...started].reverse()) {
    results.push(await stopService(item.pidFile, item.label));
  }
  return results;
}
