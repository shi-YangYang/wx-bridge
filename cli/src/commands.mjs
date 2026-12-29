import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { CLI_VERSION, isRemoteCore, loadConfig, readSecret, saveConfig } from './config.mjs';
import { startLoginPage } from './login-page.mjs';
import {
  adminApi,
  getAuthStatus,
  isOnlineStatus,
  pingAgent,
  pingCore,
  pingReady,
  readLogTail,
  rotateActiveLogFile,
  nativeApiHealth,
  sleep,
  waitFor,
  wxArgs,
  wxJson,
} from './runtime.mjs';
import { ensureAgent, ensureCore, ensureNativeApi, rollbackStarted, stopAllGracefully, stopService } from './services.mjs';
import { runDoctor } from './doctor.mjs';
import { renderSystemdUnit } from './systemd.mjs';
import { withCommandLock } from './lock.mjs';
import { StackSupervisor } from './supervisor.mjs';

const BOOLEAN_FLAGS = new Set([
  'json',
  'no-wait',
  'force-qr',
  'follow',
  'no-qr',
  'no-saved',
  'no-self',
  'send',
  'help',
  'version',
  'force',
]);

export function parseArgv(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      let key = arg.slice(2);
      let value;
      const eq = key.indexOf('=');
      if (eq >= 0) {
        value = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (BOOLEAN_FLAGS.has(key)) {
        value = true;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        value = argv[++i];
      } else {
        value = true;
      }
      flags[key] = value;
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

function out(text = '') {
  process.stdout.write(`${text}\n`);
}

function formatTime(ms) {
  if (!ms) return '-';
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(ms);
  }
}

function truncate(text, length = 320) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ');
  return normalized.length > length ? `${normalized.slice(0, length)}…` : normalized;
}

/**
 * 消息的人类可读格式：wxid / 会话 ID 在前作为稳定标识，昵称只放在括号里辅助显示。
 */
export function formatMessageLine(message) {
  const arrow = message.direction === 'out' ? '→ 发出' : '← 收到';
  const self = message.isSelf ? ' [self]' : '';
  const conversationId = message.conversationId || '';
  const conversationName = message.conversationName || '';
  const peer =
    conversationId && conversationName && conversationName !== conversationId
      ? `${conversationId}（${conversationName}）`
      : conversationId || conversationName || '?';
  const senderId = message.senderId || '?';
  const senderName = message.senderName && message.senderName !== senderId ? `（${message.senderName}）` : '';
  const sender = `${senderId}${senderName}`;
  return (
    `${formatTime(message.createdAt)}  ${arrow}  ${peer}  ${sender}${self}  [${message.kind}]` +
    `${message.content ? `  ${truncate(message.content)}` : ''}`
  );
}

/** 用户目录的人类可读格式：wxid 为主，昵称与统计信息为辅。 */
export function formatUserLine(user) {
  const last = user.lastMessageAt ?? user.lastSeenAt;
  return `${user.wxid}${user.isSelf ? ' [self]' : ''}  ${user.nickname || '-'}  messages=${user.messageCount}  last=${formatTime(last)}`;
}

function accountDisplayName(account) {
  return account?.nickname || account?.name || account?.id || '(未知)';
}

async function findBridgeAccount(config) {
  if (!(await pingCore(config))) return null;
  try {
    const { json } = await adminApi(config, '/api/accounts');
    const accounts = json?.accounts || [];
    return (
      accounts.find((account) => account.adapter === 'native-api' && account.adapterConfig?.baseUrl === config.nativeApi.url) ||
      accounts.find((account) => account.name === config.account.name) ||
      accounts[0] ||
      null
    );
  } catch {
    return null;
  }
}

async function ensureAgentSlot(config) {
  let result = await wxJson(config, ['accounts', 'list'], { account: false, timeoutMs: 10000 });
  if (result.code !== 0 || !result.json) {
    throw new Error(`读取 wx-bridge 原生内核 账号列表失败：${(result.stderr || result.stdout || '').trim().slice(-400)}`);
  }
  let accounts = result.json.items || [];
  let account = accounts.find((item) => item.alias === config.agent.account || item.id === config.agent.account);
  if (!account && accounts.length > 0) {
    account = accounts[0];
    config.agent.account = account.alias || account.id;
    saveConfig(config);
  }
  if (!account) {
    const created = await wxJson(config, ['accounts', 'create', '--alias', config.agent.account], {
      account: false,
      timeoutMs: 10000,
    });
    if (created.code !== 0) {
      throw new Error(`创建 wx-bridge 原生内核 账号槽位失败：${(created.stderr || created.stdout || '').trim().slice(-400)}`);
    }
    result = await wxJson(config, ['accounts', 'list'], { account: false, timeoutMs: 10000 });
    accounts = result.json?.items || [];
    account = accounts.find((item) => item.alias === config.agent.account || item.id === config.agent.account) || accounts[0];
  }
  if (!account) throw new Error('wx-bridge 原生内核 账号槽位创建后仍未找到');
  return account;
}

async function waitForAuth(config, timeoutMs = 15000) {
  try {
    return await waitFor(
      async () => {
        const status = await getAuthStatus(config);
        return isOnlineStatus(status) ? status : false;
      },
      { timeoutMs, intervalMs: 500, label: '等待微信登录完成' },
    );
  } catch {
    return null;
  }
}

async function ensureBridgeAccount(config) {
  const { json } = await adminApi(config, '/api/accounts');
  const accounts = json?.accounts || [];
  let account = accounts.find(
    (item) =>
      item.adapter === 'native-api' &&
      (item.adapterConfig?.baseUrl === config.nativeApi.url || item.name === config.account.name),
  );
  const apiKey = readSecret(config.nativeApi.apiKeyFile);
  if (!account) {
    const warmupDays = Number(config.account.warmupDays ?? 3);
    const body = {
      name: config.account.name,
      adapter: 'native-api',
      adapterConfig: { baseUrl: config.nativeApi.url, apiKey },
      profile: config.account.profile || 'balanced',
    };
    if (Number.isFinite(warmupDays) && warmupDays > 0) body.warmupStartedAt = Date.now() - warmupDays * 86_400_000;
    const created = await adminApi(config, '/api/accounts', { method: 'POST', body, timeoutMs: 10000 });
    account = created.json.account;
  } else if (account.adapterConfig?.baseUrl !== config.nativeApi.url || account.adapterConfig?.apiKey !== apiKey) {
    const updated = await adminApi(config, `/api/accounts/${encodeURIComponent(account.id)}`, {
      method: 'PATCH',
      body: { adapterConfig: { baseUrl: config.nativeApi.url, apiKey } },
      timeoutMs: 10000,
    });
    account = updated.json.account;
  }
  await waitFor(
    async () => {
      const current = await adminApi(config, `/api/accounts/${encodeURIComponent(account.id)}`);
      const latest = current.json.account;
      if (latest.status === 'online' && latest.connected) {
        account = latest;
        return true;
      }
      return false;
    },
    { timeoutMs: 20000, intervalMs: 400, label: '等待 wx-bridge 账号上线' },
  );
  return account;
}

function tag(started) {
  return started ? '已启动' : '已在运行';
}

function printStatus({ coreOk, agentOk, online, status, nativeApiOk, account }) {
  out(`wx-bridge CLI ${CLI_VERSION}`);
  out(`核心服务   ${coreOk ? '在线' : '离线'}`);
  out(`原生协议   ${agentOk ? (online ? '在线' : '未登录') : '离线'}${status?.ownUsername ? `  ${status.ownUsername}` : ''}`);
  out(`Native API    ${nativeApiOk ? '在线' : '离线'}`);
  if (account) {
    out(
      `微信账号   ${account.status === 'online' && account.connected ? '在线' : account.status || '未接入'}` +
        `  ${account.nickname || account.name || ''}${account.wxid ? ` (${account.wxid})` : ''}`,
    );
  } else {
    out('微信账号   未接入');
  }
}

async function requireCoreReachable(config) {
  if (await pingCore(config)) return;
  if (isRemoteCore(config)) {
    throw new Error(`无法连接远程核心：${config.core.url}（检查 WX_BRIDGE_CORE_URL、网络与 HTTPS 反向代理）`);
  }
  throw new Error('wx-bridge 核心未运行，请先在仓库根目录运行 `npm run dev`。');
}

function remoteOnebotInfo(config) {
  if (config.onebot?.enabled === false) return { enabled: false };
  return {
    enabled: true,
    httpApi: `${config.core.url}/onebot/v11`,
    forwardWs: `${config.core.url.replace(/^http/i, 'ws')}/onebot/v11/ws`,
    reverseWs: process.env.WX_BRIDGE_ONEBOT_REVERSE_WS !== undefined
      ? process.env.WX_BRIDGE_ONEBOT_REVERSE_WS.split(',').map((item) => item.trim()).filter(Boolean)
      : (config.onebot?.reverseWs || []),
  };
}

async function cmdRemoteStatus(config, flags) {
  const coreOk = await pingCore(config);
  const readiness = coreOk ? await pingReady(config) : { supported: false, ready: false, checks: null };
  const coreUsable = coreOk && readiness.ready !== false;
  let authOk = false;
  let authError = null;
  let accounts = [];
  let agentInfo = null;
  if (coreOk) {
    try {
      const { json } = await adminApi(config, '/api/accounts');
      accounts = Array.isArray(json.accounts) ? json.accounts : [];
      authOk = true;
    } catch (error) {
      authError = error.message;
    }
    try {
      const { json } = await adminApi(config, '/api/agent/tools');
      agentInfo = {
        enabled: Boolean(json.enabled),
        provider: json.provider?.name || null,
        model: json.provider?.model || null,
        toolCount: Array.isArray(json.tools) ? json.tools.length : 0,
      };
    } catch {
      // Agent 接口不可用或鉴权失败时忽略；鉴权错误已在上面展示
    }
  }
  const safeAccounts = accounts.map((account) => ({
    id: account.id,
    name: account.name || null,
    nickname: account.nickname || null,
    adapter: account.adapter || null,
    status: account.status || null,
    connected: Boolean(account.connected),
    online: account.status === 'online' && Boolean(account.connected),
    wxid: account.wxid || null,
  }));
  const primary = safeAccounts.find((account) => account.online) || safeAccounts.find((account) => account.adapter === 'native-api') || safeAccounts[0] || null;
  const onebot = remoteOnebotInfo(config);
  const ok = Boolean(coreUsable && authOk && primary?.online);
  const result = {
    version: CLI_VERSION,
    mode: 'remote',
    ok,
    core: { ok: coreOk, ready: readiness.ready, checks: readiness.checks, url: config.core.url },
    auth: { ok: authOk, error: authError },
    accounts: safeAccounts,
    account: primary,
    native: { ok: primary?.online || false, online: primary?.online || false, url: null },
    nativeApi: { ok: primary?.connected || false, url: null },
    onebot,
    agent: agentInfo,
  };
  if (flags.json) {
    out(JSON.stringify(result, null, 2));
    return ok ? 0 : 1;
  }
  out(`wx-bridge CLI ${CLI_VERSION} · 远程核心`);
  out(`核心服务   ${coreOk ? `${coreUsable ? '在线' : '未就绪'}  ${config.core.url}` : `离线  ${config.core.url}`}`);
  out(`管理鉴权   ${authOk ? '正常' : `失败${authError ? `：${authError}` : ''}`}`);
  out(`微信账号   ${primary ? `${primary.online ? '在线' : primary.status || '离线'}  ${primary.nickname || primary.name || primary.id}${primary.wxid ? ` (${primary.wxid})` : ''}` : '未接入'}`);
  if (onebot.enabled) out(`OneBot     HTTP ${onebot.httpApi}  WS ${onebot.forwardWs}`);
  if (agentInfo) {
    out(
      `Agent      ${agentInfo.enabled ? '已启用' : '未启用'}` +
        `${agentInfo.provider ? `  ${agentInfo.provider}${agentInfo.model ? ` / ${agentInfo.model}` : ''}` : ''}` +
        `  ${agentInfo.toolCount} 个工具`,
    );
  }
  if (!coreOk) out('提示：检查 WX_BRIDGE_CORE_URL、服务器反向代理/防火墙与核心服务状态。');
  else if (!coreUsable) out('提示：远程核心已存活但未就绪（数据库或发送调度器异常），请检查核心日志。');
  else if (!authOk) out('提示：远程模式必须设置 WX_BRIDGE_ADMIN_TOKEN（不会回退读取本地 admin.token）。');
  else if (!primary?.online) out('提示：远程核心尚无在线微信账号，请在服务器侧完成登录/启动。');
  return ok ? 0 : 1;
}

async function qrLogin(config, flags) {
  const loginDir = config.login.dir;
  fs.mkdirSync(loginDir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(loginDir)) {
    if (/^qr.*\.png$/i.test(name)) {
      try {
        fs.unlinkSync(path.join(loginDir, name));
      } catch {
        // 忽略
      }
    }
  }
  const pagePort = flags['page-port'] ? Number(flags['page-port']) : config.login.port;
  const page = await startLoginPage({
    host: config.login.host,
    port: pagePort,
    loginDir,
    getStatus: () => getAuthStatus(config),
  });
  out('');
  out('需要手机微信扫码登录（统一入口 npm run dev 会自动调用此流程）：');
  out(`  登录页：${page.url}  （本次登录期间可刷新/保存书签，登录结束自动关闭）`);
  out(`  二维码图片：${path.join(loginDir, 'qr.png')}（失效后自动刷新为 qr-1.png 等）`);
  out('登录成功后设备信任保存在服务器；运行期间保持登录，正常关闭后下次启动需重新扫码。');
  out('');
  const timeoutSeconds = Math.min(900, Math.max(30, Number(flags.timeout || 900)));
  const child = spawn(
    config.wxBin,
    wxArgs(config, [
      'auth',
      'login',
      '--strategy',
      'qr',
      '--force-qr',
      '--qr-refresh',
      'auto',
      '--max-refreshes',
      '3',
      '--timeout',
      String(timeoutSeconds),
      '--qr-output',
      path.join(loginDir, 'qr.png'),
    ]),
    { stdio: ['ignore', 'pipe', 'pipe'], env: process.env },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    try {
      child.kill('SIGINT');
    } catch {
      // 忽略
    }
  };
  process.once('SIGINT', onSigint);
  try {
    const result = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(
        () => {
          try {
            child.kill('SIGTERM');
          } catch {
            // 忽略
          }
          finish({ timeout: true });
        },
        (timeoutSeconds + 15) * 1000,
      );
      child.on('error', (error) => finish({ code: null, error }));
      child.on('close', (code) => finish({ code }));
    });
    if (interrupted) throw new Error('已取消扫码登录');
    if (result.timeout) throw new Error('扫码登录超时');
    if (result.error) throw new Error(`无法启动 wx auth login：${result.error.message}`);
    if (result.code !== 0) {
      const detail = (stderr || stdout || '').trim().slice(-500);
      throw new Error(`扫码登录未成功（exit ${result.code}）${detail ? `：${detail}` : ''}`);
    }
  } finally {
    process.off('SIGINT', onSigint);
    await page.close();
  }
  const status = await waitForAuth(config, 20000);
  if (!status) throw new Error('扫码流程已结束，但 wx-bridge 原生内核 账号仍未在线');
  return status;
}

async function cmdLogin(config, flags) {
  const started = [];
  const track = (result, pidFile, label) => {
    if (result.started) started.push({ pidFile, label });
  };
  try {
    track(await ensureAgent(config), config.agent.pidFile, '原生协议 daemon');
    await ensureAgentSlot(config);
    let status = await getAuthStatus(config);
    // 原生 daemon 启动后会先处于 reconnecting 并异步恢复保存的 profile/设备信任；
    // 必须先给它一个短暂窗口，否则会过早触发 saved-device(no_usable_saved_trust) 并误弹扫码。
    if (!isOnlineStatus(status) && !flags['force-qr'] && !flags['no-saved']) {
      status = (await waitForAuth(config, 6000)) || status;
    }
    if (!isOnlineStatus(status) && !flags['force-qr'] && !flags['no-saved']) {
      out('尝试恢复已保存的设备登录状态…');
      const result = await wxJson(config, ['auth', 'login', '--strategy', 'saved-device', '--no-qr', '--timeout', '45'], {
        timeoutMs: 55_000,
      });
      if (result.code === 0) status = await waitForAuth(config, 15000);
    }
    if (!isOnlineStatus(status)) {
      status = await qrLogin(config, flags);
    }
    out(`微信已在线：${status.ownUsername || '(已认证)'}`);
    track(await ensureNativeApi(config), config.nativeApi.pidFile, 'Native API');
    track(await ensureCore(config), config.core.pidFile, '核心');
    const account = await ensureBridgeAccount(config);
    out('');
    out('登录完成：');
    out(`  wx-bridge 核心：${config.core.url}`);
    out(`  微信账号：${accountDisplayName(account)}${account.wxid ? ` (${account.wxid})` : ''}`);
    out(`  Native API：${config.nativeApi.url}`);
    out(`  登录状态已保存在：${config.agent.dataDir}（运行期间复用；正常 down 后会清除，下次需重新扫码）`);
    return 0;
  } catch (error) {
    if (started.length > 0) {
      const rolled = await rollbackStarted(started);
      const summary = rolled.map((item) => `${item.label}:${item.stopped ? '已停止' : item.stale ? '已退出' : '未停止'}`).join('，');
      throw new Error(`${error.message}\n启动失败，已回滚本次新启动的服务：${summary}`);
    }
    throw error;
  }
}

async function cmdUp(config) {
  const started = [];
  const track = (result, pidFile, label) => {
    if (result.started) started.push({ pidFile, label });
  };
  try {
    const agentStart = await ensureAgent(config);
    track(agentStart, config.agent.pidFile, '原生协议 daemon');
    await ensureAgentSlot(config);
    let status = await getAuthStatus(config);
    if (!isOnlineStatus(status)) {
      // wx-bridge 原生内核 daemon 启动后会异步恢复已保存设备会话；给它一个短暂窗口。
      status = await waitForAuth(config, 15000);
      if (!status) status = await getAuthStatus(config);
    }
    track(await ensureNativeApi(config), config.nativeApi.pidFile, 'Native API');
    track(await ensureCore(config), config.core.pidFile, '核心');
    let account = null;
    if (isOnlineStatus(status)) {
      account = await ensureBridgeAccount(config);
    } else {
      out('微信当前未登录：请运行 `npm run dev` 完成扫码（保存的登录态失效时才会需要扫码）。');
    }
    out('');
    printStatus({
      coreOk: await pingCore(config),
      agentOk: await pingAgent(config),
      online: isOnlineStatus(status),
      status,
      nativeApiOk: (await nativeApiHealth(config)).ok,
      account,
    });
    return isOnlineStatus(status) ? 0 : 1;
  } catch (error) {
    if (started.length > 0) {
      const rolled = await rollbackStarted(started);
      const summary = rolled.map((item) => `${item.label}:${item.stopped ? '已停止' : item.stale ? '已退出' : '未停止'}`).join('，');
      throw new Error(`${error.message}\n启动失败，已回滚本次新启动的服务：${summary}`);
    }
    throw error;
  }
}

function superviseInterval(flags) {
  const raw = flags.interval ?? process.env.WX_BRIDGE_SUPERVISE_INTERVAL_MS ?? 5000;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 200 || value > 600000) {
    throw new Error('serve 巡检间隔必须是 200-600000 毫秒（--interval 或 WX_BRIDGE_SUPERVISE_INTERVAL_MS）');
  }
  return Math.floor(value);
}

async function cmdServe(config, flags = {}) {
  const intervalMs = superviseInterval(flags);
  const started = [];
  const track = (result, pidFile, label) => {
    if (result.started) started.push({ pidFile, label });
  };
  try {
    track(await ensureAgent(config), config.agent.pidFile, '原生协议 daemon');
    await ensureAgentSlot(config);
    let status = await getAuthStatus(config);
    if (!isOnlineStatus(status)) status = await waitForAuth(config, 15000);
    if (!isOnlineStatus(status)) {
      throw new Error('微信未登录或已离线：wx-bridge serve 需要已保存的登录态，请先运行 `wx-bridge login` 完成扫码');
    }
    track(await ensureNativeApi(config), config.nativeApi.pidFile, 'Native API');
    track(await ensureCore(config), config.core.pidFile, '核心');
    await ensureBridgeAccount(config);
  } catch (error) {
    if (started.length > 0) {
      const rolled = await rollbackStarted(started);
      const summary = rolled.map((item) => `${item.label}:${item.stopped ? '已停止' : item.stale ? '已退出' : '未停止'}`).join('，');
      throw new Error(`${error.message}\n启动失败，已回滚本次新启动的服务：${summary}`);
    }
    throw error;
  }

  const restart = (pidFile, label, ensure) => async () => {
    // 探测失败后先清理失活/僵死实例，再让 ensure 重新拉起。
    await stopService(pidFile, label).catch(() => undefined);
    return ensure(config);
  };
  const supervisor = new StackSupervisor({
    ensure: {
      agent: restart(config.agent.pidFile, '原生协议 daemon', ensureAgent),
      nativeApi: restart(config.nativeApi.pidFile, 'Native API', ensureNativeApi),
      core: restart(config.core.pidFile, '核心', ensureCore),
    },
    probe: async () => {
      const [agent, nativeApi, core] = await Promise.all([
        pingAgent(config),
        nativeApiHealth(config).then((result) => result.ok),
        pingCore(config),
      ]);
      return { agent, nativeApi, core };
    },
    // serve 长期运行时轮转已打开的日志（copytruncate）；不适合 rename，否则子进程继续写 .1。
    rotateLogs: () => {
      for (const file of [config.agent.logFile, config.nativeApi.logFile, config.core.logFile]) {
        rotateActiveLogFile(file);
      }
    },
    intervalMs,
    log: (line) => out(line),
  });
  out(`wx-bridge serve 前台守护中：每 ${intervalMs}ms 巡检，异常退出自动重启单层服务（Ctrl+C / SIGTERM 停止全部）。`);
  let settle;
  const done = new Promise((resolve) => {
    settle = resolve;
  });
  let stopping = false;
  const loop = supervisor.run();
  const loopSettled = loop.then(() => null, (error) => error);
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    supervisor.stop();
    out(`\n收到 ${signal}，正在停止全部服务…`);
    // 先等当前 tick/ensure 收尾，避免 stopAll 之后又被守护循环重新拉起。
    const loopError = await loopSettled;
    try {
      const { logout, results } = await stopAllGracefully(config);
      out(describeLogout(logout));
      out(results.map((item) => `${item.label}:${item.stopped ? '已停止' : item.stale ? '已退出' : '未运行'}`).join('，'));
      settle(loopError ? 1 : 0);
    } catch (error) {
      out(`停止服务失败：${error.message}`);
      settle(1);
    }
  };
  const onSigint = () => void shutdown('SIGINT');
  const onSigterm = () => void shutdown('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  void loopSettled.then((error) => {
    if (error) {
      out(`守护循环异常退出：${error.message}`);
      void shutdown('ERROR');
    }
  });
  try {
    return await done;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}

async function cmdStatus(config, flags = {}) {
  if (isRemoteCore(config)) return cmdRemoteStatus(config, flags);
  const coreOk = await pingCore(config);
  const readiness = coreOk ? await pingReady(config) : { supported: false, ready: false, checks: null };
  const coreUsable = coreOk && readiness.ready !== false;
  const agentOk = await pingAgent(config);
  let status = null;
  let online = false;
  if (agentOk) {
    try {
      status = await getAuthStatus(config);
      online = isOnlineStatus(status);
    } catch {
      // 未登录或账号槽位尚未创建
    }
  }
  const nativeApiOk = (await nativeApiHealth(config)).ok;
  const account = await findBridgeAccount(config);
  const accountOk = Boolean(account && account.status === 'online' && account.connected);
  const onebotEnabled = config.onebot?.enabled !== false;
  const onebot = onebotEnabled
    ? {
        enabled: true,
        httpApi: `${config.core.url}/onebot/v11`,
        forwardWs: `${config.core.url.replace(/^http/i, 'ws')}/onebot/v11/ws`,
        reverseWs: process.env.WX_BRIDGE_ONEBOT_REVERSE_WS !== undefined
          ? process.env.WX_BRIDGE_ONEBOT_REVERSE_WS.split(',').map((item) => item.trim()).filter(Boolean)
          : (config.onebot?.reverseWs || []),
      }
    : { enabled: false };
  let agentInfo = null;
  if (coreOk) {
    try {
      const { json } = await adminApi(config, '/api/agent/tools');
      agentInfo = {
        enabled: Boolean(json.enabled),
        provider: json.provider?.name || null,
        model: json.provider?.model || null,
        toolCount: Array.isArray(json.tools) ? json.tools.length : 0,
      };
    } catch {
      // 旧版核心没有 agent 接口时忽略
    }
  }
  const result = {
    version: CLI_VERSION,
    mode: 'local',
    ok: Boolean(coreUsable && agentOk && online && nativeApiOk && accountOk),
    core: { ok: coreOk, ready: readiness.ready, checks: readiness.checks, url: config.core.url, host: config.core.host, port: config.core.port },
    native: {
      ok: agentOk,
      online,
      authenticated: Boolean(status?.authenticated),
      connection: status?.connection || null,
      username: status?.ownUsername || null,
      url: config.agent.url,
    },
    nativeApi: { ok: nativeApiOk, url: config.nativeApi.url },
    account: account
      ? { id: account.id, name: account.name || null, nickname: account.nickname || null, status: account.status || null, connected: Boolean(account.connected), online: accountOk, wxid: account.wxid || null }
      : null,
    onebot,
    agent: agentInfo,
  };
  if (flags.json) {
    out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  printStatus({ coreOk, agentOk, online, status, nativeApiOk, account });
  if (onebotEnabled) {
    out(`OneBot     HTTP ${onebot.httpApi}  WS ${onebot.forwardWs}`);
  }
  if (agentInfo) {
    out(
      `Agent      ${agentInfo.enabled ? '已启用' : '未启用'}` +
        `${agentInfo.provider ? `  ${agentInfo.provider}${agentInfo.model ? ` / ${agentInfo.model}` : ''}` : ''}` +
        `  ${agentInfo.toolCount} 个工具`,
    );
  }
  if (!coreUsable && coreOk) {
    out(`核心未就绪：${readiness.checks ? `database=${readiness.checks.database === true} scheduler=${readiness.checks.scheduler === true}` : '调度器或数据库不可用'}；请检查核心日志。`);
    return 1;
  }
  if (!coreOk || !agentOk || !online || !nativeApiOk) {
    out('提示：在仓库根目录运行 `npm run dev` 启动统一全栈（运行中的会话会直接复用；正常关闭后需重新扫码）。');
    return 1;
  }
  return accountOk ? 0 : 1;
}

async function cmdDoctor(config, flags) {
  const result = await runDoctor(config);
  if (flags.json) {
    out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  out(`wx-bridge doctor ${result.version}`);
  for (const check of result.checks) {
    const tag = check.status === 'pass' ? '通过' : check.status === 'warn' ? '警告' : '失败';
    out(`[${tag}] ${check.label}：${check.detail}`);
  }
  out('');
  out(`结果：${result.summary.pass} 通过 · ${result.summary.warn} 警告 · ${result.summary.fail} 失败`);
  if (!result.ok) out('根据失败项修复后重新运行 wx-bridge doctor。');
  return result.ok ? 0 : 1;
}

async function cmdSystemd(_config, flags) {
  const unit = renderSystemdUnit({
    ...(flags.name !== undefined && flags.name !== true ? { name: String(flags.name) } : {}),
    ...(flags.user !== undefined && flags.user !== true ? { user: String(flags.user) } : {}),
    ...(flags.node !== undefined && flags.node !== true ? { node: String(flags.node) } : {}),
    ...(flags['env-file'] !== undefined && flags['env-file'] !== true ? { envFile: String(flags['env-file']) } : {}),
    ...(flags.mode !== undefined && flags.mode !== true ? { mode: String(flags.mode) } : {}),
  });
  let outputPath = null;
  if (flags.output !== undefined && flags.output !== true) {
    outputPath = path.resolve(String(flags.output));
    if (fs.existsSync(outputPath) && flags.force !== true) {
      throw new Error(`目标文件已存在：${outputPath}（加 --force 覆盖）`);
    }
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, unit.content, { mode: 0o644 });
  }
  if (flags.json) {
    out(JSON.stringify({ ...unit, ...(outputPath ? { output: outputPath } : {}) }, null, 2));
    return 0;
  }
  if (outputPath) {
    out(`已生成 systemd 单元：${outputPath}`);
    out(`安装示例：sudo install -m 644 ${outputPath} /etc/systemd/system/${unit.unitFile} && sudo systemctl daemon-reload && sudo systemctl enable --now ${unit.name}`);
    return 0;
  }
  out(unit.content);
  return 0;
}

async function cmdOnebot(config, flags) {
  const remote = isRemoteCore(config);
  const enabled = config.onebot?.enabled !== false;
  const base = config.core.url.replace(/\/+$/, '');
  const wsBase = base.replace(/^http/i, 'ws');
  const tokenFile = remote ? null : (config.onebot?.tokenFile || path.join(path.dirname(config.core.adminTokenFile), 'onebot.token'));
  const token = process.env.WX_BRIDGE_ONEBOT_TOKEN || (!remote && tokenFile && fs.existsSync(tokenFile) ? readSecret(tokenFile) : '');
  const reverseWs = process.env.WX_BRIDGE_ONEBOT_REVERSE_WS !== undefined
    ? process.env.WX_BRIDGE_ONEBOT_REVERSE_WS.split(',').map((item) => item.trim()).filter(Boolean)
    : (config.onebot?.reverseWs || []);
  const info = {
    enabled,
    mode: remote ? 'remote' : 'local',
    httpApi: `${base}/onebot/v11`,
    forwardWs: `${wsBase}/onebot/v11/ws`,
    reverseWs,
    tokenFile,
    ...(flags['show-token'] || flags.json ? { accessToken: token } : {}),
  };
  if (flags.json) {
    out(JSON.stringify(info, null, 2));
    return 0;
  }
  out(`OneBot v11   ${enabled ? '已启用' : '已禁用'}`);
  out(`HTTP API     ${info.httpApi}  （也支持 POST /<action>）`);
  out(`正向 WS      ${info.forwardWs}`);
  out(`反向 WS      ${reverseWs.length ? reverseWs.join(', ') : '未配置（WX_BRIDGE_ONEBOT_REVERSE_WS）'}`);
  out(remote ? 'Access Token  远程模式不读取本地令牌文件；可设置 WX_BRIDGE_ONEBOT_TOKEN' : `Access Token 文件  ${tokenFile}`);
  if (flags['show-token'] && token) out(`Access Token  ${token}`);
  else out('Access Token  已隐藏（加 --show-token 或 --json 显示）');
  return 0;
}

async function cmdDown(config) {
  const { logout, results } = await stopAllGracefully(config);
  out(describeLogout(logout));
  for (const result of results) {
    out(`${result.label}：${result.stopped ? '已停止' : result.stale ? '进程已不存在（已清理 pid）' : '未运行'}`);
  }
  return 0;
}

function describeLogout(logout) {
  if (!logout?.attempted) return '微信登录：原生协议 daemon 未运行，跳过退出登录';
  const remote = logout.remoteOutcome === 'confirmed'
    ? '已通知微信退出登录'
    : logout.remoteOutcome === 'not_attempted'
      ? (logout.logoutState === 'succeeded' ? '当前未登录，已完成本地退出' : '未发送退出请求')
      : logout.remoteOutcome === 'failed'
        ? '微信拒绝了退出请求'
        : logout.remoteOutcome === 'unknown'
          ? '退出请求结果未知'
          : `退出请求未完成${logout.logoutError ? `（${logout.logoutError}）` : ''}`;
  const local = logout.forgot
    ? '本地登录态已清除，下次启动需重新扫码登录'
    : `本地登录态清除失败${logout.forgetError ? `：${logout.forgetError}` : ''}`;
  return `微信登录：${remote}；${local}`;
}

async function cmdSend(config, positionals, flags) {
  const to = positionals[1];
  const imageFlag = flags.image !== undefined && flags.image !== true ? String(flags.image) : null;
  const fileFlag = flags.file !== undefined && flags.file !== true ? String(flags.file) : null;
  const voiceFlag = flags.voice !== undefined && flags.voice !== true ? String(flags.voice) : null;
  const videoFlag = flags.video !== undefined && flags.video !== true ? String(flags.video) : null;
  const mediaFlags = [imageFlag, fileFlag, voiceFlag, videoFlag].filter(Boolean);
  if (mediaFlags.length > 1) throw new Error('一次只能发送一个媒体文件（--image / --file / --voice / --video 不能同时使用）');
  let text = flags.text !== undefined && flags.text !== true ? String(flags.text) : positionals.slice(2).join(' ');
  const kind = imageFlag ? 'image' : fileFlag ? 'file' : voiceFlag ? 'voice' : videoFlag ? 'video' : 'text';
  if (!to || (kind === 'text' && !text.trim())) {
    throw new Error('用法：wx-bridge send <conversationId> <文本> [--no-wait] [--timeout 30] [--idempotency-key KEY]\n      wx-bridge send <conversationId> --image <图片路径> [--text 说明]\n      wx-bridge send <conversationId> --file <文件路径> [--text 说明]\n      wx-bridge send <conversationId> --voice <语音路径> [--text 说明]\n      wx-bridge send <conversationId> --video <视频路径> [--text 说明]');
  }
  await requireCoreReachable(config);
  const account = await findBridgeAccount(config);
  if (!account) throw new Error(isRemoteCore(config) ? '远程核心没有找到已接入的微信账号，请在服务器侧完成登录/启动。' : '没有找到已接入的微信账号，请先在仓库根目录运行 `npm run dev`。');
  const idempotencyKey =
    flags['idempotency-key'] && flags['idempotency-key'] !== true
      ? String(flags['idempotency-key'])
      : `cli_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const body = { accountId: account.id, conversationId: to, text };
  if (kind !== 'text') {
    const rawMediaPath = imageFlag || fileFlag || voiceFlag || videoFlag;
    const sourcePath = path.resolve(rawMediaPath);
    if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
      throw new Error(`媒体文件不存在或不是普通文件：${sourcePath}`);
    }
    body.kind = kind;
    if (isRemoteCore(config)) {
      // 远程核心没有共享文件系统：走管理 API 的 Base64 上传，由服务端重新校验类型/大小并写入 media/uploads。
      const upload = await adminApi(config, '/api/media', {
        method: 'POST',
        body: {
          fileName: path.basename(sourcePath),
          kind,
          contentBase64: fs.readFileSync(sourcePath).toString('base64'),
        },
        timeoutMs: 120_000,
      });
      if (!upload.json?.media?.mediaPath) throw new Error('远程媒体上传未返回 mediaPath');
      body.mediaPath = upload.json.media.mediaPath;
    } else {
      // 核心只接受 Agent 工作目录/媒体目录内的文件；CLI 把用户文件复制进私有媒体目录后入队
      const mediaDir = path.join(config.core.dataDir, 'media');
      fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
      const safeName = path.basename(sourcePath).replace(/[^A-Za-z0-9._-]/g, '_').slice(-80) || kind;
      const mediaPath = path.join(mediaDir, `cli_${Date.now()}_${safeName}`);
      fs.copyFileSync(sourcePath, mediaPath);
      try {
        fs.chmodSync(mediaPath, 0o600);
      } catch {
        // 部分文件系统不支持 chmod
      }
      body.mediaPath = mediaPath;
    }
    if (!text.trim()) delete body.text;
  }
  const created = await adminApi(config, '/api/v1/messages', {
    method: 'POST',
    body,
    headers: { 'idempotency-key': idempotencyKey },
    timeoutMs: 10000,
  });
  let item = created.json.outbox;
  if (!flags.json) out(`已入队：${item.id}（${item.status}）`);
  if (flags['no-wait']) {
    if (flags.json) out(JSON.stringify({ outbox: item }, null, 2));
    return 0;
  }
  const waitSeconds = Math.max(1, Number(flags.timeout || 30));
  const terminal = new Set(['sent', 'failed', 'cancelled', 'blocked', 'expired']);
  const deadline = Date.now() + waitSeconds * 1000;
  while (Date.now() < deadline && !terminal.has(item.status)) {
    await sleep(400);
    const latest = await adminApi(config, `/api/v1/outbox/${encodeURIComponent(item.id)}`);
    item = latest.json.outbox;
  }
  if (flags.json) {
    out(JSON.stringify({ outbox: item }, null, 2));
  } else {
    out(
      `状态：${item.status}` +
        (item.reason ? ` · ${item.reason}` : '') +
        (item.lastError ? ` · ${item.lastError}` : '') +
        (item.attempts !== undefined ? ` · attempts=${item.attempts}` : ''),
    );
  }
  if (item.status === 'sent') return 0;
  return item.status === 'pending' || item.status === 'sending' ? 0 : 1;
}

async function cmdMessages(config, flags) {
  await requireCoreReachable(config);
  const query = new URLSearchParams();
  query.set('limit', String(Math.min(300, Math.max(1, Number(flags.limit || 20)))));
  if (flags.to && flags.to !== true) query.set('conversationId', String(flags.to));
  const { json } = await adminApi(config, `/api/v1/messages?${query.toString()}`);
  const messages = json?.messages || [];
  if (flags.json) {
    out(JSON.stringify(messages, null, 2));
    return 0;
  }
  if (messages.length === 0) {
    out('没有消息');
    return 0;
  }
  for (const message of [...messages].reverse()) {
    out(formatMessageLine(message));
  }
  return 0;
}

async function cmdUsers(config, positionals, flags) {
  await requireCoreReachable(config);
  const action = positionals[1] || 'list';
  const wxid = positionals[2];
  if (action === 'list') {
    const query = new URLSearchParams();
    query.set('limit', String(Math.min(500, Math.max(1, Number(flags.limit || 100)))));
    if (flags.search && flags.search !== true) query.set('search', String(flags.search));
    if (flags['no-self']) query.set('includeSelf', '0');
    const { json } = await adminApi(config, `/api/users?${query.toString()}`);
    const users = json?.users || [];
    if (flags.json) {
      out(JSON.stringify(users, null, 2));
      return 0;
    }
    for (const user of users) out(formatUserLine(user));
    if (users.length === 0) out('暂无用户记录（收到或发送消息后自动建立 wxid 用户目录）');
    return 0;
  }
  if (action === 'profile') {
    if (!wxid) throw new Error('用法：wx-bridge users profile <wxid> [--json]');
    const { json } = await adminApi(config, `/api/users/${encodeURIComponent(wxid)}/profile`);
    const profile = json.profile;
    if (flags.json) {
      out(JSON.stringify(profile, null, 2));
      return 0;
    }
    out(`wxid：${profile.wxid}`);
    out(`昵称：${profile.nickname || '-'}`);
    out(`消息数：${profile.messageCount}`);
    out(`首次出现：${formatTime(profile.firstSeenAt)}`);
    out(`最近消息：${formatTime(profile.lastMessageAt ?? profile.lastSeenAt)}`);
    out(`备注：${profile.note || '-'}`);
    out(`标签：${profile.tags?.length ? profile.tags.join('、') : '-'}`);
    out(`画像属性：${Object.keys(profile.profile || {}).length ? JSON.stringify(profile.profile) : '-'}`);
    out(`记忆：${profile.memories?.length ?? 0} 条`);
    return 0;
  }
  if (action === 'set') {
    if (!wxid) throw new Error('用法：wx-bridge users set <wxid> [--note <备注>] [--tags a,b] [--profile <JSON>]');
    const body = {};
    if (flags.note !== undefined && flags.note !== true) body.note = String(flags.note);
    if (flags.tags !== undefined && flags.tags !== true) {
      body.tags = String(flags.tags).split(',').map((tag) => tag.trim()).filter(Boolean);
    }
    if (flags.profile !== undefined && flags.profile !== true) {
      try {
        body.profile = JSON.parse(String(flags.profile));
      } catch {
        throw new Error('--profile 必须是合法 JSON 对象');
      }
    }
    if (Object.keys(body).length === 0) throw new Error('至少提供 --note、--tags 或 --profile 之一');
    const { json } = await adminApi(config, `/api/users/${encodeURIComponent(wxid)}/profile`, { method: 'PATCH', body });
    out(`已更新用户画像：${wxid}`);
    if (flags.json) out(JSON.stringify(json.profile, null, 2));
    return 0;
  }
  if (action === 'remember') {
    const content = (flags.content !== undefined && flags.content !== true ? String(flags.content) : positionals.slice(3).join(' ')).trim();
    if (!wxid || !content) throw new Error('用法：wx-bridge users remember <wxid> [--key key] <内容...>');
    const body = { content, source: 'cli' };
    if (flags.key !== undefined && flags.key !== true) body.key = String(flags.key);
    const { json } = await adminApi(config, `/api/users/${encodeURIComponent(wxid)}/memories`, { method: 'POST', body });
    out(`已保存记忆：${json.memory.id}${json.memory.key ? `（${json.memory.key}）` : ''}`);
    if (flags.json) out(JSON.stringify(json.memory, null, 2));
    return 0;
  }
  if (action === 'memories') {
    if (!wxid) throw new Error('用法：wx-bridge users memories <wxid> [--limit 100] [--search <文本>] [--json]');
    const query = new URLSearchParams();
    query.set('limit', String(Math.min(500, Math.max(1, Number(flags.limit || 100)))));
    if (flags.search && flags.search !== true) query.set('query', String(flags.search));
    const { json } = await adminApi(config, `/api/users/${encodeURIComponent(wxid)}/memories?${query.toString()}`);
    const memories = json.memories || [];
    if (flags.json) {
      out(JSON.stringify(memories, null, 2));
      return 0;
    }
    for (const memory of memories) {
      out(`${memory.id}${memory.key ? ` [${memory.key}]` : ''}  ${truncate(memory.content, 200)}  source=${memory.source}  updated=${formatTime(memory.updatedAt)}`);
    }
    if (memories.length === 0) out('没有找到记忆');
    return 0;
  }
  if (action === 'forget') {
    const idOrKey = positionals[3];
    if (!wxid || !idOrKey) throw new Error('用法：wx-bridge users forget <wxid> <记忆ID或key>');
    await adminApi(config, `/api/users/${encodeURIComponent(wxid)}/memories/${encodeURIComponent(idOrKey)}`, { method: 'DELETE' });
    out(`已删除记忆：${wxid} / ${idOrKey}`);
    return 0;
  }
  throw new Error(`未知 users 子命令：${action}（可用 list / profile / set / remember / memories / forget）`);
}

async function cmdDb(config, positionals) {
  const action = positionals[1] || 'info';
  const file = path.join(config.core.dataDir, 'wx-bridge.sqlite');
  if (action === 'path') {
    out(file);
    return 0;
  }
  if (action !== 'info') throw new Error('用法：wx-bridge db [path|info]');
  if (!fs.existsSync(file)) throw new Error(`数据库不存在：${file}（请先运行 npm run dev）`);
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    db = new DatabaseSync(file);
  }
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    out(`SQLite 数据库：${file}`);
    out(`schema_version：${version}`);
    for (const table of ['accounts', 'users', 'contacts', 'messages', 'rules', 'outbox', 'api_tokens', 'webhooks', 'risk_events']) {
      try {
        const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
        out(`${table}：${row?.c ?? 0}`);
      } catch {
        // 旧库可能还没有新表；忽略
      }
    }
  } finally {
    try {
      db.close();
    } catch {
      // 忽略
    }
  }
  return 0;
}

async function cmdChats(config, flags) {
  const result = await wxJson(config, ['chats', 'list', '--limit', String(Math.min(300, Math.max(1, Number(flags.limit || 100))))], {
    timeoutMs: 15000,
  });
  if (result.code !== 0 || !result.json) {
    throw new Error(`查询会话失败：${(result.stderr || result.stdout || '').trim().slice(-400)}`);
  }
  const items = result.json.items || [];
  if (flags.json) {
    out(JSON.stringify(items, null, 2));
    return 0;
  }
  for (const item of items) {
    const last = item.lastMessage?.text ? `  | ${truncate(item.lastMessage.text, 80)}` : '';
    out(`${item.id}  [${item.kind || 'chat'}]  ${item.displayName || item.name || item.id}${last}`);
  }
  if (items.length === 0) out('暂无会话（收到或发送第一条消息后会出现）');
  return 0;
}

async function cmdAgent(config, positionals, flags) {
  const action = positionals[1] || 'status';
  await requireCoreReachable(config);
  if (action === 'status' || action === 'tools') {
    const { json } = await adminApi(config, '/api/agent/tools');
    if (flags.json) {
      out(JSON.stringify(json, null, 2));
      return 0;
    }
    out(`Agent  ${json.enabled ? '已启用' : '未启用'}  provider=${json.provider?.name || '-'}${json.provider?.model ? ` / ${json.provider.model}` : ''}`);
    if (json.provider?.baseUrl) out(`Base URL  ${json.provider.baseUrl}`);
    const tools = json.tools || [];
    if (action === 'tools') {
      for (const tool of tools) out(`${tool.name}  [${tool.source}]  ${truncate(tool.description, 140)}`);
    } else {
      out(`工具（${tools.length}）：${tools.map((tool) => tool.name).join(', ')}`);
    }
    if (!json.enabled) out('启用方式：设置 WX_BRIDGE_AGENT_API_KEY 后重启核心（或 WX_BRIDGE_AGENT_PROVIDER=mock 用于本地测试）。');
    return 0;
  }
  if (action === 'chat') {
    const conversationId = positionals[2];
    const text = (flags.text !== undefined && flags.text !== true ? String(flags.text) : positionals.slice(3).join(' ')).trim();
    if (!conversationId || !text) {
      throw new Error('用法：wx-bridge agent chat <会话ID> <文本...> [--send] [--sender wxid] [--name 昵称] [--account ID] [--timeout 180] [--json]');
    }
    const body = { conversationId, text, deliver: flags.send === true };
    if (flags.sender && flags.sender !== true) body.senderId = String(flags.sender);
    if (flags.name && flags.name !== true) body.senderName = String(flags.name);
    if (flags.account && flags.account !== true) body.accountId = String(flags.account);
    const timeoutSec = Math.min(900, Math.max(5, Number(flags.timeout || 180)));
    const { json } = await adminApi(config, '/api/agent/chat', { method: 'POST', body, timeoutMs: timeoutSec * 1000 });
    const result = json?.result ?? json;
    if (flags.json) {
      out(JSON.stringify(result, null, 2));
      return 0;
    }
    out(result.reply || '');
    out(
      `runId=${result.runId}  sessionId=${result.sessionId}  steps=${result.steps}` +
        `${result.outboxId ? `  outbox=${result.outboxId}` : ''}` +
        `${result.deliveryError ? `  delivery_error=${result.deliveryError}` : ''}`,
    );
    for (const call of result.toolCalls || []) {
      out(`tool ${call.ok ? 'ok' : 'failed'}  ${call.name}  ${truncate(call.output, 160)}`);
    }
    return 0;
  }
  if (action === 'sessions') {
    const query = new URLSearchParams();
    if (flags.account && flags.account !== true) query.set('accountId', String(flags.account));
    query.set('limit', String(Math.min(200, Math.max(1, Number(flags.limit || 50)))));
    const { json } = await adminApi(config, `/api/agent/sessions?${query.toString()}`);
    const sessions = json.sessions || [];
    if (flags.json) {
      out(JSON.stringify(sessions, null, 2));
      return 0;
    }
    for (const session of sessions) {
      out(
        `${session.id}  ${session.accountId}  ${session.conversationId} [${session.conversationType}]` +
          `  messages=${session.messageCount}  last=${formatTime(session.lastMessageAt)}`,
      );
    }
    if (sessions.length === 0) out('暂无 Agent 会话');
    return 0;
  }
  if (action === 'history') {
    const sessionId = positionals[2];
    if (!sessionId) throw new Error('用法：wx-bridge agent history <sessionId> [--limit 100] [--json]');
    const limit = Math.min(500, Math.max(1, Number(flags.limit || 100)));
    const { json } = await adminApi(config, `/api/agent/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}`);
    const messages = json.messages || [];
    if (flags.json) {
      out(JSON.stringify(messages, null, 2));
      return 0;
    }
    for (const message of messages) {
      if (message.role === 'assistant' && message.toolCalls?.length) {
        out(`[assistant] ${message.content || ''}  → tool ${message.toolCalls.map((call) => call.function?.name).join(', ')}`);
      } else if (message.role === 'tool') {
        out(`[tool ${message.name || ''}] ${truncate(message.content, 400)}`);
      } else {
        out(`[${message.role}] ${truncate(message.content, 400)}`);
      }
    }
    if (messages.length === 0) out('该会话暂无消息');
    return 0;
  }
  if (action === 'reset') {
    const sessionId = positionals[2];
    if (!sessionId) throw new Error('用法：wx-bridge agent reset <sessionId>');
    await adminApi(config, `/api/agent/sessions/${encodeURIComponent(sessionId)}/reset`, { method: 'POST', body: {} });
    out(`已重置 Agent 会话：${sessionId}`);
    return 0;
  }
  if (action === 'run') {
    const runId = positionals[2];
    if (!runId) throw new Error('用法：wx-bridge agent run <runId>');
    const { json } = await adminApi(config, `/api/agent/runs/${encodeURIComponent(runId)}`);
    if (flags.json) {
      out(JSON.stringify(json.run, null, 2));
      return 0;
    }
    const run = json.run;
    out(`${run.id}  ${run.status}  steps=${run.steps}  conversation=${run.conversationId}`);
    if (run.reply) out(`reply: ${truncate(run.reply, 400)}`);
    if (run.error) out(`error: ${run.error}`);
    if (run.outboxId) out(`outbox: ${run.outboxId}`);
    if (run.deliveryError) out(`delivery_error: ${run.deliveryError}`);
    return 0;
  }
  if (action === 'runs') {
    const query = new URLSearchParams();
    if (flags.account && flags.account !== true) query.set('accountId', String(flags.account));
    if (flags.session && flags.session !== true) query.set('sessionId', String(flags.session));
    query.set('limit', String(Math.min(200, Math.max(1, Number(flags.limit || 30)))));
    const { json } = await adminApi(config, `/api/agent/runs?${query.toString()}`);
    const runs = json.runs || [];
    if (flags.json) {
      out(JSON.stringify(runs, null, 2));
      return 0;
    }
    for (const run of runs) {
      out(`${run.id}  ${run.status}  steps=${run.steps}  ${run.conversationId}  ${formatTime(run.createdAt)}`);
      if (run.error) out(`  error: ${truncate(run.error, 300)}`);
      else if (run.deliveryError) out(`  delivery_error: ${truncate(run.deliveryError, 300)}`);
      else if (run.reply) out(`  reply: ${truncate(run.reply, 300)}`);
      if (run.outboxId) out(`  outbox: ${run.outboxId}`);
    }
    if (runs.length === 0) out('暂无 Agent 运行记录');
    return 0;
  }
  throw new Error(`未知 agent 子命令：${action}（可用 status / tools / chat / sessions / history / reset / run / runs）`);
}

async function cmdRules(config, positionals, flags) {
  await requireCoreReachable(config);
  const action = positionals[1] || 'list';
  if (action === 'list') {
    const { json } = await adminApi(config, '/api/rules');
    const rules = json.rules || [];
    if (flags.json) {
      out(JSON.stringify(rules, null, 2));
      return 0;
    }
    for (const rule of rules) {
      out(
        `${rule.id}  ${rule.enabled ? '启用' : '停用'}  [${rule.scope || 'all'}]  ${rule.matchType}:${rule.pattern || ''}  →  ${truncate(rule.replyText, 120)}  (${rule.name})`,
      );
    }
    if (rules.length === 0) out('还没有自动回复规则；用 `wx-bridge rules add <名称> <关键词> <回复文本>` 创建。');
    return 0;
  }
  if (action === 'add' || action === 'create') {
    const name = positionals[2];
    const pattern = positionals[3];
    const replyText = positionals.slice(4).join(' ') || (flags.reply && flags.reply !== true ? String(flags.reply) : '');
    if (!name || !pattern || !replyText) {
      throw new Error('用法：wx-bridge rules add <名称> <关键词或正则> <回复文本> [--match exact|contains|prefix|regex|any] [--scope all|private|group] [--cooldown 0] [--max-per-day 0]');
    }
    const body = {
      name,
      enabled: true,
      priority: Number(flags.priority ?? 10),
      matchType: flags.match || 'exact',
      pattern,
      scope: flags.scope || 'all',
      replyText,
      cooldownSec: Number(flags.cooldown ?? 0),
      maxPerDay: Number(flags['max-per-day'] ?? 0),
      oncePerConversation: Boolean(flags.once === true || flags.once === 'true'),
    };
    const { json } = await adminApi(config, '/api/rules', { method: 'POST', body });
    out(`已创建规则：${json.rule.id}（${json.rule.name}）`);
    if (flags.json) out(JSON.stringify(json.rule, null, 2));
    return 0;
  }
  if (action === 'remove' || action === 'rm' || action === 'delete') {
    const id = positionals[2];
    if (!id) throw new Error('用法：wx-bridge rules remove <ruleId>');
    await adminApi(config, `/api/rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
    out(`已删除规则：${id}`);
    return 0;
  }
  throw new Error(`未知 rules 子命令：${action}（可用 list / add / remove）`);
}

async function cmdLogs(config, positionals, flags) {
  const services = {
    agent: config.agent.logFile,
    daemon: config.agent.logFile,
    'native-api': config.nativeApi.logFile,
    core: config.core.logFile,
    server: config.core.logFile,
  };
  const name = positionals[1] || 'native-api';
  const file = services[name];
  if (!file) throw new Error(`未知日志服务：${name}（可用 agent / native-api / core）`);
  const lines = Math.min(2000, Math.max(1, Number(flags.lines || 80)));
  if (!fs.existsSync(file)) {
    out('暂无日志文件');
    return 0;
  }
  if (flags.follow) {
    const child = spawn('tail', ['-n', String(lines), '-f', file], { stdio: 'inherit' });
    return await new Promise((resolve) => {
      const stop = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // 忽略
        }
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      child.on('close', (code) => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        resolve(code === 0 ? 0 : 0);
      });
    });
  }
  const tail = readLogTail(file, lines);
  out(tail || '（日志为空）');
  return 0;
}

function printHelp() {
  out(`wx-bridge CLI ${CLI_VERSION} — 原生微信个人机器人桥

统一启动入口：在仓库根目录运行 npm run dev（自动构建 web+server、复用已启动服务或完成登录，并启动原生 daemon、Native API、核心 :8789 与 Vite :6100）；login/up/down/serve 为其底层管理命令。正常 down 会优雅退出微信并清除本地登录态，下次启动需重新扫码。

用法：wx-bridge <命令> [选项]

核心命令：
  login                 登录并初始化 Native API + 核心 + 账号（正常 down 后下次需重新扫码）
  up                    启动原生协议 daemon / Native API / 核心（复用当前已登录会话）
  status [--json]       查看核心、原生协议、Native API 与微信账号在线状态
  doctor [--json]       服务器部署自检：运行时/构建/原生内核/目录权限/端口/核心鉴权
  serve [--interval 5000]
                        前台自愈守护：持续探测并重启失活服务（systemd Type=simple 用）
  systemd [选项]        生成 systemd 全栈单元（--name / --user / --node / --env-file / --mode oneshot|serve / --output / --force）
  onebot                OneBot v11 接入地址与 Access Token（--show-token / --json）
  agent [status|tools] 查看 Agent 启用状态/工具
  agent chat <会话ID> <文本...> [--send] [--sender wxid] [--name 昵称] [--json]
                        同步运行一次服务端 Agent；--send 将最终回复入队微信
  agent sessions [--account ID] [--limit 50] [--json]
  agent history <sessionId> [--limit 100] [--json]
  agent reset <sessionId>
  agent run <runId>
  agent runs [--account ID] [--session ID] [--limit 30] [--json]
  down                  正常退出微信登录、清除本地登录态并停止 Native API / 核心 / daemon（下次需重新扫码）
  send <会话ID> <文本>  经 outbox + Governor 发送文本并等待结果
  send <会话ID> --image/--file/--voice/--video <路径> [--text 说明]
                        发送图片或文件（先复制到私有媒体目录再入队）
  messages              查看消息（--to <会话ID> --limit <数量> --json）
  users                 查看自有 SQLite 用户目录（wxid 为主，--no-self / --search / --limit / --json）
  users profile <wxid> 查看用户画像与记忆（--json）
  users set <wxid>     更新画像（--note 备注 --tags a,b --profile JSON）
  users remember <wxid> [--key key] <内容...>   管理端为用户保存记忆
  users memories <wxid> [--limit 100] [--search 文本] [--json]
  users forget <wxid> <记忆ID或key>
  db [path|info]        查看自有 SQLite 数据库路径/表统计
  chats                 查看 wx-bridge 原生内核 会话与名称
  rules [list|add|remove]
                        查看 / 创建 / 删除自动回复规则
  logs [agent|native-api|core] [--lines 80] [--follow]
                        查看服务日志
  version               显示版本
  help                  显示本帮助

示例：
  wx-bridge login
  wx-bridge status --json
  wx-bridge doctor
  wx-bridge serve --interval 5000
  wx-bridge onebot --show-token
  wx-bridge agent chat wxid_friend "你好，介绍一下你能做什么"
  wx-bridge chats
  wx-bridge users --no-self
  wx-bridge db info
  wx-bridge rules add ping ping "pong from wx-bridge（{{time}}）" --scope private
  wx-bridge send filehelper "你好，这是 CLI 发出的消息"
  wx-bridge messages --to filehelper --limit 10
  wx-bridge logs native-api --follow
  wx-bridge down

登录态与配置保存在 XDG 目录（默认 ~/.config/wx-bridge 与 ~/.local/share/wx-bridge），
token/密钥文件权限为 600，不写入仓库。修改路径可用 XDG_* 或 WX_BRIDGE_CLI_* 环境变量；
服务端可用 WX_BRIDGE_HOST / WX_BRIDGE_PORT / WX_BRIDGE_DATA_DIR / WX_BRIDGE_ADMIN_TOKEN 覆盖核心。

远程核心：设置 WX_BRIDGE_CORE_URL（http/https）与 WX_BRIDGE_ADMIN_TOKEN 后，
  status / doctor / send（含媒体经 /api/media 上传）/ messages / users / rules / agent / onebot 可远程执行；
  login / serve / up / down / db / chats / logs / systemd 仅用于同机部署。`);
  return 0;
}

export async function run(argv) {
  const { positionals, flags } = parseArgv(argv);
  const command = positionals[0] || (flags.help ? 'help' : 'help');
  if (flags.version || command === 'version') {
    out(`wx-bridge ${CLI_VERSION}`);
    return 0;
  }
  if (command === 'help' || flags.help) return printHelp();
  const { config } = loadConfig({ create: true });
  if (isRemoteCore(config)) {
    const localOnly = new Set(['login', 'serve', 'up', 'start', 'down', 'stop', 'db', 'chats', 'logs', 'systemd']);
    if (localOnly.has(command)) {
      throw new Error(`命令 ${command} 仅用于同机部署，不能用于远程核心模式（WX_BRIDGE_CORE_URL）；请在核心服务器上执行，或改用 status / doctor / send / messages / users / rules / agent`);
    }
  }
  if (command === 'login' || command === 'serve' || command === 'up' || command === 'start' || command === 'down' || command === 'stop') {
    return withCommandLock(path.join(config.paths.stateDir, 'run', 'cli.lock'), command, () => {
      if (command === 'login') return cmdLogin(config, flags);
      if (command === 'serve') return cmdServe(config, flags);
      if (command === 'down' || command === 'stop') return cmdDown(config);
      return cmdUp(config);
    });
  }
  switch (command) {
    case 'status':
      return cmdStatus(config, flags);
    case 'doctor':
    case 'check':
      return cmdDoctor(config, flags);
    case 'systemd':
      return cmdSystemd(config, flags);
    case 'onebot':
      return cmdOnebot(config, flags);
    case 'agent':
      return cmdAgent(config, positionals, flags);
    case 'send':
      return cmdSend(config, positionals, flags);
    case 'messages':
    case 'msgs':
      return cmdMessages(config, flags);
    case 'users':
      return cmdUsers(config, positionals, flags);
    case 'db':
      return cmdDb(config, positionals);
    case 'chats':
      return cmdChats(config, flags);
    case 'rules':
      return cmdRules(config, positionals, flags);
    case 'logs':
      return cmdLogs(config, positionals, flags);
    default:
      throw new Error(`未知命令：${command}\n运行 wx-bridge help 查看可用命令。`);
  }
}
