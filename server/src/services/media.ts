import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unprocessable } from '../domain/errors.js';
import type { OutboxKind } from '../domain/types.js';

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const BLOCKED_FILE_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.scr', '.pif', '.ps1', '.vbs', '.js', '.mjs', '.cjs',
  '.sh', '.bash', '.zsh', '.command', '.app', '.dmg', '.pkg', '.deb', '.rpm', '.apk', '.jar',
]);

export interface ResolvedMedia {
  kind: Exclude<OutboxKind, 'text'>;
  path: string;
  name: string;
  size: number;
  sha256: string;
}

function isInsideRoot(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * 校验外发媒体路径：必须在允许的根目录内（解析 symlink 后），文件存在、非空、非可执行扩展名，
 * 图片只允许常见格式，同时返回 sha256 供重复/群发守卫使用。
 */
export function resolveSendableMedia(
  rawPath: string,
  kind: Exclude<OutboxKind, 'text'>,
  allowedRoots: string[],
  maxBytes: number,
): ResolvedMedia {
  const raw = String(rawPath ?? '').trim();
  if (!raw) throw unprocessable('missing_media_path', '媒体消息必须提供 mediaPath');
  let realFile: string;
  try {
    realFile = fs.realpathSync(path.resolve(raw));
  } catch {
    throw unprocessable('media_not_found', '媒体文件不存在');
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realFile);
  } catch {
    throw unprocessable('media_not_found', '媒体文件不存在');
  }
  if (!stat.isFile()) throw unprocessable('media_not_file', '媒体路径必须是普通文件');
  const roots = allowedRoots.map((root) => {
    try {
      return fs.realpathSync(path.resolve(root));
    } catch {
      return path.resolve(root);
    }
  });
  if (!roots.some((root) => isInsideRoot(root, realFile))) {
    throw unprocessable('media_path_not_allowed', '媒体路径不在允许的目录内（仅限 Agent 工作目录与媒体目录）');
  }
  if (stat.size <= 0) throw unprocessable('empty_media', '媒体文件不能为空');
  if (stat.size > maxBytes) {
    throw unprocessable('media_too_large', `媒体文件超过上限 ${maxBytes} 字节`, { maxBytes, size: stat.size });
  }
  const ext = path.extname(realFile).toLowerCase();
  const name = path.basename(realFile);
  if (kind === 'image' && !IMAGE_EXTENSIONS.has(ext)) {
    throw unprocessable('unsupported_image_type', '图片仅支持 jpg/jpeg/png/gif/webp', { extension: ext });
  }
  if (kind === 'file' && BLOCKED_FILE_EXTENSIONS.has(ext)) {
    throw unprocessable('unsupported_file_type', `出于安全考虑不支持外发 ${ext || '无扩展名'} 文件`, { extension: ext });
  }
  const sha256 = createHash('sha256').update(fs.readFileSync(realFile)).digest('hex');
  return { kind, path: realFile, name, size: stat.size, sha256 };
}
