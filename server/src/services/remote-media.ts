import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { unprocessable } from '../domain/errors.js';

export interface RemoteMediaDownload {
  bytes: Buffer;
  contentType: string;
  finalUrl: string;
}

export interface RemoteMediaOptions {
  maxBytes: number;
  timeoutMs?: number;
  /** 仅用于单元测试的内网放行开关；HTTP API 禁止使用。 */
  allowPrivateForTests?: boolean;
}

function ipv4Blocked(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && parts[2] === 0) ||
    (a === 192 && b === 0 && parts[2] === 2) ||
    (a === 192 && b === 88 && parts[2] === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && parts[2] === 100) ||
    (a === 203 && b === 0 && parts[2] === 113) ||
    a >= 224
  );
}

function ipv6Blocked(raw: string): boolean {
  const ip = raw.toLowerCase().split('%')[0];
  if (ip === '::' || ip === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return ipv4Blocked(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mappedHex) {
    const high = parseInt(mappedHex[1], 16);
    const low = parseInt(mappedHex[2], 16);
    return ipv4Blocked(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  const first = parseInt(ip.split(':')[0] || '0', 16);
  // 仅允许全球单播 2000::/3，并排除文档地址、6to4、Teredo 等特殊范围。
  if (first < 0x2000 || first > 0x3fff) return true;
  if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0') || ip.startsWith('2002:')) return true;
  if (/^2001:(?:[0-9a-f]{1,4}:)?(?:10|1|2|3)[0-9a-f]{2}:/i.test(ip)) return true;
  return false;
}

export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return ipv4Blocked(address);
  if (family === 6) return ipv6Blocked(address);
  return true;
}

async function resolveTarget(url: URL, allowPrivateForTests: boolean): Promise<{ address: string; family: number }> {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new Error('远程媒体 URL 缺少主机名');
  if (!allowPrivateForTests && (host === 'localhost' || host.endsWith('.localhost'))) {
    throw new Error('禁止访问本机或内网地址');
  }
  if (net.isIP(host)) {
    const family = net.isIP(host);
    if (!allowPrivateForTests && isBlockedAddress(host)) throw new Error('禁止访问本机或内网地址');
    return { address: host, family };
  }
  let results: Array<{ address: string; family: number }>;
  try {
    results = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error('远程媒体主机名解析失败');
  }
  if (results.length === 0) throw new Error('远程媒体主机名解析失败');
  if (!allowPrivateForTests && results.some((item) => isBlockedAddress(item.address))) {
    throw new Error('禁止访问本机或内网地址');
  }
  return { address: results[0].address, family: results[0].family };
}

function validateHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('远程媒体 URL 不合法');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('远程媒体仅支持 http(s)');
  if (url.username || url.password) throw new Error('远程媒体 URL 不能包含凭证');
  return url;
}

async function requestOnce(
  url: URL,
  options: { maxBytes: number; timeoutMs: number; allowPrivateForTests: boolean },
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; bytes: Buffer }> {
  const target = await resolveTarget(url, options.allowPrivateForTests);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishError = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const finishOk = (value: { statusCode: number; headers: http.IncomingHttpHeaders; bytes: Buffer }): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const lib = url.protocol === 'https:' ? https : http;
    const lookup = ((_hostname: string, lookupOptions: any, callback: any) => {
      if (typeof lookupOptions === 'function') {
        callback = lookupOptions;
        lookupOptions = {};
      }
      if (lookupOptions?.all) callback(null, [{ address: target.address, family: target.family }]);
      else callback(null, target.address, target.family);
    }) as any;
    const request = lib.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        'user-agent': 'wx-bridge/0.1 remote-media',
        accept: '*/*',
        'accept-encoding': 'identity',
      },
      servername: url.protocol === 'https:' ? url.hostname : undefined,
      lookup,
      timeout: options.timeoutMs,
    }, (response) => {
      const statusCode = response.statusCode ?? 0;
      const headers = response.headers;
      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        response.resume();
        finishOk({ statusCode, headers, bytes: Buffer.alloc(0) });
        return;
      }
      if (statusCode < 200 || statusCode >= 300) {
        response.resume();
        finishError(new Error(`远程媒体服务器返回 HTTP ${statusCode}`));
        return;
      }
      const length = Number(headers['content-length'] || 0);
      if (Number.isFinite(length) && length > options.maxBytes) {
        response.destroy();
        finishError(new Error(`远程媒体超过大小上限 ${options.maxBytes} 字节`));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > options.maxBytes) {
          response.destroy();
          finishError(new Error(`远程媒体超过大小上限 ${options.maxBytes} 字节`));
          return;
        }
        chunks.push(buffer);
      });
      response.on('end', () => finishOk({ statusCode, headers, bytes: Buffer.concat(chunks) }));
      response.on('error', (error) => finishError(new Error(`读取远程媒体失败：${error.message}`)));
    });
    request.on('timeout', () => request.destroy(new Error('远程媒体下载超时')));
    request.on('error', (error) => finishError(new Error(`远程媒体下载失败：${error.message}`)));
    request.end();
  });
}

/** 下载 OneBot 媒体段的远程 http(s) URL：DNS 解析后固定公网地址连接、重定向逐跳校验并限制大小/超时。 */
export async function downloadRemoteMedia(rawUrl: string, options: RemoteMediaOptions): Promise<RemoteMediaDownload> {
  const maxBytes = Math.max(1, Math.floor(options.maxBytes));
  const timeoutMs = options.timeoutMs ?? 15_000;
  const allowPrivateForTests = Boolean(options.allowPrivateForTests);
  let current = validateHttpUrl(rawUrl);
  for (let hop = 0; hop <= 3; hop += 1) {
    let result: { statusCode: number; headers: http.IncomingHttpHeaders; bytes: Buffer };
    try {
      result = await requestOnce(current, { maxBytes, timeoutMs, allowPrivateForTests });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('禁止访问')) throw unprocessable('remote_media_blocked', error.message);
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      const location = result.headers.location;
      if (!location || Array.isArray(location)) throw new Error('远程媒体重定向缺少 Location');
      if (hop === 3) throw new Error('远程媒体重定向次数超过限制');
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new Error('远程媒体重定向地址不合法');
      }
      current = validateHttpUrl(next.toString());
      continue;
    }
    const contentType = String(result.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    return { bytes: result.bytes, contentType, finalUrl: current.toString() };
  }
  throw new Error('远程媒体重定向次数超过限制');
}
