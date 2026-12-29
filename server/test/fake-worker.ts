import { appendFileSync, readdirSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface FakeWorkerOptions {
  healthMode?: 'ok' | 'offline' | 'hang' | 'error';
  responseDelayMs?: number;
  hangRequests?: boolean;
  hangPaths?: string[];
  stderrNoise?: boolean;
  ackTimeoutMs?: number;
  replayUnacked?: boolean;
  startDelayMs?: number;
  healthAccount?: { wxid: string; nickname: string };
  capabilities?: Record<string, unknown>;
  sendError?: { code: string; message: string };
  sendResponse?: { status: number; body: unknown };
  protocolResponses?: Record<string, { status?: number; body?: unknown }>;
  [key: string]: unknown;
}

export interface FakeWorkerEnv {
  dir: string;
  script: string;
  controlFile: string;
  configFile: string;
  readLog(alias?: string): any[];
  clearLog(alias?: string): void;
  setConfig(patch: Record<string, unknown>, alias?: string): void;
  getConfig(alias?: string): Record<string, unknown>;
  emitEvent(alias: string, input: { event: string; data: unknown; cursor?: string; eventId?: string }): void;
  crash(alias: string): void;
  stderr(alias: string, text: string): void;
  rawStdout(alias: string, text: string): void;
}

function safeAlias(alias: string): string {
  return alias.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** 测试用 Native Worker：完整实现 stdio JSON 行协议，可通过控制文件注入事件/崩溃/日志/重放。 */
export function writeFakeNativeWorker(dir: string, options: FakeWorkerOptions = {}): FakeWorkerEnv {
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'fake-native-worker.mjs');
  const controlFile = path.join(dir, 'fake-worker-control.jsonl');
  const configFile = path.join(dir, 'fake-worker-config.json');
  const config: Record<string, unknown> = {
    healthMode: 'ok',
    responseDelayMs: 0,
    hangPaths: [],
    ackTimeoutMs: 400,
    replayUnacked: true,
    healthAccount: { wxid: 'wxid_fake_worker', nickname: 'Fake Worker' },
    capabilities: { contacts: true, contactLabels: true, friendRequests: true, moments: true, groups: true, events: [] },
    ...options,
  };
  writeFileSync(configFile, JSON.stringify(config, null, 2));
  if (!existsSync(controlFile)) writeFileSync(controlFile, '');

  const source = `import fs from 'node:fs';
import path from 'node:path';

const DIR = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
const val = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
const alias = val('--account') || 'default';
const safeAlias = alias.replace(/[^A-Za-z0-9._-]/g, '_');
const LOG_FILE = path.join(DIR, 'fake-worker.' + safeAlias + '.log');
const CONTROL_FILE = path.join(DIR, 'fake-worker.' + safeAlias + '.control.jsonl');
const DEFAULT_CONFIG_FILE = path.join(DIR, 'fake-worker-config.json');
const ALIAS_CONFIG_FILE = path.join(DIR, 'fake-worker.' + safeAlias + '.config.json');
const cursorFile = val('--cursor-file');
const writeFrame = (obj) => { process.stdout.write(JSON.stringify(obj) + '\\n'); };
const log = (obj) => { try { fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: Date.now(), alias, pid: process.pid, ...obj }) + '\\n'); } catch {} };
const readConfig = () => {
  try { return JSON.parse(fs.readFileSync(ALIAS_CONFIG_FILE, 'utf8')); } catch {}
  try { return JSON.parse(fs.readFileSync(DEFAULT_CONFIG_FILE, 'utf8')); } catch {}
  return {};
};
log({ event: 'start', cursorFile, args });
const pending = new Map();
let controlOffset = 0;
try {
  if (fs.existsSync(CONTROL_FILE)) {
    const raw = fs.readFileSync(CONTROL_FILE, 'utf8');
    controlOffset = Math.max(0, raw.split('\\n').length - 1);
  }
} catch {}
let emitted = 0;
process.stdin.setEncoding('utf8');
let buffer = '';
const respond = (id, status, body) => {
  try { writeFrame({ type: 'response', id, status, body }); log({ event: 'response', id, status }); } catch {}
};
const schedule = (ms, fn) => { if (!ms || ms <= 0) fn(); else setTimeout(fn, ms); };
const handleRequest = (msg) => {
  const cfg = readConfig();
  const body = msg.body && typeof msg.body === 'object' ? msg.body : {};
  log({ event: 'request', id: msg.id, method: msg.method, path: msg.path, body });
  if (cfg.stderrNoise) { process.stderr.write('[fake-worker] noise Authorization: Bearer super-secret-token\\n'); }
  if (cfg.hangRequests || (Array.isArray(cfg.hangPaths) && cfg.hangPaths.includes(msg.path))) return;
  const delay = typeof body.delayMs === 'number' ? body.delayMs : (typeof cfg.responseDelayMs === 'number' ? cfg.responseDelayMs : 0);
  schedule(delay, () => {
    const latest = readConfig();
    if (msg.method === 'GET' && msg.path === '/health') {
      const mode = latest.healthMode || 'ok';
      if (mode === 'hang') return;
      if (mode === 'offline') { respond(msg.id, 503, { ok: false, error: { code: 'offline', message: 'fake worker offline' } }); return; }
      if (mode === 'error') { respond(msg.id, 500, { ok: false, error: { code: 'transient', message: 'fake health error' } }); return; }
      respond(msg.id, 200, { ok: true, version: '1.1', driver: 'fake', account: latest.healthAccount || { wxid: 'wxid_fake_worker', nickname: 'Fake Worker' }, capabilities: latest.capabilities || {} });
      return;
    }
    if (msg.path === '/messages') {
      if (latest.sendError) { respond(msg.id, 200, { ok: false, error: latest.sendError }); return; }
      if (latest.sendResponse) { respond(msg.id, latest.sendResponse.status || 200, latest.sendResponse.body || {}); return; }
      respond(msg.id, 200, { ok: true, messageId: 'fake_msg_' + msg.id });
      return;
    }
    if (msg.path === '/echo') { respond(msg.id, 200, { ok: true, echo: body, requestId: msg.id }); return; }
    if (latest.protocolResponses && Object.prototype.hasOwnProperty.call(latest.protocolResponses, msg.path)) {
      const r = latest.protocolResponses[msg.path];
      respond(msg.id, r.status || 200, r.body || {});
      return;
    }
    if (msg.path === '/hang') return;
    respond(msg.id, 404, { ok: false, error: { code: 'unsupported', message: 'not found' } });
  });
};
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const idx = buffer.indexOf('\\n');
    if (idx === -1) break;
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { log({ event: 'bad-input' }); continue; }
    if (!msg || typeof msg !== 'object') continue;
    if (msg.type === 'ack' || msg.type === 'event_ack') {
      const eventId = msg.eventId || msg.id || '';
      const cursor = msg.cursor;
      log({ event: 'ack', eventId, cursor });
      let matched = null;
      for (const [id, p] of pending) {
        if ((eventId && id === eventId) || (!eventId && cursor && p.cursor === String(cursor))) { matched = [id, p]; break; }
      }
      if (matched) {
        pending.delete(matched[0]);
        if (matched[1].cursor) {
          try { fs.mkdirSync(path.dirname(cursorFile), { recursive: true }); fs.writeFileSync(cursorFile, JSON.stringify({ cursor: matched[1].cursor })); } catch {}
          log({ event: 'cursor', cursor: matched[1].cursor });
        }
      }
      continue;
    }
    if (msg.id) handleRequest(msg);
  }
});
process.stdin.on('end', () => { log({ event: 'stdin-end' }); process.exit(0); });
const stop = (signal) => { log({ event: 'stop', signal }); process.exit(0); };
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
const emitEvent = (spec) => {
  const eventId = spec.eventId || ('evt-' + (++emitted) + '-' + process.pid);
  const frame = { type: 'event', eventId, event: spec.event, data: spec.data };
  if (spec.cursor !== undefined && spec.cursor !== null) frame.cursor = String(spec.cursor);
  if (frame.cursor !== undefined) pending.set(eventId, { event: spec.event, data: spec.data, cursor: frame.cursor, at: Date.now() });
  writeFrame(frame);
  log({ event: 'emit', eventId, eventName: spec.event, cursor: frame.cursor || null, data: spec.data });
};
const poll = () => {
  const cfg = readConfig();
  try {
    if (fs.existsSync(CONTROL_FILE)) {
      const raw = fs.readFileSync(CONTROL_FILE, 'utf8');
      const lines = raw.split('\\n');
      for (let i = controlOffset; i < lines.length - 1; i += 1) {
        const line = lines[i].trim(); if (!line) continue;
        let cmd; try { cmd = JSON.parse(line); } catch { continue; }
        if (cmd.cmd === 'event') emitEvent(cmd);
        else if (cmd.cmd === 'crash') { log({ event: 'crash' }); process.exit(3); }
        else if (cmd.cmd === 'stderr') { process.stderr.write(String(cmd.text || '') + '\\n'); }
        else if (cmd.cmd === 'stdout') { process.stdout.write(String(cmd.text || '') + '\\n'); }
        else if (cmd.cmd === 'exit') { log({ event: 'exit', code: cmd.code ?? 0 }); process.exit(cmd.code ?? 0); }
      }
      controlOffset = Math.max(0, lines.length - 1);
    }
  } catch {}
  const ackTimeout = typeof cfg.ackTimeoutMs === 'number' ? cfg.ackTimeoutMs : 400;
  for (const [id, p] of [...pending]) {
    if (Date.now() - p.at < ackTimeout) continue;
    if (cfg.replayUnacked === false) continue;
    pending.delete(id);
    log({ event: 'replay', eventId: id, cursor: p.cursor });
    emitEvent({ event: p.event, data: p.data, cursor: p.cursor });
  }
};
const cfg0 = readConfig();
const start = () => {
  writeFrame({ type: 'ready' });
  log({ event: 'ready' });
  setInterval(poll, 20);
};
schedule(cfg0.startDelayMs || 0, start);
`;
  writeFileSync(script, source);

  const aliasControlFile = (alias: string) => path.join(dir, `fake-worker.${safeAlias(alias)}.control.jsonl`);
  const aliasConfigFile = (alias: string) => path.join(dir, `fake-worker.${safeAlias(alias)}.config.json`);
  const appendControl = (alias: string, command: Record<string, unknown>) => {
    appendFileSync(aliasControlFile(alias), `${JSON.stringify(command)}\n`);
  };
  const env: FakeWorkerEnv = {
    dir,
    script,
    controlFile,
    configFile,
    readLog: (alias) => {
      const files = alias
        ? [path.join(dir, `fake-worker.${safeAlias(alias)}.log`)]
        : readdirSync(dir).filter((name) => /^fake-worker\..+\.log$/.test(name)).map((name) => path.join(dir, name));
      const records: any[] = [];
      for (const file of files) {
        if (!existsSync(file)) continue;
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            records.push(JSON.parse(line));
          } catch {
            // 忽略半截日志行
          }
        }
      }
      return alias ? records : records.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
    },
    clearLog: (alias) => {
      if (alias) {
        const file = path.join(dir, `fake-worker.${safeAlias(alias)}.log`);
        if (existsSync(file)) writeFileSync(file, '');
        return;
      }
      for (const name of readdirSync(dir).filter((item) => /^fake-worker\..+\.log$/.test(item))) {
        writeFileSync(path.join(dir, name), '');
      }
    },
    setConfig: (patch, alias) => {
      const target = alias ? aliasConfigFile(alias) : configFile;
      const base = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8')) : env.getConfig(alias);
      writeFileSync(target, JSON.stringify({ ...base, ...patch }, null, 2));
    },
    getConfig: (alias) => {
      if (alias && existsSync(aliasConfigFile(alias))) {
        return JSON.parse(readFileSync(aliasConfigFile(alias), 'utf8')) as Record<string, unknown>;
      }
      return JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
    },
    emitEvent: (alias, input) => appendControl(alias, { cmd: 'event', ...input }),
    crash: (alias) => appendControl(alias, { cmd: 'crash' }),
    stderr: (alias, text) => appendControl(alias, { cmd: 'stderr', text }),
    rawStdout: (alias, text) => appendControl(alias, { cmd: 'stdout', text }),
  };
  // 清理测试临时目录时由调用方 rmSync(env.dir)；这里保证首次 alias 目录为 0700 风格不涉及敏感数据。
  return env;
}
