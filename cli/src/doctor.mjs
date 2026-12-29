import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { CLI_REPO_ROOT, CLI_VERSION, adminTokenFor, isRemoteCore } from './config.mjs';
import { adminApi, pingAgent, pingCore, runCommand, nativeApiHealth } from './runtime.mjs';
import { httpJson } from './http.mjs';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopback(host) {
  return LOOPBACK.has(host || '');
}

function canBind(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    server.once('error', () => done(false));
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => done(true));
    });
  });
}

function writable(dir) {
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function privateMode(file) {
  try {
    return (fs.statSync(file).mode & 0o077) === 0;
  } catch {
    return false;
  }
}

async function checkService(checks, { id, label, host, port, healthy, hint = '' }) {
  if (healthy) {
    checks.push({ id, status: 'pass', label, detail: `运行中（${host}:${port}）` });
    return;
  }
  if (await canBind(host, port)) {
    checks.push({ id, status: 'pass', label, detail: `未启动；${host}:${port} 可绑定${hint ? `（${hint}）` : ''}` });
    return;
  }
  checks.push({ id, status: 'fail', label, detail: `${host}:${port} 已被占用，但健康检查未通过` });
}

function finalize(checks, mode) {
  const summary = checks.reduce((acc, check) => {
    acc[check.status] += 1;
    return acc;
  }, { pass: 0, warn: 0, fail: 0 });
  return { ok: summary.fail === 0, version: CLI_VERSION, mode, summary, checks };
}

function loopbackRemote(url) {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.startsWith('127.');
  } catch {
    return false;
  }
}

async function probeCoreReadiness(config) {
  try {
    const { json } = await httpJson(`${config.core.url}/readyz`, { timeoutMs: 3000 });
    return {
      supported: true,
      ready: json?.ready === true,
      detail: `database=${json?.checks?.database === true} scheduler=${json?.checks?.scheduler === true}`,
    };
  } catch (error) {
    if (error?.status === 503 && error.body?.checks) {
      return {
        supported: true,
        ready: false,
        detail: `database=${error.body.checks.database === true} scheduler=${error.body.checks.scheduler === true}`,
      };
    }
    if (error?.status === 404 || error?.status === 401) return { supported: false, ready: false, detail: '旧版核心或 /readyz 不可匿名访问' };
    return { supported: false, ready: false, detail: error.message };
  }
}

/** 远程核心模式自检：只验证网络、TLS、环境令牌、核心健康/鉴权/账号与 Agent 状态，不读取本地服务状态。 */
async function runRemoteDoctor(config, { env = process.env } = {}) {
  const checks = [];
  const add = (status, id, label, detail = '') => checks.push({ id, status, label, detail });
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  add(nodeMajor >= 24 ? 'pass' : 'fail', 'runtime.node', 'Node.js 版本', `v${process.versions.node}（需要 ≥ 24）`);
  add('pass', 'remote.url', '远程核心地址', config.core.url);
  const https = config.core.url.startsWith('https://');
  add(https || loopbackRemote(config.core.url) ? 'pass' : 'warn', 'remote.tls', '远程连接安全', https ? 'HTTPS' : '使用明文 HTTP；仅回环/私有内网可用，公网请配置 HTTPS 反向代理');
  const envToken = env.WX_BRIDGE_ADMIN_TOKEN?.trim();
  add(envToken && envToken.length >= 16 ? 'pass' : 'fail', 'env.admin_token', '远程管理令牌', envToken ? `WX_BRIDGE_ADMIN_TOKEN（${envToken.length} 字符）` : '远程模式必须设置 WX_BRIDGE_ADMIN_TOKEN（且不能复用本地 admin.token）');

  const coreHealthy = await pingCore(config);
  add(coreHealthy ? 'pass' : 'fail', 'remote.core', '核心健康检查', coreHealthy ? `${config.core.url}/healthz 可达` : `无法连接 ${config.core.url}/healthz（检查 URL、网络与反向代理）`);
  if (!coreHealthy) return finalize(checks, 'remote');
  const remoteReady = await probeCoreReadiness(config);
  if (!remoteReady.supported) add('warn', 'remote.ready', '远程就绪探针', remoteReady.detail);
  else add(remoteReady.ready ? 'pass' : 'fail', 'remote.ready', '远程就绪探针', remoteReady.ready ? `就绪（${remoteReady.detail}）` : `核心未就绪（${remoteReady.detail}）`);

  let accounts = null;
  try {
    adminTokenFor(config, env);
    const { json } = await adminApi(config, '/api/accounts', { timeoutMs: 5000 });
    accounts = Array.isArray(json.accounts) ? json.accounts : [];
    add('pass', 'remote.auth', '远程管理鉴权', '管理令牌可用');
  } catch (error) {
    add('fail', 'remote.auth', '远程管理鉴权', `鉴权失败：${error.message}`);
  }
  if (accounts) {
    const online = accounts.filter((account) => account.status === 'online' && account.connected).length;
    add(accounts.length > 0 && online > 0 ? 'pass' : 'warn', 'remote.accounts', '远程账号状态', `${accounts.length} 个账号，${online} 个在线${accounts.length === 0 ? '；尚未接入微信账号' : ''}`);
  }
  try {
    const { json } = await adminApi(config, '/api/agent/tools', { timeoutMs: 5000 });
    add('pass', 'remote.agent', '远程 Agent', `${json.enabled ? '已启用' : '未启用'}${json.provider?.name ? ` · ${json.provider.name}` : ''} · ${Array.isArray(json.tools) ? json.tools.length : 0} 个工具`);
  } catch (error) {
    add('warn', 'remote.agent', '远程 Agent', `读取 Agent 状态失败：${error.message}`);
  }
  return finalize(checks, 'remote');
}

/**
 * 服务器部署前/排障自检。只做只读检查：Node/构建产物/原生内核/目录权限/端口/核心鉴权。
 * 失败项（status=fail）才会令 ok=false；警告（warn）不影响退出码。
 */
export async function runDoctor(config, { env = process.env } = {}) {
  if (isRemoteCore(config)) return runRemoteDoctor(config, { env });
  const checks = [];
  const add = (status, id, label, detail = '') => checks.push({ id, status, label, detail });

  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  add(nodeMajor >= 24 ? 'pass' : 'fail', 'runtime.node', 'Node.js 版本', `v${process.versions.node}（需要 ≥ 24）`);
  if (process.platform === 'linux' || process.platform === 'darwin') {
    add('pass', 'runtime.platform', '服务器平台', `${process.platform} ${process.arch}`);
  } else {
    add('warn', 'runtime.platform', '服务器平台', `${process.platform} 未作为主要服务器平台验证（推荐 Linux / macOS）`);
  }

  const serverEntry = path.join(CLI_REPO_ROOT, 'server', 'dist', 'index.js');
  const webEntry = path.join(CLI_REPO_ROOT, 'web', 'dist', 'index.html');
  add(fs.existsSync(serverEntry) ? 'pass' : 'fail', 'build.server', '核心构建产物', fs.existsSync(serverEntry) ? serverEntry : '缺少 server/dist/index.js，请先运行 npm run build');
  add(fs.existsSync(webEntry) ? 'pass' : 'warn', 'build.web', '控制台构建产物', fs.existsSync(webEntry) ? webEntry : '缺少 web/dist/index.html，控制台页面不可用（API 仍可运行）');

  let wxExecutable = false;
  try {
    fs.accessSync(config.wxBin, fs.constants.X_OK);
    wxExecutable = fs.statSync(config.wxBin).isFile();
  } catch {
    wxExecutable = false;
  }
  add(wxExecutable ? 'pass' : 'fail', 'native.wx', '原生协议内核 wx', wxExecutable ? config.wxBin : `未找到或不可执行：${config.wxBin}（运行 bash scripts/build-native-core.sh 或设置 WX_BRIDGE_WX_BIN）`);

  const nativeApiScript = path.join(CLI_REPO_ROOT, 'native-api', 'native_api.py');
  add(fs.existsSync(nativeApiScript) ? 'pass' : 'fail', 'native.api', 'Native API 脚本', fs.existsSync(nativeApiScript) ? nativeApiScript : `缺少 ${nativeApiScript}`);

  const python = env.WX_BRIDGE_PYTHON || 'python3';
  const pythonResult = await runCommand(python, ['--version'], { timeoutMs: 5000, env });
  const pythonDetail = `${pythonResult.stdout || pythonResult.stderr || ''}`.trim().split(/\r?\n/)[0];
  add(pythonResult.code === 0 ? 'pass' : 'fail', 'native.python', 'Python 运行时', pythonResult.code === 0 ? `${python} ${pythonDetail}`.trim() : `无法运行 ${python} --version（${pythonResult.stderr || pythonResult.error?.message || '未知错误'}）`);

  const dirs = [
    ['paths.config', '配置目录', config.paths?.configDir || path.dirname(config.core.adminTokenFile)],
    ['paths.data', '数据目录', config.paths?.dataDir || path.dirname(config.core.dataDir)],
    ['paths.state', '运行状态目录', config.paths?.stateDir || path.dirname(config.agent.pidFile)],
    ['paths.core', '核心数据目录', config.core.dataDir],
    ['paths.native', '原生内核数据目录', config.agent.dataDir],
    ['paths.logs', '日志目录', path.dirname(config.core.logFile)],
  ];
  for (const [id, label, dir] of dirs) {
    const exists = fs.existsSync(dir);
    if (!exists) add('fail', id, label, `不存在：${dir}`);
    else if (!writable(dir)) add('fail', id, label, `当前用户不可读写：${dir}`);
    else if (!privateMode(dir)) add('warn', id, label, `权限较宽（建议 700）：${dir}`);
    else add('pass', id, label, dir);
  }

  const secretFiles = [
    path.join(path.dirname(config.core.adminTokenFile), 'admin.token'),
    config.agent.tokenFile,
    config.nativeApi.apiKeyFile,
    config.onebot?.tokenFile || path.join(path.dirname(config.core.adminTokenFile), 'onebot.token'),
  ].filter((file) => fs.existsSync(file));
  const looseSecrets = secretFiles.filter((file) => !privateMode(file));
  add(looseSecrets.length === 0 ? 'pass' : 'warn', 'paths.secrets', '密钥文件权限', looseSecrets.length === 0 ? `${secretFiles.length} 个密钥文件均为 600` : `以下密钥文件权限较宽（建议 600）：${looseSecrets.join(', ')}`);

  const envToken = env.WX_BRIDGE_ADMIN_TOKEN?.trim();
  add('pass', 'env.admin_token', '管理令牌来源', envToken ? `环境变量 WX_BRIDGE_ADMIN_TOKEN（${envToken.length} 字符，不落盘）` : 'CLI 私有 admin.token 文件');

  const password = env.WX_BRIDGE_ADMIN_PASSWORD;
  if (!password) add('warn', 'env.web_password', '控制台管理密码', '未设置 WX_BRIDGE_ADMIN_PASSWORD，将使用默认 1234；对外暴露前请修改');
  else if (password === '1234') add('warn', 'env.web_password', '控制台管理密码', '仍为默认 1234；对外暴露前请修改');
  else add('pass', 'env.web_password', '控制台管理密码', '已自定义');

  const bindHosts = [
    ['bind.core', '核心监听地址', config.core.host, config.core.port],
    ['bind.agent', '原生内核监听地址', config.agent.host, config.agent.port],
    ['bind.native-api', 'Native API 监听地址', config.nativeApi.host, config.nativeApi.port],
    ['bind.login', '登录页监听地址', config.login.host, config.login.port],
  ];
  const exposed = bindHosts.filter(([, , host]) => !isLoopback(host));
  add(exposed.length === 0 ? 'pass' : 'warn', 'server.bind', '绑定地址', exposed.length === 0 ? '所有内部服务仅监听回环地址' : `以下服务绑定非回环地址：${exposed.map(([, label, host, port]) => `${label} ${host}:${port}`).join('；')}；请置于防火墙/HTTPS 反向代理之后`);

  const lockFile = path.join(config.core.dataDir, 'wx-bridge.lock');
  if (fs.existsSync(lockFile)) {
    let lock = null;
    try {
      lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    } catch {
      lock = null;
    }
    const lockPid = Number(lock?.pid);
    let alive = false;
    if (Number.isInteger(lockPid) && lockPid > 0) {
      try {
        process.kill(lockPid, 0);
        alive = true;
      } catch (error) {
        alive = error.code === 'EPERM';
      }
    }
    if (alive) add('pass', 'core.lock', '核心实例锁', `由 pid=${lockPid} 持有`);
    else add('warn', 'core.lock', '核心实例锁', `发现陈旧锁 ${lockFile}（进程已退出，下次启动核心会自动清理）`);
  } else {
    add('pass', 'core.lock', '核心实例锁', '当前未持有（核心未运行）');
  }

  const coreHealthy = await pingCore(config);
  const agentHealthy = await pingAgent(config);
  const nativeApiHealthy = (await nativeApiHealth(config)).ok;
  await checkService(checks, { id: 'service.core', label: '核心服务', host: config.core.host, port: config.core.port, healthy: coreHealthy, hint: '执行 wx-bridge up 启动' });
  await checkService(checks, { id: 'service.agent', label: '原生协议 daemon', host: config.agent.host, port: config.agent.port, healthy: agentHealthy });
  await checkService(checks, { id: 'service.native-api', label: 'Native API', host: config.nativeApi.host, port: config.nativeApi.port, healthy: nativeApiHealthy });
  const loginFree = await canBind(config.login.host, config.login.port);
  add(loginFree ? 'pass' : 'warn', 'port.login', '登录页端口', loginFree ? `${config.login.host}:${config.login.port} 可用` : `${config.login.host}:${config.login.port} 正在使用（扫码登录期间占用属正常）`);

  if (coreHealthy) {
    try {
      adminTokenFor(config, env);
      await adminApi(config, '/api/accounts', { timeoutMs: 4000 });
      add('pass', 'core.auth', '核心管理鉴权', '管理令牌可用');
    } catch (error) {
      add('fail', 'core.auth', '核心管理鉴权', `核心可达但管理鉴权失败：${error.message}`);
    }
  } else {
    add('warn', 'core.auth', '核心管理鉴权', '核心未运行，跳过管理 API 验证');
  }
  if (coreHealthy) {
    const readiness = await probeCoreReadiness(config);
    if (!readiness.supported) add('warn', 'core.ready', '核心就绪探针', readiness.detail);
    else add(readiness.ready ? 'pass' : 'fail', 'core.ready', '核心就绪探针', readiness.ready ? `就绪（${readiness.detail}）` : `核心未就绪（${readiness.detail}）`);
  }

  return finalize(checks, 'local');
}
