#!/usr/bin/env node
/**
 * wx-bridge 唯一启动入口（npm run dev）。
 * 1) 自动构建最新 server/dist；2) 经 CLI 完成登录/复用登录态并拉起原生 daemon 与核心（:8789，按账号内嵌 Native Worker）；
 * 3) 启动 Vite 控制台（:6100，/api 代理到同一核心）。
 * 仅 Ctrl+C/SIGTERM 显式优雅退出微信登录、清除本地登录态并停止全部服务；端口占用、构建失败或 Vite 异常不会停止已运行的微信会话与服务。
 * 不再启动独立的 8787 开发核心或使用仓库 ./data，登录态/数据统一在 CLI 的 XDG 目录。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, isRemoteCore } from '../cli/src/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(ROOT, 'cli', 'bin', 'wx-bridge.mjs');
const loginArgs = process.argv.slice(2);
const WEB_HOST = '127.0.0.1';
const WEB_PORT = 6100;

let activeChild = null;
let viteChild = null;
let interrupted = null;
let finishing = false;

function npmSpawn(args, options = {}) {
  const npmCli = process.env.npm_execpath;
  if (npmCli) return spawn(process.execPath, [npmCli, ...args], { cwd: ROOT, env: process.env, ...options });
  return spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd: ROOT, env: process.env, ...options });
}

function waitClose(child) {
  return new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => resolve({ code: 1, signal: null, error }));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const signalExitCode = (signal) => (signal === 'SIGTERM' ? 143 : 130);

function assertConsolePortAvailable() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE') {
        reject(new Error(`控制台端口 ${WEB_HOST}:${WEB_PORT} 已被占用。请先关闭占用该端口的进程；本次未启动或停止任何 wx-bridge 服务。`));
        return;
      }
      reject(error);
    });
    server.listen(WEB_PORT, WEB_HOST, () => server.close(resolve));
  });
}

function killChildGroup(child, signal) {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // 已退出
    }
  }
}

async function stopVite() {
  const child = viteChild;
  if (!child) return;
  const closed = waitClose(child);
  killChildGroup(child, 'SIGTERM');
  await Promise.race([closed, sleep(4000)]);
  if (child.exitCode === null && child.signalCode === null) {
    killChildGroup(child, 'SIGKILL');
    await Promise.race([closed, sleep(1000)]);
  }
}

async function stopServices() {
  const child = spawn(process.execPath, [CLI_BIN, 'down'], { cwd: ROOT, env: process.env, stdio: 'inherit' });
  const { code } = await waitClose(child);
  return code;
}

async function finish(exitCode, { stopBridge = false, note = '' } = {}) {
  if (finishing) return;
  finishing = true;
  await stopVite();
  viteChild = null;
  if (stopBridge) await stopServices();
  if (note) console.error(`[dev] ${note}`);
  process.exit(exitCode);
}

function onSignal(signal) {
  if (interrupted) return;
  interrupted = signal;
  if (activeChild) {
    // 登录/构建子进程由 npm/终端直接送达 SIGINT；SIGTERM 只发给包装器时需要显式转发。
    if (signal === 'SIGTERM') {
      try {
        activeChild.kill('SIGTERM');
      } catch {
        // 已退出
      }
    }
    return;
  }
  void finish(signalExitCode(signal), { stopBridge: true });
}

process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGTERM', () => onSignal('SIGTERM'));

async function main() {
  // 1) 先检查控制台端口，避免登录建立微信会话后才发现端口冲突。
  try {
    await assertConsolePortAvailable();
  } catch (error) {
    console.error(`[dev] ${error.message}`);
    process.exit(1);
  }

  // 2) 每次都构建最新核心，避免 server/dist 过期；构建失败时不动任何服务。
  console.log('[dev] 构建最新 web + server 产物…');
  activeChild = npmSpawn(['run', 'build'], { stdio: 'inherit' });
  let result = await waitClose(activeChild);
  activeChild = null;
  if (interrupted) process.exit(signalExitCode(interrupted));
  if (result.code !== 0) {
    console.error('[dev] 构建失败，未启动任何服务。');
    process.exit(result.code ?? 1);
  }

  // 3) 复用/建立微信登录态，并由 CLI 拉起原生 daemon 与核心（默认 8789 / XDG 数据目录；Native Worker 由核心按账号 spawn）。
  activeChild = spawn(process.execPath, [CLI_BIN, 'login', ...loginArgs], {
    cwd: ROOT,
    env: process.env,
    stdio: 'inherit',
  });
  result = await waitClose(activeChild);
  activeChild = null;
  if (interrupted) {
    await stopServices();
    process.exit(signalExitCode(interrupted));
  }
  if (result.code !== 0) {
    console.error('[dev] 微信登录/全栈启动失败，未启动控制台。');
    process.exit(result.code ?? 1);
  }

  let config;
  try {
    config = loadConfig({ create: false }).config;
  } catch (error) {
    console.error(`[dev] 读取 CLI 配置失败：${error.message}；已运行的 wx-bridge 服务未停止。`);
    process.exit(1);
  }
  if (isRemoteCore(config)) {
    console.error('[dev] npm run dev 只启动本机全栈，不能与 WX_BRIDGE_CORE_URL 远程模式同时使用；已运行的服务未停止。');
    process.exit(1);
  }

  // 4) 启动 Vite 控制台，/api 与 /api/events 代理到同一个 CLI 核心。
  const viteCandidates = [
    path.join(ROOT, 'web', 'node_modules', 'vite', 'bin', 'vite.js'),
    path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
  ];
  const viteBin = viteCandidates.find((candidate) => fs.existsSync(candidate));
  if (!viteBin) {
    console.error('[dev] 未找到 Vite，请先在仓库根目录执行 npm install；已运行的 wx-bridge 服务未停止。');
    process.exit(1);
  }
  if (interrupted) {
    await stopServices();
    process.exit(signalExitCode(interrupted));
  }
  const target = config.core.url;
  console.log(`[dev] 控制台开发地址：http://${WEB_HOST}:${WEB_PORT}  →  API 核心：${target}（Ctrl+C 优雅退出微信登录并停止全部服务，下次启动需重新扫码）`);
  viteChild = spawn(process.execPath, [viteBin], {
    cwd: path.join(ROOT, 'web'),
    env: { ...process.env, WX_BRIDGE_DEV_API_TARGET: target },
    stdio: 'inherit',
    detached: process.platform !== 'win32',
  });
  viteChild.once('error', (error) => {
    console.error(`[dev] 启动 Vite 失败：${error.message}`);
    void finish(1, { note: '原生会话、核心（含按账号内嵌的 Native Worker）保持运行，未自动停止。' });
  });
  viteChild.once('close', (code, signal) => {
    if (finishing) return;
    viteChild = null; // Vite 已自然退出，无需再对其发信号/等待 close
    const exitCode = code ?? (signal ? signalExitCode(signal) : 1);
    void finish(exitCode, { note: 'Vite 已退出；原生会话、核心（含按账号内嵌的 Native Worker）保持运行，未自动停止。' });
  });
}

main().catch(async (error) => {
  console.error(`[dev] 启动失败：${error?.message || error}`);
  await finish(1, { note: '原生会话、核心（含按账号内嵌的 Native Worker）保持运行，未自动停止。' });
});
