import type { AgentToolDefinition, JsonObject } from './types.js';
import { toolArgNumber, toolArgString } from './types.js';
import type { WxToolDeps } from './wx-tools.js';
import {
  asRecord,
  decodeBase64,
  extensionFor,
  jsonOutput,
  mediaFromResult,
  resolveWorkspaceUpload,
  safeSegment,
  saveResultFiles,
  saveWorkspaceFile,
  uniqueOutputName,
} from './wx-tool-utils.js';

const FAVORITES_DIR_TOTAL_MIN_BYTES = 200 * 1024 * 1024;
const FAVORITE_ACTIONS = ['add-note', 'edit-note'] as const;
type FavoriteAction = (typeof FAVORITE_ACTIONS)[number];
const DOWNLOAD_FORMATS = ['zip', 'dir'] as const;
type DownloadFormat = (typeof DOWNLOAD_FORMATS)[number];

function assertKnownArgs(args: JsonObject, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) throw new Error(`不支持的参数 ${key}`);
  }
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`参数 ${key} 必须是布尔值`);
  return value;
}

function optionalWait(args: JsonObject): number | undefined {
  const wait = toolArgNumber(args, 'wait');
  if (wait === undefined) return undefined;
  if (!Number.isInteger(wait) || wait < 0 || wait > 300) throw new Error('wait 必须是 0–300 的整数');
  return wait;
}

function optionalIdempotencyKey(args: JsonObject): string | undefined {
  const key = toolArgString(args, 'idempotency_key', false)?.trim();
  if (!key) return undefined;
  if (/[\0\r\n]/.test(key)) throw new Error('idempotency_key 包含非法字符');
  return key;
}

function parseDownloadFormat(value: unknown): DownloadFormat {
  if (value === undefined || value === null) return 'zip';
  if (typeof value !== 'string' || !DOWNLOAD_FORMATS.includes(value as DownloadFormat)) {
    throw new Error("format 必须是 'zip' 或 'dir'");
  }
  return value as DownloadFormat;
}

function assertMediaSize(bytes: Buffer, maxBytes: number, label: string): void {
  if (bytes.length > maxBytes) {
    throw new Error(`${label}大小 ${bytes.length} 字节，超过上限 ${maxBytes} 字节`);
  }
}

function validateContactId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('contact_id 必须是字符串');
  const trimmed = value.trim();
  if (!trimmed) throw new Error('contact_id 不能为空');
  if (trimmed.length > 512) throw new Error('contact_id 过长');
  if (/[\0\r\n]/.test(trimmed)) throw new Error('contact_id 包含非法字符');
  const normalized = trimmed.replace(/\\/g, '/');
  if (
    normalized === '.'
    || normalized === '..'
    || normalized.startsWith('/')
    || /^[A-Za-z]:/.test(normalized)
    || normalized.split('/').some((segment) => segment === '..')
  ) {
    throw new Error('contact_id 不能是路径');
  }
  return trimmed;
}

function validateOpaqueId(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} 不能为空`);
  if (trimmed.length > 200) throw new Error(`${label} 过长`);
  if (/[\0\r\n]/.test(value)) throw new Error(`${label} 包含非法字符`);
  if (/\s/.test(trimmed)) throw new Error(`${label} 不能包含空白字符`);
  if (trimmed.startsWith('-')) throw new Error(`${label} 不能以 - 开头`);
  return trimmed;
}

function parseFavoriteIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error('ids 必须是字符串数组');
  if (raw.length < 1 || raw.length > 100) throw new Error('ids 数量必须在 1–100 之间');
  return raw.map((item, index) => validateOpaqueId(item, `ids[${index}]`));
}

function redactBinary(value: unknown, depth = 0): unknown {
  if (depth > 20) return '[truncated]';
  if (Array.isArray(value)) return value.map((entry) => redactBinary(entry, depth + 1));
  const record = asRecord(value);
  if (record) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (key.toLowerCase() === 'contentbase64') {
        if (typeof entry === 'string') {
          output.content_bytes = Buffer.from(entry.replace(/\s+/g, ''), 'base64').length;
        }
        continue;
      }
      output[key] = redactBinary(entry, depth + 1);
    }
    return output;
  }
  return value;
}

function summarizeResult(result: Record<string, unknown>): Record<string, unknown> {
  const redacted = redactBinary(result);
  return asRecord(redacted) ?? { result: redacted };
}

/** 个人资料与收藏相关的 Agent 工具；二进制结果只写入工作区 inbox 并返回路径与元数据。 */
export function createWxProfileTools(deps: WxToolDeps): AgentToolDefinition[] {
  const resolveMediaPaths = (
    args: JsonObject,
    key: 'images' | 'videos' | 'files',
    kind: 'image' | 'video' | 'file',
  ): string[] | undefined => {
    const raw = args[key];
    if (raw === undefined || raw === null) return undefined;
    if (!Array.isArray(raw)) throw new Error(`${key} 必须是字符串数组`);
    return raw.map((item, index) => resolveWorkspaceUpload(item, kind, deps.config, `${key}[${index}]`));
  };

  const parseFromMessages = (args: JsonObject): string[] | undefined => {
    const raw = args.from_messages;
    if (raw === undefined || raw === null) return undefined;
    if (!Array.isArray(raw)) throw new Error('from_messages 必须是字符串数组');
    if (raw.length < 1 || raw.length > 100) throw new Error('from_messages 数量必须在 1–100 之间');
    return raw.map((item, index) => validateOpaqueId(item, `from_messages[${index}]`));
  };

  const parseKeep = (args: JsonObject): string[] | undefined => {
    const raw = args.keep;
    if (raw === undefined || raw === null) return undefined;
    if (!Array.isArray(raw)) throw new Error('keep 必须是字符串数组');
    if (raw.length > 100) throw new Error('keep 最多 100 项');
    return raw.map((item, index) => validateOpaqueId(item, `keep[${index}]`));
  };

  const setMyAvatar: AgentToolDefinition = {
    name: 'wx_set_my_avatar',
    description:
      'Set the current account avatar from a local image file inside the agent workspace or media directory. This is a write action: if the outcome is unknown, do not retry blindly—pass idempotency_key for safe retries.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to a local image file inside the agent workspace or media directory.',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional key that prevents duplicate writes.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context): Promise<string> {
      assertKnownArgs(args, ['path', 'idempotency_key']);
      const rawPath = toolArgString(args, 'path')!;
      const resolvedPath = resolveWorkspaceUpload(rawPath, 'image', deps.config);
      const idempotencyKey = optionalIdempotencyKey(args);
      const result = await deps.social.perform(context.accountId, 'native/me', 'avatar-set', {
        path: resolvedPath,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      return jsonOutput(result);
    },
  };

  const getMomentsCover: AgentToolDefinition = {
    name: 'wx_get_moments_cover',
    description:
      'Download the current account Moments cover image into the agent workspace inbox. Returns the relative saved_path, content_type, and byte size; image bytes are never returned inline.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context): Promise<string> {
      assertKnownArgs(args, []);
      const result = await deps.social.perform(context.accountId, 'native/me', 'cover-get', {});
      const media = mediaFromResult(result, '朋友圈封面');
      const bytes = decodeBase64(media.base64, '朋友圈封面');
      assertMediaSize(bytes, deps.config.mediaMaxBytes, '朋友圈封面');
      const ext = extensionFor(media.contentType, media.filename);
      const savedPath = saveWorkspaceFile(
        deps.config.agentWorkspace,
        `inbox/${uniqueOutputName('moments-cover')}${ext}`,
        bytes,
      );
      return jsonOutput({
        saved_path: savedPath,
        content_type: media.contentType,
        size: bytes.length,
      });
    },
  };

  const setMomentsCover: AgentToolDefinition = {
    name: 'wx_set_moments_cover',
    description:
      'Set the current account Moments cover from a local image inside the agent workspace or media directory, optionally with a vertical offset from -1 to 1. Write outcomes may be unknown—do not retry blindly; use idempotency_key for safe retries.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to a local image file inside the agent workspace or media directory.',
        },
        offset: {
          type: 'number',
          minimum: -1,
          maximum: 1,
          description: 'Optional vertical offset from -1 to 1.',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional key that prevents duplicate writes.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context): Promise<string> {
      assertKnownArgs(args, ['path', 'offset', 'idempotency_key']);
      const rawPath = toolArgString(args, 'path')!;
      const resolvedPath = resolveWorkspaceUpload(rawPath, 'image', deps.config);
      const offset = toolArgNumber(args, 'offset');
      if (offset !== undefined && (offset < -1 || offset > 1)) {
        throw new Error('offset 必须在 -1 到 1 之间');
      }
      const idempotencyKey = optionalIdempotencyKey(args);
      const payload: Record<string, unknown> = { path: resolvedPath };
      if (offset !== undefined) payload.offset = offset;
      if (idempotencyKey) payload.idempotencyKey = idempotencyKey;
      const result = await deps.social.perform(context.accountId, 'native/me', 'cover-set', payload);
      return jsonOutput(result);
    },
  };

  const getRemarkImage: AgentToolDefinition = {
    name: 'wx_get_remark_image',
    description:
      'Download the private remark image saved for a contact into the agent workspace inbox. Returns the relative saved_path, content_type, byte size, and contact_id; image bytes are never returned inline.',
    parameters: {
      type: 'object',
      properties: {
        contact_id: {
          type: 'string',
          description: 'Contact ID (wxid) whose remark image should be downloaded.',
        },
      },
      required: ['contact_id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context): Promise<string> {
      assertKnownArgs(args, ['contact_id']);
      const rawContactId = toolArgString(args, 'contact_id')!;
      const contactId = validateContactId(rawContactId);
      const result = await deps.social.perform(context.accountId, 'contacts', 'remark-image', { id: contactId });
      const media = mediaFromResult(result, '联系人备注图片');
      const bytes = decodeBase64(media.base64, '联系人备注图片');
      assertMediaSize(bytes, deps.config.mediaMaxBytes, '联系人备注图片');
      const ext = extensionFor(media.contentType, media.filename);
      const fileName = `${uniqueOutputName(`remark-image-${safeSegment(contactId)}`)}${ext}`;
      const savedPath = saveWorkspaceFile(deps.config.agentWorkspace, `inbox/${fileName}`, bytes);
      return jsonOutput({
        saved_path: savedPath,
        content_type: media.contentType,
        size: bytes.length,
        contact_id: contactId,
      });
    },
  };

  const downloadFavorites: AgentToolDefinition = {
    name: 'wx_download_favorites',
    description:
      'Download one or more WeChat favorite items as a ZIP archive or individual files into the agent workspace inbox (1–100 IDs). Supports standard, cached_only, dry_run (summary only, no files written), and wait. Returns relative saved_path(s), files, and total_size; never returns base64 bytes.',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 100,
          description: 'Favorite item IDs to download (1–100).',
        },
        format: {
          type: 'string',
          enum: [...DOWNLOAD_FORMATS],
          default: 'zip',
          description: 'Download format: one ZIP archive or individual files. Defaults to zip.',
        },
        standard: {
          type: 'boolean',
          description: 'Optional: request the standard (non-original) download when supported.',
        },
        cached_only: {
          type: 'boolean',
          description: 'Optional: use only already cached media; forwarded as cachedOnly.',
        },
        dry_run: {
          type: 'boolean',
          description: 'Optional: only return a redacted summary; do not write files.',
        },
        wait: {
          type: 'integer',
          minimum: 0,
          maximum: 300,
          description: 'Optional maximum seconds to wait for the native download (0–300).',
        },
      },
      required: ['ids'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context): Promise<string> {
      assertKnownArgs(args, ['ids', 'format', 'standard', 'cached_only', 'dry_run', 'wait']);
      const ids = parseFavoriteIds(args.ids);
      const format = parseDownloadFormat(args.format);
      const standard = optionalBoolean(args, 'standard');
      const cachedOnly = optionalBoolean(args, 'cached_only');
      const dryRun = optionalBoolean(args, 'dry_run');
      const wait = optionalWait(args);
      const payload: Record<string, unknown> = { ids, format };
      if (standard !== undefined) payload.standard = standard;
      if (cachedOnly !== undefined) payload.cachedOnly = cachedOnly;
      if (dryRun !== undefined) payload.dryRun = dryRun;
      if (wait !== undefined) payload.wait = wait;
      const result = await deps.social.perform(context.accountId, 'native/favorites', 'download', payload);
      if (dryRun === true) {
        return jsonOutput({ ...summarizeResult(result), dry_run: true });
      }
      const stem = uniqueOutputName('favorites');
      if (format === 'zip') {
        const media = mediaFromResult(result, '收藏下载');
        const bytes = decodeBase64(media.base64, '收藏压缩包');
        assertMediaSize(bytes, deps.config.mediaMaxBytes, '收藏压缩包');
        const savedPath = saveWorkspaceFile(deps.config.agentWorkspace, `inbox/${stem}.zip`, bytes);
        const name = media.filename ?? 'favorites.zip';
        return jsonOutput({
          saved_path: savedPath,
          saved_paths: [savedPath],
          format: 'zip',
          content_type: media.contentType,
          size: bytes.length,
          files: [{ name, saved_path: savedPath, size: bytes.length }],
          total_size: bytes.length,
        });
      }
      const saved = saveResultFiles(
        deps.config.agentWorkspace,
        result,
        `inbox/${stem}`,
        deps.config.mediaMaxBytes,
        Math.max(deps.config.mediaMaxBytes, FAVORITES_DIR_TOTAL_MIN_BYTES),
      );
      return jsonOutput({
        saved_path: saved.savedPath,
        saved_paths: saved.files.map((file) => file.saved_path),
        files: saved.files,
        format: 'dir',
        total_size: saved.totalSize,
      });
    },
  };

  const manageFavorites: AgentToolDefinition = {
    name: 'wx_manage_favorites',
    description:
      'Create or edit a favorite note. add-note always creates a new favorite note (no id/keep). edit-note changes the note with the given id and can replace attachments or keep existing ones. Provide at least one of note, images, videos, files, or from_messages (edit-note also accepts keep). Local media must be inside the agent workspace. Write outcomes may be uncertain—do not retry blindly.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...FAVORITE_ACTIONS],
          description: "'add-note' creates a new favorite note; 'edit-note' edits an existing favorite.",
        },
        id: {
          type: 'string',
          description: 'Favorite item ID. Required for edit-note; not allowed for add-note.',
        },
        note: {
          type: 'string',
          description: 'Note text. For edit-note, an empty string clears the note.',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 50,
          description: 'Local image paths inside the agent workspace or media directory.',
        },
        videos: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 50,
          description: 'Local video (.mp4) paths inside the agent workspace or media directory.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 50,
          description: 'Local file paths inside the agent workspace or media directory.',
        },
        from_messages: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 100,
          description: 'Message IDs whose attachments should be added (1–100).',
        },
        keep: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 100,
          description: 'Existing attachment data IDs to retain (edit-note only).',
        },
        wait: {
          type: 'integer',
          minimum: 0,
          maximum: 300,
          description: 'Optional maximum seconds to wait for the native operation (0–300).',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional key that prevents duplicate writes.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context): Promise<string> {
      assertKnownArgs(args, [
        'action', 'id', 'note', 'images', 'videos', 'files', 'from_messages', 'keep', 'wait', 'idempotency_key',
      ]);
      const rawAction = toolArgString(args, 'action')!;
      const action = rawAction.trim();
      if (!FAVORITE_ACTIONS.includes(action as FavoriteAction)) {
        throw new Error('action 必须是 add-note 或 edit-note');
      }
      const selectedAction = action as FavoriteAction;
      const isEdit = selectedAction === 'edit-note';

      if (!isEdit && args.id !== undefined) throw new Error('add-note 不允许提供 id');
      if (!isEdit && args.keep !== undefined) throw new Error('add-note 不允许提供 keep');

      let id: string | undefined;
      if (isEdit) {
        const rawId = toolArgString(args, 'id');
        id = validateOpaqueId(rawId, 'id');
      }

      const note = toolArgString(args, 'note', false);
      const images = resolveMediaPaths(args, 'images', 'image');
      const videos = resolveMediaPaths(args, 'videos', 'video');
      const files = resolveMediaPaths(args, 'files', 'file');
      const fromMessages = parseFromMessages(args);
      const keep = isEdit ? parseKeep(args) : undefined;
      const wait = optionalWait(args);
      const idempotencyKey = optionalIdempotencyKey(args);

      const mediaCount = (images?.length ?? 0)
        + (videos?.length ?? 0)
        + (files?.length ?? 0)
        + (fromMessages?.length ?? 0);
      if (mediaCount > 50) throw new Error('媒体总数不能超过 50 项');

      const hasContent = isEdit
        ? note !== undefined || mediaCount > 0 || (keep?.length ?? 0) > 0
        : (note !== undefined && note.length > 0) || mediaCount > 0;
      if (!hasContent) {
        throw new Error(isEdit
          ? '至少提供 note、images、videos、files、from_messages 或 keep 之一'
          : '至少提供 note、images、videos、files 或 from_messages 之一');
      }

      const payload: Record<string, unknown> = {};
      if (isEdit && id !== undefined) payload.id = id;
      if (note !== undefined) payload.note = note;
      if (images !== undefined) payload.images = images;
      if (videos !== undefined) payload.videos = videos;
      if (files !== undefined) payload.files = files;
      if (fromMessages !== undefined) payload.fromMessages = fromMessages;
      if (keep !== undefined) payload.keep = keep;
      if (wait !== undefined) payload.wait = wait;
      if (idempotencyKey) payload.idempotencyKey = idempotencyKey;
      const result = await deps.social.perform(context.accountId, 'native/favorites', selectedAction, payload);
      return jsonOutput(result);
    },
  };

  return [
    setMyAvatar,
    getMomentsCover,
    setMomentsCover,
    getRemarkImage,
    downloadFavorites,
    manageFavorites,
  ];
}
