import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { resolveSendableMedia } from '../services/media.js';
import { truncateText } from './types.js';

export function jsonOutput(value: unknown): string {
  return truncateText(JSON.stringify(value), 12_000);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function normalizeContentType(value: unknown): string {
  if (typeof value !== 'string') return 'application/octet-stream';
  const base = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base) ? base : 'application/octet-stream';
}

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'application/octet-stream': '.bin',
};

export function extensionFor(contentType: string, filename?: unknown): string {
  if (typeof filename === 'string' && filename.trim()) {
    const ext = path.posix.extname(path.posix.basename(filename.replace(/\\/g, '/'))).toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  }
  return MIME_EXTENSIONS[contentType] ?? '.bin';
}

export function safeSegment(value: string, fallback = 'item', maxLength = 80): string {
  const normalized = value.normalize('NFKC');
  const safe = normalized
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, maxLength);
  return safe || fallback;
}

export function decodeBase64(value: unknown, label: string): Buffer {
  if (typeof value !== 'string') throw new Error(`${label}缺少 Base64 数据`);
  const compact = value.replace(/\s+/g, '');
  if (!compact) throw new Error(`${label}为空`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new Error(`${label}不是有效的 Base64`);
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.length === 0) throw new Error(`${label}为空`);
  return bytes;
}

export function splitSafeRelativePath(relativePath: string): string[] {
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')) {
    throw new Error('保存路径非法');
  }
  if (relativePath.startsWith('/') || path.posix.isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) {
    throw new Error('保存路径必须位于 Agent 工作目录内');
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('保存路径非法');
  }
  return segments;
}

function assertInside(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('保存路径必须位于 Agent 工作目录内');
  }
}

/** 写入 Agent 工作目录内的相对路径；逐级拒绝符号链接与路径穿越，返回规范化相对路径。 */
export function saveWorkspaceFile(workspace: string, relativePath: string, bytes: Buffer): string {
  const segments = splitSafeRelativePath(relativePath);
  const root = path.resolve(workspace);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const realRoot = fs.realpathSync(root);
  let directory = realRoot;
  for (const segment of segments.slice(0, -1)) {
    directory = path.join(directory, segment);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const realDirectory = fs.realpathSync(directory);
    assertInside(realRoot, realDirectory);
    directory = realDirectory;
  }
  const target = path.join(directory, segments[segments.length - 1]!);
  assertInside(realRoot, target);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error('保存路径不能是符号链接');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT')) throw error;
  }
  fs.writeFileSync(target, bytes, { mode: 0o600 });
  return segments.join('/');
}

let lastTimestamp = 0;
export function uniqueOutputName(prefix: string, suffix = ''): string {
  const now = Date.now();
  lastTimestamp = now > lastTimestamp ? now : lastTimestamp + 1;
  const random = Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
  return `${prefix}-${lastTimestamp}-${random}${suffix}`;
}

export function mediaFromResult(result: Record<string, unknown>, label: string): { base64: string; contentType: string; filename?: string } {
  const media = asRecord(result.media);
  if (!media) throw new Error(`${label}结果缺少 media`);
  if (typeof media.contentBase64 !== 'string' || !media.contentBase64.trim()) {
    throw new Error(`${label}结果缺少 media.contentBase64`);
  }
  return {
    base64: media.contentBase64,
    contentType: normalizeContentType(media.contentType),
    ...(typeof media.filename === 'string' && media.filename.trim() ? { filename: media.filename } : {}),
  };
}

/** 将 Worker 返回的目录文件列表安全写入工作区，保留清洗后的相对子目录并拒绝重名/穿越。 */
export function saveResultFiles(
  workspace: string,
  result: Record<string, unknown>,
  baseRelativePath: string,
  maxFileBytes: number,
  maxTotalBytes: number,
): { savedPath: string; files: Array<{ name: string; saved_path: string; size: number }>; totalSize: number } {
  const rawFiles = result.files;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) throw new Error('下载结果缺少可保存的文件');
  const validated = rawFiles.map((entry, index) => {
    const record = asRecord(entry);
    if (!record) throw new Error(`files[${index}] 必须是对象`);
    if (typeof record.name !== 'string' || !record.name.trim()) throw new Error(`files[${index}].name 不能为空`);
    const normalized = record.name.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || path.posix.isAbsolute(normalized)) {
      throw new Error(`files[${index}].name 不能是绝对路径`);
    }
    const segments = normalized.split('/');
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
      throw new Error(`files[${index}].name 路径非法`);
    }
    const safeRelative = segments.map((segment) => safeSegment(segment, 'file')).join('/');
    const bytes = decodeBase64(record.contentBase64, `files[${index}].contentBase64`);
    if (bytes.length > maxFileBytes) throw new Error(`文件 ${record.name} 超过大小上限 ${maxFileBytes} 字节`);
    return { name: record.name, safeRelative, bytes };
  });
  const totalSize = validated.reduce((sum, file) => sum + file.bytes.length, 0);
  if (totalSize > maxTotalBytes) throw new Error(`下载文件总大小 ${totalSize} 字节，超过上限 ${maxTotalBytes} 字节`);
  const seen = new Set<string>();
  for (const file of validated) {
    if (seen.has(file.safeRelative)) throw new Error(`下载文件保存路径重复：${file.safeRelative}`);
    seen.add(file.safeRelative);
  }
  const base = splitSafeRelativePath(baseRelativePath).join('/');
  const files = validated.map((file) => {
    const savedPath = saveWorkspaceFile(workspace, `${base}/${file.safeRelative}`, file.bytes);
    return { name: file.name, saved_path: savedPath, size: file.bytes.length };
  });
  return { savedPath: base, files, totalSize };
}

export function resolveWorkspaceUpload(
  value: unknown,
  kind: 'image' | 'video' | 'file',
  config: AppConfig,
  label = 'path',
): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 必须是非空字符串`);
  const local = path.isAbsolute(value) ? value : path.resolve(config.agentWorkspace, value);
  return resolveSendableMedia(local, kind, [config.agentWorkspace, config.mediaDir], config.mediaMaxBytes).path;
}

export function payloadWithoutUndefined(entries: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) output[key] = value;
  }
  return output;
}
