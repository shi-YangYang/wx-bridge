import fs from 'node:fs';
import path from 'node:path';
import type { AgentToolContext, AgentToolDefinition, JsonObject } from './types.js';
import { toolArgNumber, toolArgString, truncateText } from './types.js';
import type { WxToolDeps } from './wx-tools.js';

const AVATAR_KINDS = ['self', 'contact', 'group'] as const;
type AvatarKind = (typeof AVATAR_KINDS)[number];

const ZIP_SAFETY_MIN_BYTES = 200 * 1024 * 1024;
const MAX_SEGMENT_LENGTH = 64;
const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'video/mp4': '.mp4',
};

let lastTimestamp = 0;

function json(value: unknown): string {
  return truncateText(JSON.stringify(value), 12_000);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizeContentType(value: unknown): string {
  if (typeof value !== 'string') return 'application/octet-stream';
  const base = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base) ? base : 'application/octet-stream';
}

function safeFilenameExtension(filename: unknown): string | null {
  if (typeof filename !== 'string' || !filename.trim()) return null;
  const base = path.posix.basename(filename.replace(/\\/g, '/'));
  const ext = path.posix.extname(base).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : null;
}

function extensionFor(contentType: string, filename?: unknown): string {
  return safeFilenameExtension(filename) ?? MIME_EXTENSIONS[contentType] ?? '.bin';
}

function safeSegment(value: string, fallback = 'item', maxLength = MAX_SEGMENT_LENGTH): string {
  const normalized = value.normalize('NFKC');
  const safe = normalized
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, maxLength);
  return safe || fallback;
}

function validateIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} 不能为空`);
  if (trimmed.length > 512) throw new Error(`${label} 过长`);
  if (/[\0\r\n]/.test(trimmed)) throw new Error(`${label} 包含非法字符`);
  const normalized = trimmed.replace(/\\/g, '/');
  if (
    normalized === '.' || normalized === '..'
    || normalized.startsWith('/')
    || /^[A-Za-z]:/.test(normalized)
    || normalized.split('/').some((segment) => segment === '..')
  ) {
    throw new Error(`${label} 包含非法路径字符`);
  }
  return trimmed;
}

function requiredIdentifier(args: JsonObject, key: string): string {
  const raw = toolArgString(args, key);
  if (raw === undefined) throw new Error(`缺少参数 ${key}`);
  return validateIdentifier(raw, key);
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`参数 ${key} 必须是布尔值`);
  return value;
}

function decodeBase64(value: unknown, label: string): Buffer {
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

function assertWithinSize(bytes: Buffer, maxBytes: number, label: string): void {
  if (bytes.length > maxBytes) {
    throw new Error(`${label}大小 ${bytes.length} 字节，超过上限 ${maxBytes} 字节`);
  }
}

interface MediaPayload {
  contentBase64: string;
  contentType: string;
  filename?: string;
}

function mediaFromResult(result: Record<string, unknown>, label: string): MediaPayload {
  const media = asRecord(result.media);
  if (!media) throw new Error(`${label}结果缺少 media`);
  if (typeof media.contentBase64 !== 'string' || !media.contentBase64.trim()) {
    throw new Error(`${label}结果缺少 media.contentBase64`);
  }
  const payload: MediaPayload = {
    contentBase64: media.contentBase64,
    contentType: normalizeContentType(media.contentType),
  };
  if (typeof media.filename === 'string' && media.filename.trim()) payload.filename = media.filename;
  return payload;
}

function workspaceRoot(workspace: string): string {
  const root = path.resolve(workspace);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return fs.realpathSync(root);
}

function assertInside(root: string, target: string, label: string): void {
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label}必须位于 Agent 工作目录内`);
  }
}

function splitSafeRelativePath(relativePath: string, label: string): string[] {
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')) {
    throw new Error(`${label}路径非法`);
  }
  if (relativePath.startsWith('/') || path.posix.isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) {
    throw new Error(`${label}不能是绝对路径`);
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`${label}路径非法`);
  }
  return segments;
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function writeWorkspaceFile(workspace: string, relativePath: string, bytes: Buffer): string {
  const segments = splitSafeRelativePath(relativePath, '保存');
  if (segments[0] !== 'inbox') throw new Error('只能写入 Agent 工作目录的 inbox 子目录');
  const root = workspaceRoot(workspace);
  let directory = root;
  for (const segment of segments.slice(0, -1)) {
    directory = path.join(directory, segment);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const actualDirectory = fs.realpathSync(directory);
    assertInside(root, actualDirectory, '保存路径');
    directory = actualDirectory;
  }
  const fileName = segments[segments.length - 1]!;
  const target = path.join(directory, fileName);
  assertInside(root, target, '保存路径');
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error('保存路径不能是符号链接');
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }
  fs.writeFileSync(target, bytes, { mode: 0o600 });
  return segments.join('/');
}

function nextTimestamp(): string {
  const now = Date.now();
  lastTimestamp = now > lastTimestamp ? now : lastTimestamp + 1;
  return String(lastTimestamp);
}

function camelizeKey(key: string): string {
  return key.replace(/_+([A-Za-z0-9])/g, (_match, character: string) => character.toUpperCase());
}

function camelizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeValue);
  const record = asRecord(value);
  if (!record) return value;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (entry === undefined) continue;
    const camelKey = camelizeKey(key);
    if (camelKey === '__proto__' || camelKey === 'prototype' || camelKey === 'constructor') continue;
    output[camelKey] = camelizeValue(entry);
  }
  return output;
}

function payloadFromArgs(args: JsonObject): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const camelKey = camelizeKey(key);
    if (camelKey === '__proto__' || camelKey === 'prototype' || camelKey === 'constructor') continue;
    output[camelKey] = camelizeValue(value);
  }
  return output;
}

function redactBinary(value: unknown, depth = 0): unknown {
  if (depth > 10) return '[truncated]';
  if (Array.isArray(value)) return value.map((entry) => redactBinary(entry, depth + 1));
  const record = asRecord(value);
  if (record) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (key.toLowerCase() === 'contentbase64') {
        if (typeof entry === 'string') {
          output.content_bytes = Buffer.from(entry, 'base64').length;
        }
        continue;
      }
      output[key] = redactBinary(entry, depth + 1);
    }
    return output;
  }
  if (typeof value === 'string' && value.length > 2000) return truncateText(value, 2000);
  return value;
}

function summarizeResult(result: Record<string, unknown>): Record<string, unknown> {
  const redacted = redactBinary(result);
  return asRecord(redacted) ?? { result: redacted };
}

function safeMomentFilePath(rawName: unknown, index: number): { name: string; relativePath: string } {
  if (typeof rawName !== 'string') throw new Error(`files[${index}].name 必须是字符串`);
  const original = rawName.trim();
  if (!original) throw new Error(`files[${index}].name 不能为空`);
  if (original.includes('\0')) throw new Error(`files[${index}].name 包含非法字符`);
  const normalized = original.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || path.isAbsolute(normalized)) {
    throw new Error(`files[${index}].name 不能是绝对路径`);
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`files[${index}].name 路径非法`);
  }
  const safeSegments = segments.map((segment) => safeSegment(segment, 'file', 80));
  return { name: original, relativePath: safeSegments.join('/') };
}

function saveMediaPayload(
  deps: WxToolDeps,
  relativePath: string,
  media: MediaPayload,
  maxBytes: number,
  label: string,
): { savedPath: string; contentType: string; size: number } {
  const bytes = decodeBase64(media.contentBase64, label);
  assertWithinSize(bytes, maxBytes, label);
  const savedPath = writeWorkspaceFile(deps.config.agentWorkspace, relativePath, bytes);
  return { savedPath, contentType: media.contentType, size: bytes.length };
}

/** 下载头像、表情预览、朋友圈媒体、群二维码与收藏媒体到 Agent 工作区；不向模型返回二进制内容。 */
export function createWxAssetTools(deps: WxToolDeps): AgentToolDefinition[] {
  const getAvatar: AgentToolDefinition = {
    name: 'wx_get_avatar',
    description:
      'Download a WeChat avatar image (self, a contact, or a group) into the agent workspace inbox. Returns the relative saved_path, content_type, and byte size; the image bytes are not returned inline.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: [...AVATAR_KINDS],
          default: 'contact',
          description: 'Avatar owner kind: self, contact, or group. Defaults to contact.',
        },
        target: {
          type: 'string',
          description: 'Contact wxid or group ID. Required when kind is contact or group; omit for self.',
        },
      },
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const rawKind = args.kind;
      let kind: AvatarKind = 'contact';
      if (rawKind !== undefined && rawKind !== null) {
        if (typeof rawKind !== 'string' || !AVATAR_KINDS.includes(rawKind as AvatarKind)) {
          throw new Error('kind 必须是 self、contact 或 group');
        }
        kind = rawKind as AvatarKind;
      }
      const target = kind === 'self' ? undefined : requiredIdentifier(args, 'target');
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.fetchAvatar !== 'function') {
        throw new Error('当前适配器不支持头像获取（仅 Native API）');
      }
      const avatar = await adapter.fetchAvatar(context.account, target ? { kind, target } : { kind });
      if (!Buffer.isBuffer(avatar.bytes)) throw new Error('头像响应缺少二进制数据');
      const contentType = normalizeContentType(avatar.contentType);
      const bytes = avatar.bytes;
      assertWithinSize(bytes, deps.config.mediaMaxBytes, '头像文件');
      const ext = extensionFor(contentType);
      const savedPath = writeWorkspaceFile(
        deps.config.agentWorkspace,
        `inbox/avatar-${safeSegment(kind)}-${safeSegment(target ?? 'self')}${ext}`,
        bytes,
      );
      return json({ saved_path: savedPath, content_type: contentType, size: bytes.length });
    },
  };

  const getStickerPreview: AgentToolDefinition = {
    name: 'wx_get_sticker_preview',
    description:
      'Download the preview image of a saved sticker into the agent workspace inbox. Returns the relative saved_path, content_type, and byte size; the image bytes are not returned inline.',
    parameters: {
      type: 'object',
      properties: {
        sticker_id: {
          type: 'string',
          description: 'Sticker ID returned by wx_list_stickers.',
        },
      },
      required: ['sticker_id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const stickerId = requiredIdentifier(args, 'sticker_id');
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.previewSticker !== 'function') {
        throw new Error('当前适配器不支持表情预览（仅 Native API）');
      }
      const preview = await adapter.previewSticker(context.account, stickerId);
      if (!Buffer.isBuffer(preview.bytes)) throw new Error('表情预览响应缺少二进制数据');
      const contentType = normalizeContentType(preview.contentType);
      const bytes = preview.bytes;
      assertWithinSize(bytes, deps.config.mediaMaxBytes, '表情预览文件');
      const ext = extensionFor(contentType);
      const savedPath = writeWorkspaceFile(
        deps.config.agentWorkspace,
        `inbox/sticker-${safeSegment(stickerId)}${ext}`,
        bytes,
      );
      return json({ saved_path: savedPath, content_type: contentType, size: bytes.length });
    },
  };

  const getMomentMedia: AgentToolDefinition = {
    name: 'wx_get_moment_media',
    description:
      'Download one media item from a Moments post into the agent workspace inbox. Returns the relative saved_path, content_type, and byte size; the media bytes are not returned inline.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Moments post ID returned by wx_moments.' },
        index: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Zero-based media index within the post. Defaults to 0.',
        },
        thumb: {
          type: 'boolean',
          description: 'Optional: request the thumbnail instead of the original media.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const id = requiredIdentifier(args, 'id');
      const index = toolArgNumber(args, 'index', 0) ?? 0;
      if (!Number.isInteger(index) || index < 0) throw new Error('index 必须是非负整数');
      const thumb = optionalBoolean(args, 'thumb');
      const payload: Record<string, unknown> = { id, index };
      if (thumb !== undefined) payload.thumb = thumb;
      const result = await deps.social.perform(context.accountId, 'moments', 'media', payload);
      const media = mediaFromResult(result, '朋友圈媒体');
      const ext = extensionFor(media.contentType, media.filename);
      const saved = saveMediaPayload(
        deps,
        `inbox/moment-${safeSegment(id)}-${index}${ext}`,
        media,
        deps.config.mediaMaxBytes,
        '朋友圈媒体文件',
      );
      return json({ saved_path: saved.savedPath, content_type: saved.contentType, size: saved.size });
    },
  };

  const downloadMoments: AgentToolDefinition = {
    name: 'wx_download_moments',
    description:
      'Download one or more Moments posts as a ZIP archive or as individual files into the agent workspace inbox. Supports dry_run to preview the result summary without saving files. Returns relative saved_path(s), files, and total_size; never returns base64 bytes.',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 50,
          description: 'Moments post IDs to download (1–50).',
        },
        format: {
          type: 'string',
          enum: ['zip', 'dir'],
          default: 'zip',
          description: 'Download format: one ZIP archive or individual files. Defaults to zip.',
        },
        thumb: {
          type: 'boolean',
          description: 'Optional: download thumbnails instead of originals when supported.',
        },
        dry_run: {
          type: 'boolean',
          description: 'Optional: only return a summary of what would be downloaded; do not write files.',
        },
      },
      required: ['ids'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const rawIds = args.ids;
      if (!Array.isArray(rawIds)) throw new Error('ids 必须是字符串数组');
      if (rawIds.length < 1 || rawIds.length > 50) throw new Error('ids 数量必须在 1–50 之间');
      const ids = rawIds.map((item, index) => validateIdentifier(item, `ids[${index}]`));
      const rawFormat = args.format;
      let format: 'zip' | 'dir' = 'zip';
      if (rawFormat !== undefined && rawFormat !== null) {
        if (rawFormat !== 'zip' && rawFormat !== 'dir') throw new Error("format 必须是 'zip' 或 'dir'");
        format = rawFormat;
      }
      const thumb = optionalBoolean(args, 'thumb');
      const dryRun = optionalBoolean(args, 'dry_run');
      const payload: Record<string, unknown> = { ids, format };
      if (thumb !== undefined) payload.thumb = thumb;
      if (dryRun !== undefined) payload.dryRun = dryRun;
      const result = await deps.social.perform(context.accountId, 'moments', 'download', payload);
      if (dryRun === true) {
        return json({ ...summarizeResult(result), dry_run: true });
      }
      const timestamp = nextTimestamp();
      if (format === 'zip') {
        const media = mediaFromResult(result, '朋友圈下载');
        const bytes = decodeBase64(media.contentBase64, '朋友圈压缩包');
        const zipLimit = Math.max(deps.config.mediaMaxBytes, ZIP_SAFETY_MIN_BYTES);
        assertWithinSize(bytes, zipLimit, '朋友圈压缩包');
        const savedPath = writeWorkspaceFile(
          deps.config.agentWorkspace,
          `inbox/moments-${timestamp}.zip`,
          bytes,
        );
        const name = media.filename ?? 'moments.zip';
        return json({
          saved_path: savedPath,
          saved_paths: [savedPath],
          format: 'zip',
          content_type: media.contentType,
          size: bytes.length,
          files: [{ name, saved_path: savedPath, size: bytes.length }],
          total_size: bytes.length,
        });
      }
      const rawFiles = result.files;
      if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
        throw new Error('朋友圈下载结果缺少可保存的文件');
      }
      const validated = rawFiles.map((entry, index) => {
        const record = asRecord(entry);
        if (!record) throw new Error(`files[${index}] 必须是对象`);
        const file = safeMomentFilePath(record.name, index);
        const bytes = decodeBase64(record.contentBase64, `files[${index}].contentBase64`);
        assertWithinSize(bytes, deps.config.mediaMaxBytes, `朋友圈文件 ${file.name}`);
        return { ...file, bytes };
      });
      const totalSize = validated.reduce((sum, file) => sum + file.bytes.length, 0);
      const zipLimit = Math.max(deps.config.mediaMaxBytes, ZIP_SAFETY_MIN_BYTES);
      if (totalSize > zipLimit) {
        throw new Error(`朋友圈文件总大小 ${totalSize} 字节，超过上限 ${zipLimit} 字节`);
      }
      const uniquePaths = new Set<string>();
      for (const file of validated) {
        if (uniquePaths.has(file.relativePath)) {
          throw new Error(`朋友圈文件保存路径重复：${file.relativePath}`);
        }
        uniquePaths.add(file.relativePath);
      }
      const basePath = `inbox/moments-${timestamp}`;
      const savedFiles = validated.map((file) => {
        const savedPath = writeWorkspaceFile(
          deps.config.agentWorkspace,
          `${basePath}/${file.relativePath}`,
          file.bytes,
        );
        return { name: file.name, saved_path: savedPath, size: file.bytes.length };
      });
      return json({
        saved_path: basePath,
        saved_paths: savedFiles.map((file) => file.saved_path),
        format: 'dir',
        files: savedFiles,
        total_size: totalSize,
      });
    },
  };

  const getGroupQr: AgentToolDefinition = {
    name: 'wx_get_group_qr',
    description:
      'Download a group QR code image into the agent workspace inbox. Returns the relative saved_path, content_type, byte size, and group_id; the image bytes are not returned inline.',
    parameters: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: 'Group ID, such as room_xxx@chatroom.' },
      },
      required: ['group_id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const groupId = requiredIdentifier(args, 'group_id');
      const result = await deps.social.perform(context.accountId, 'groups', 'qr-code', { id: groupId });
      const media = mediaFromResult(result, '群二维码');
      const ext = extensionFor(media.contentType, media.filename);
      const saved = saveMediaPayload(
        deps,
        `inbox/group-qr-${safeSegment(groupId)}${ext}`,
        media,
        deps.config.mediaMaxBytes,
        '群二维码文件',
      );
      return json({
        saved_path: saved.savedPath,
        content_type: saved.contentType,
        size: saved.size,
        group_id: groupId,
      });
    },
  };

  const getFavoriteMedia: AgentToolDefinition = {
    name: 'wx_get_favorite_media',
    description:
      'Download media from a WeChat favorite item into the agent workspace inbox. Optional fields such as item, quality, and cached_only are forwarded to the native favorites media endpoint. Returns the relative saved_path, content_type, and byte size; the media bytes are not returned inline.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Favorite item ID returned by wx_native_protocol favorites list/get.' },
        item: { type: 'string', description: 'Optional data item ID within the favorite.' },
        quality: {
          type: 'string',
          enum: ['best', 'thumbnail', 'original'],
          description: 'Optional copy quality passed to the native endpoint.',
        },
        cached_only: {
          type: 'boolean',
          description: 'Optional: use only already cached media; forwarded as cachedOnly.',
        },
      },
      required: ['id'],
      additionalProperties: true,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const id = requiredIdentifier(args, 'id');
      const payload = payloadFromArgs(args);
      payload.id = id;
      const result = await deps.social.perform(context.accountId, 'native/favorites', 'media', payload);
      const media = mediaFromResult(result, '收藏媒体');
      const ext = extensionFor(media.contentType, media.filename);
      const saved = saveMediaPayload(
        deps,
        `inbox/favorite-${safeSegment(id)}${ext}`,
        media,
        deps.config.mediaMaxBytes,
        '收藏媒体文件',
      );
      return json({ saved_path: saved.savedPath, content_type: saved.contentType, size: saved.size });
    },
  };

  return [getAvatar, getStickerPreview, getMomentMedia, downloadMoments, getGroupQr, getFavoriteMedia];
}
