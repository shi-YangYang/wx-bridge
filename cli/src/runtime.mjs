import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { httpJson } from './http.mjs';
import { adminTokenFor, readSecret } from './config.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function writePid(file, pid) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${pid}\n`, { mode: 0o600 });
}

export function removeFile(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // 忽略不存在
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 250, label = '等待条件' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const suffix = lastError ? `（最后一次错误：${lastError.message}）` : '';
      throw new Error(`${label}超时（${timeoutMs}ms）${suffix}`);
    }
    await sleep(intervalMs);
  }
}

export function parseJsonOutput(text) {
  const source = String(text ?? '').trim();
  if (!source) throw new Error('命令没有输出 JSON');
  const start = source.search(/[{[]/);
  if (start < 0) throw new Error('命令输出中没有 JSON');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return JSON.parse(source.slice(start, i + 1));
    }
  }
  throw new Error('命令输出中的 JSON 不完整');
}

/** 服务端长期运行时轮转日志：超过阈值后保留最近 backups 份 .1/.2/...，避免磁盘被单文件撑满。 */
export function rotateLogFile(logFile, { maxBytes = 10 * 1024 * 1024, backups = 3 } = {}) {
  let size = 0;
  try {
    const stat = fs.statSync(logFile);
    if (!stat.isFile()) return false;
    size = stat.size;
  } catch {
    return false;
  }
  if (size < maxBytes) return false;
  const limit = Math.max(1, Math.floor(backups));
  try {
    fs.unlinkSync(`${logFile}.${limit}`);
  } catch {
    // 最旧文件可能不存在
  }
  for (let index = limit; index >= 2; index -= 1) {
    try {
      fs.renameSync(`${logFile}.${index - 1}`, `${logFile}.${index}`);
    } catch {
      // 上一份备份可能不存在
    }
  }
  try {
    fs.renameSync(logFile, `${logFile}.1`);
    return true;
  } catch {
    return false;
  }
}

/**
 * 运行中进程的日志轮转（copytruncate）：子进程持 O_APPEND 日志 fd，不能 rename 当前文件，
 * 否则后续日志会写进 .1。复制当前内容到 .1 后原地截断，fd 继续追加到新内容。
 */
export function rotateActiveLogFile(logFile, { maxBytes = 10 * 1024 * 1024, backups = 3 } = {}) {
  let size = 0;
  try {
    const stat = fs.statSync(logFile);
    if (!stat.isFile()) return false;
    size = stat.size;
  } catch {
    return false;
  }
  if (size < maxBytes) return false;
  const limit = Math.max(1, Math.floor(backups));
  try {
    fs.unlinkSync(`${logFile}.${limit}`);
  } catch {
    // 最旧备份可能不存在
  }
  for (let index = limit; index >= 2; index -= 1) {
    try {
      fs.renameSync(`${logFile}.${index - 1}`, `${logFile}.${index}`);
    } catch {
      // 上一份备份可能不存在
    }
  }
  try {
    fs.copyFileSync(logFile, `${logFile}.1`);
    fs.chmodSync(`${logFile}.1`, 0o600);
    fs.truncateSync(logFile, 0);
    return true;
  } catch {
    return false;
  }
}

export function spawnDetached(command, args, { logFile, env = process.env, cwd } = {}) {
  if (!logFile) throw new Error('spawnDetached 需要 logFile');
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  rotateLogFile(logFile);
  const fd = fs.openSync(logFile, 'a', 0o600);
  try {
    const child = spawn(command, args, { detached: true, stdio: ['ignore', fd, fd], env, cwd });
    child.on('error', () => undefined);
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(fd);
  }
}

export function runCommand(command, args, { timeoutMs = 30000, env = process.env, cwd } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, timedOut: false, error });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略
        }
      }, 1500).unref();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 1_000_000) stderr = stderr.slice(-500_000);
    });
    child.on('error', (error) => finish({ code: null, stdout, stderr, timedOut, error }));
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut }));
  });
}

export function readLogTail(file, lines = 20) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.trimEnd().split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

export function wxArgs(config, args, { account = true } = {}) {
  const out = ['--json', ...args];
  if (account && config.agent.account) out.push('--account', config.agent.account);
  out.push('--server', config.agent.url, '--token-file', config.agent.tokenFile);
  return out;
}

export async function wxJson(config, args, { account = true, timeoutMs = 30000 } = {}) {
  const result = await runCommand(config.wxBin, wxArgs(config, args, { account }), { timeoutMs });
  let json = null;
  try {
    json = parseJsonOutput(result.stdout);
  } catch {
    json = null;
  }
  return { ...result, json };
}

export async function getAuthStatus(config) {
  const result = await wxJson(config, ['auth', 'status'], { timeoutMs: 10000 });
  return result.code === 0 && result.json ? result.json : null;
}

export function isOnlineStatus(status) {
  return Boolean(status && status.authenticated === true && status.connection === 'online');
}

export async function pingAgent(config) {
  try {
    const { json } = await httpJson(`${config.agent.url}/health`, { timeoutMs: 3000 });
    return json?.status === 'ok';
  } catch {
    return false;
  }
}

export async function nativeApiHealth(config) {
  const key = readSecret(config.nativeApi.apiKeyFile);
  try {
    const { status, json } = await httpJson(`${config.nativeApi.url}/health`, { token: key, timeoutMs: 4000 });
    return { ok: status === 200 && json?.ok === true, json };
  } catch (error) {
    return { ok: false, error: error.message, json: error.body ?? null };
  }
}

export async function pingCore(config) {
  try {
    const { json } = await httpJson(`${config.core.url}/healthz`, { timeoutMs: 3000 });
    return json?.ok === true;
  } catch {
    return false;
  }
}

/** 读取核心 /readyz 就绪状态；旧核心未提供该端点时 ready=null（不视为失败）。 */
export async function pingReady(config) {
  try {
    const { status, json } = await httpJson(`${config.core.url}/readyz`, { timeoutMs: 3000 });
    return {
      supported: true,
      ready: status === 200 && json?.ready === true,
      checks: json?.checks && typeof json.checks === 'object' ? json.checks : null,
    };
  } catch (error) {
    if (error?.status === 503 && error.body?.checks) {
      return { supported: true, ready: false, checks: error.body.checks };
    }
    if (error?.status === 404 || error?.status === 401) return { supported: false, ready: null, checks: null };
    return { supported: false, ready: null, checks: null, error: error.message };
  }
}

export async function adminApi(config, pathName, options = {}) {
  const token = adminTokenFor(config);
  return httpJson(`${config.core.url}${pathName}`, { ...options, token });
}

export function tailCommand(file, lines) {
  return { command: 'tail', args: ['-n', String(lines), file] };
}
