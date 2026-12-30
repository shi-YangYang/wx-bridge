import path from 'node:path';
import type { SocialDomain } from '../services/social.js';
import type { AgentToolContext, AgentToolDefinition, JsonObject } from './types.js';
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
import type { WxToolDeps } from './wx-tools.js';

const CHAT_ACTIONS = ['list', 'find', 'typing', 'fold', 'unfold'] as const;
type ChatAction = (typeof CHAT_ACTIONS)[number];
const CHAT_KINDS = ['direct', 'group', 'system'] as const;
const TYPING_MODES = ['typing', 'recording'] as const;

const STICKER_ACTIONS = [
  'list', 'show', 'prepare', 'add', 'remove', 'move', 'sync',
  'packs-list', 'packs-browse', 'packs-show', 'packs-items', 'packs-add', 'packs-remove',
] as const;
type StickerAction = (typeof STICKER_ACTIONS)[number];
const STICKER_SCOPES = ['saved', 'added', 'all'] as const;
const STICKER_WRITE_ACTIONS: ReadonlySet<StickerAction> = new Set([
  'prepare', 'add', 'remove', 'move', 'sync', 'packs-add', 'packs-remove',
]);
const STICKER_ACTION_ARGS: Record<StickerAction, readonly string[]> = {
  list: ['action'],
  show: ['action', 'id'],
  prepare: ['action', 'file', 'fit', 'max_edge', 'fps', 'wait', 'idempotency_key'],
  add: ['action', 'file', 'prepared', 'message_id', 'asset_id', 'fit', 'max_edge', 'fps', 'wait', 'idempotency_key'],
  remove: ['action', 'id', 'wait', 'idempotency_key'],
  move: ['action', 'id', 'after', 'first', 'last', 'wait', 'idempotency_key'],
  sync: ['action', 'scope', 'wait', 'idempotency_key'],
  'packs-list': ['action'],
  'packs-browse': ['action', 'cursor'],
  'packs-show': ['action', 'id', 'pack_id'],
  'packs-items': ['action', 'id', 'pack_id', 'language'],
  'packs-add': ['action', 'id', 'pack_id', 'wait', 'idempotency_key'],
  'packs-remove': ['action', 'id', 'pack_id', 'wait', 'idempotency_key'],
};

const CALL_ACTIONS = ['status', 'devices'] as const;

function allowedArguments(args: JsonObject, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (args[key] === undefined) continue;
    if (!allowedSet.has(key)) throw new Error(`不支持的参数 ${key}`);
  }
}

function actionArgument<T extends string>(args: JsonObject, actions: readonly T[]): T {
  const raw = args.action;
  if (raw === undefined) throw new Error('缺少参数 action');
  if (typeof raw !== 'string') throw new Error('参数 action 必须是字符串');
  const action = raw.trim();
  if (!action) throw new Error('action 不能为空');
  if (!actions.includes(action as T)) throw new Error(`action 必须是 ${actions.join('、')} 之一`);
  return action as T;
}

function optionalString(args: JsonObject, key: string, label: string, maxLength: number): string | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new Error(`参数 ${key} 必须是字符串`);
  const value = raw.trim();
  if (!value) throw new Error(`${label} 不能为空`);
  if (value.includes('\0') || /[\r\n]/.test(value)) throw new Error(`${label} 包含非法字符`);
  if (value.length > maxLength) throw new Error(`${label} 不能超过 ${maxLength} 个字符`);
  return value;
}

function requiredString(args: JsonObject, key: string, label: string, maxLength: number): string {
  const value = optionalString(args, key, label, maxLength);
  if (value === undefined) throw new Error(`缺少参数 ${key}`);
  return value;
}

function assertIdentifierFormat(value: string, label: string): string {
  if (/\s/.test(value) || value.startsWith('-')) throw new Error(`${label} 格式不合法`);
  return value;
}

function optionalIdentifier(args: JsonObject, key: string, label = key, maxLength = 200): string | undefined {
  const value = optionalString(args, key, label, maxLength);
  return value === undefined ? undefined : assertIdentifierFormat(value, label);
}

function requiredIdentifier(args: JsonObject, key: string, label = key, maxLength = 200): string {
  const value = optionalIdentifier(args, key, label, maxLength);
  if (value === undefined) throw new Error(`缺少参数 ${key}`);
  return value;
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') throw new Error(`参数 ${key} 必须是布尔值`);
  return raw;
}

function optionalInteger(args: JsonObject, key: string, min: number, max: number): number | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) throw new Error(`参数 ${key} 必须是整数`);
  if (raw < min || raw > max) throw new Error(`参数 ${key} 必须在 ${min}–${max} 之间`);
  return raw;
}

function optionalEnum<T extends string>(args: JsonObject, key: string, values: readonly T[]): T | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !values.includes(raw as T)) {
    throw new Error(`参数 ${key} 必须是 ${values.join('、')} 之一`);
  }
  return raw as T;
}

function withDefined(entries: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) output[key] = value;
  }
  return output;
}

function stickerPackId(args: JsonObject): string {
  const id = optionalIdentifier(args, 'id');
  const packId = optionalIdentifier(args, 'pack_id');
  if (id !== undefined && packId !== undefined) throw new Error('id 与 pack_id 不能同时提供');
  const value = id ?? packId;
  if (value === undefined) throw new Error('缺少参数 id 或 pack_id');
  return value;
}

function stickerFilePath(args: JsonObject, deps: WxToolDeps): string | undefined {
  const raw = args.file;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('file 必须是非空字符串');
  const value = raw.trim();
  if (value.includes('\0')) throw new Error('file 包含非法字符');
  const extension = path.posix.extname(value.replace(/\\/g, '/')).toLowerCase();
  // 贴纸准备支持 MP4 与 MOV；普通视频外发仅支持 MP4，因此 MOV 走通用文件校验。
  const kind = extension === '.mp4' ? 'video' : extension === '.mov' ? 'file' : 'image';
  return resolveWorkspaceUpload(value, kind, deps.config, 'file');
}

function stickerWriteOptions(args: JsonObject, action: StickerAction): {
  wait?: number;
  idempotencyKey?: string;
} {
  if (!STICKER_WRITE_ACTIONS.has(action)) return {};
  return {
    wait: optionalInteger(args, 'wait', 0, 300),
    idempotencyKey: optionalString(args, 'idempotency_key', 'idempotency_key', 200),
  };
}

function downloadStickerId(args: JsonObject): string {
  const stickerId = requiredString(args, 'sticker_id', 'sticker_id', 200);
  if (stickerId === '.' || stickerId === '..' || stickerId.includes('/') || stickerId.includes('\\')) {
    throw new Error('sticker_id 包含非法路径字符');
  }
  return assertIdentifierFormat(stickerId, 'sticker_id');
}

/** 会话目录/输入状态与表情管理、表情原文件下载、通话只读状态查询；不直接访问适配器。 */
export function createWxChatTools(deps: WxToolDeps): AgentToolDefinition[] {
  const perform = async (
    context: AgentToolContext,
    domain: SocialDomain,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<string> => jsonOutput(await deps.social.perform(context.accountId, domain, action, payload));

  const manageChats: AgentToolDefinition = {
    name: 'wx_manage_chats',
    description:
      'Manage WeChat chats. list and find query the real WeChat conversation directory with optional filters; typing only sets a conversation\'s input status (typing or recording) and sends no message; fold or unfold folds or unfolds a conversation. Write actions may have an uncertain outcome—do not retry blindly.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...CHAT_ACTIONS],
          description: 'Action to invoke: list, find, typing, fold, or unfold.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'list only: maximum conversations to return (1–200).',
        },
        cursor: {
          type: 'string',
          description: 'list only: pagination cursor returned by a previous list call.',
        },
        kind: {
          type: 'string',
          enum: [...CHAT_KINDS],
          description: 'list or find: filter by conversation kind (direct, group, or system).',
        },
        folded: {
          type: 'boolean',
          description: 'list only: filter by whether the conversation is folded.',
        },
        query: {
          type: 'string',
          description: 'find only (required): name or keyword to search in the real WeChat conversation directory.',
        },
        conversation_id: {
          type: 'string',
          description: 'typing, fold, or unfold (required): target conversation ID.',
        },
        stop: {
          type: 'boolean',
          description: 'typing only: stop the current typing state. Cannot be combined with mode.',
        },
        mode: {
          type: 'string',
          enum: [...TYPING_MODES],
          description: 'typing only: input status to show (typing or recording). Cannot be combined with stop.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const action: ChatAction = actionArgument(args, CHAT_ACTIONS);
      if (action === 'list') {
        allowedArguments(args, ['action', 'limit', 'cursor', 'kind', 'folded']);
        const payload = withDefined({
          limit: optionalInteger(args, 'limit', 1, 200),
          cursor: optionalString(args, 'cursor', 'cursor', 256),
          kind: optionalEnum(args, 'kind', CHAT_KINDS),
          folded: optionalBoolean(args, 'folded'),
        });
        return perform(context, 'native/chats' as SocialDomain, action, payload);
      }
      if (action === 'find') {
        allowedArguments(args, ['action', 'query', 'kind']);
        const payload = withDefined({
          query: requiredString(args, 'query', 'query', 200),
          kind: optionalEnum(args, 'kind', CHAT_KINDS),
        });
        return perform(context, 'native/chats' as SocialDomain, action, payload);
      }
      if (action === 'typing') {
        allowedArguments(args, ['action', 'conversation_id', 'stop', 'mode']);
        const conversationId = requiredIdentifier(args, 'conversation_id');
        const stop = optionalBoolean(args, 'stop');
        const mode = optionalEnum(args, 'mode', TYPING_MODES);
        if (stop !== undefined && mode !== undefined) throw new Error('stop 与 mode 不能同时提供');
        const payload = withDefined({ id: conversationId, stop, mode });
        return perform(context, 'native/chats' as SocialDomain, action, payload);
      }
      allowedArguments(args, ['action', 'conversation_id']);
      const conversationId = requiredIdentifier(args, 'conversation_id');
      return perform(context, 'native/chats' as SocialDomain, action, { id: conversationId });
    },
  };

  const manageStickers: AgentToolDefinition = {
    name: 'wx_manage_stickers',
    description:
      'Manage saved WeChat stickers and sticker packs. list, show, packs-list, packs-browse, packs-show, and packs-items read stickers or packs; prepare generates a preview from a workspace image/video (file may be omitted for the Worker to validate); add adds a prepared, uploaded, or existing message asset as a sticker; remove, move, sync, packs-add, and packs-remove change sticker state. Write operations may have an unknown outcome—do not retry blindly.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...STICKER_ACTIONS],
          description: 'Action to invoke.',
        },
        id: {
          type: 'string',
          description: 'Sticker ID for show/remove/move, or pack ID for packs-* actions.',
        },
        pack_id: {
          type: 'string',
          description: 'Sticker pack ID alias for packs-show, packs-items, packs-add, and packs-remove.',
        },
        file: {
          type: 'string',
          description: 'prepare or add: path to a local image or video (.mp4/.mov) inside the agent workspace. May be omitted; the Worker validates source requirements.',
        },
        prepared: {
          type: 'string',
          description: 'add: prepared sticker reference returned by prepare.',
        },
        message_id: {
          type: 'string',
          description: 'add: message ID when adding an existing message sticker asset (requires asset_id).',
        },
        asset_id: {
          type: 'string',
          description: 'add: asset ID paired with message_id.',
        },
        fit: {
          type: 'boolean',
          description: 'prepare or add: whether to fit the media within the sticker bounds.',
        },
        max_edge: {
          type: 'integer',
          minimum: 16,
          maximum: 1024,
          description: 'prepare or add: maximum edge length in pixels (16–1024).',
        },
        fps: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: 'prepare or add: frame rate for animated stickers (1–30).',
        },
        scope: {
          type: 'string',
          enum: [...STICKER_SCOPES],
          description: 'sync: which sticker collection to sync (saved, added, or all).',
        },
        after: {
          type: 'string',
          description: 'move: place the sticker after this sticker ID. Exactly one of after, first, or last is required.',
        },
        first: {
          type: 'boolean',
          description: 'move: place the sticker first. Exactly one of after, first, or last is required.',
        },
        last: {
          type: 'boolean',
          description: 'move: place the sticker last. Exactly one of after, first, or last is required.',
        },
        cursor: {
          type: 'string',
          description: 'packs-browse: pagination cursor returned by a previous browse call.',
        },
        language: {
          type: 'string',
          description: 'packs-items: optional language filter for pack contents.',
        },
        wait: {
          type: 'integer',
          minimum: 0,
          maximum: 300,
          description: 'Write actions only: seconds to wait for completion (0–300).',
        },
        idempotency_key: {
          type: 'string',
          description: 'Write actions only: key that prevents duplicate writes.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const action: StickerAction = actionArgument(args, STICKER_ACTIONS);
      allowedArguments(args, STICKER_ACTION_ARGS[action]);
      const write = stickerWriteOptions(args, action);
      let payload: Record<string, unknown>;
      if (action === 'list' || action === 'packs-list') {
        payload = {};
      } else if (action === 'show') {
        payload = { id: requiredIdentifier(args, 'id') };
      } else if (action === 'prepare') {
        payload = withDefined({
          path: stickerFilePath(args, deps),
          fit: optionalBoolean(args, 'fit'),
          maxEdge: optionalInteger(args, 'max_edge', 16, 1024),
          fps: optionalInteger(args, 'fps', 1, 30),
          ...write,
        });
      } else if (action === 'add') {
        payload = withDefined({
          path: stickerFilePath(args, deps),
          prepared: optionalString(args, 'prepared', 'prepared', 200),
          messageId: optionalString(args, 'message_id', 'message_id', 200),
          assetId: optionalString(args, 'asset_id', 'asset_id', 200),
          fit: optionalBoolean(args, 'fit'),
          maxEdge: optionalInteger(args, 'max_edge', 16, 1024),
          fps: optionalInteger(args, 'fps', 1, 30),
          ...write,
        });
      } else if (action === 'remove') {
        payload = withDefined({ id: requiredIdentifier(args, 'id'), ...write });
      } else if (action === 'move') {
        const id = requiredIdentifier(args, 'id');
        const after = optionalIdentifier(args, 'after');
        const first = optionalBoolean(args, 'first');
        const last = optionalBoolean(args, 'last');
        const selectors = (after !== undefined ? 1 : 0) + (first === true ? 1 : 0) + (last === true ? 1 : 0);
        if (selectors !== 1) throw new Error('after、first、last 必须且只能提供一个');
        payload = withDefined({
          id,
          after,
          first: first === true ? true : undefined,
          last: last === true ? true : undefined,
          ...write,
        });
      } else if (action === 'sync') {
        payload = withDefined({
          scope: optionalEnum(args, 'scope', STICKER_SCOPES),
          ...write,
        });
      } else if (action === 'packs-browse') {
        payload = withDefined({ cursor: optionalString(args, 'cursor', 'cursor', 512) });
      } else if (action === 'packs-show') {
        payload = { id: stickerPackId(args) };
      } else if (action === 'packs-items') {
        payload = withDefined({
          id: stickerPackId(args),
          language: optionalString(args, 'language', 'language', 16),
        });
      } else {
        payload = withDefined({ id: stickerPackId(args), ...write });
      }
      return perform(context, 'native/stickers' as SocialDomain, action, payload);
    },
  };

  const downloadSticker: AgentToolDefinition = {
    name: 'wx_download_sticker',
    description:
      'Download a sticker\'s original file into the agent workspace inbox and return its relative saved_path, content_type, byte size, and sticker_id. The sticker bytes are never returned inline.',
    parameters: {
      type: 'object',
      properties: {
        sticker_id: {
          type: 'string',
          description: 'Sticker ID to download.',
        },
        resume: {
          type: 'boolean',
          description: 'Optional: resume a previously interrupted download when supported.',
        },
      },
      required: ['sticker_id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      allowedArguments(args, ['sticker_id', 'resume']);
      const stickerId = downloadStickerId(args);
      const resume = optionalBoolean(args, 'resume');
      const result = asRecord(await deps.social.perform(
        context.accountId,
        'native/stickers' as SocialDomain,
        'download',
        withDefined({ id: stickerId, resume }),
      ));
      if (!result) throw new Error('表情下载结果格式不正确');
      const media = mediaFromResult(result, '表情下载');
      const bytes = decodeBase64(media.base64, '表情文件');
      if (bytes.length > deps.config.mediaMaxBytes) {
        throw new Error(`表情文件大小 ${bytes.length} 字节，超过上限 ${deps.config.mediaMaxBytes} 字节`);
      }
      const extension = extensionFor(media.contentType, media.filename);
      const fileName = uniqueOutputName(`sticker-file-${safeSegment(stickerId)}`, extension);
      const savedPath = saveWorkspaceFile(deps.config.agentWorkspace, `inbox/${fileName}`, bytes);
      return jsonOutput({
        saved_path: savedPath,
        content_type: media.contentType,
        size: bytes.length,
        sticker_id: stickerId,
      });
    },
  };

  const manageCalls: AgentToolDefinition = {
    name: 'wx_manage_calls',
    description:
      'Read-only WeChat call inspection: status queries the current call state and devices lists local microphone, speaker, and camera devices. This tool does not start, answer, monitor, or listen to a live call; those require a persistent audio/video session.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...CALL_ACTIONS],
          description: 'Read-only query: status (current call state) or devices (local microphone, speaker, and camera devices).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const action = actionArgument(args, CALL_ACTIONS);
      allowedArguments(args, ['action']);
      return perform(context, 'native/calls' as SocialDomain, action, {});
    },
  };

  const downloadStickerPack: AgentToolDefinition = {
    name: 'wx_download_sticker_pack',
    description:
      'Export one official sticker pack into the agent workspace inbox as numbered GIF files and index.json. Returns relative saved_path(s), files, total_size, and pack_id; never returns base64 bytes. This does not add the pack to the account.',
    parameters: {
      type: 'object',
      properties: {
        pack_id: {
          type: 'string',
          description: 'Official sticker pack identity to export.',
        },
        resume: {
          type: 'boolean',
          description: 'Optional: verify an existing index/checksums and retain completed files.',
        },
        wait: {
          type: 'integer',
          minimum: 0,
          maximum: 300,
          description: 'Optional seconds to wait for pack export (0–300).',
        },
      },
      required: ['pack_id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      allowedArguments(args, ['pack_id', 'resume', 'wait']);
      const packId = requiredIdentifier(args, 'pack_id');
      const resume = optionalBoolean(args, 'resume');
      const wait = optionalInteger(args, 'wait', 0, 300);
      const result = asRecord(await deps.social.perform(
        context.accountId,
        'native/stickers' as SocialDomain,
        'packs-download',
        withDefined({ id: packId, resume, wait }),
      ));
      if (!result) throw new Error('表情包导出结果格式不正确');
      const stem = uniqueOutputName(`inbox/sticker-pack-${safeSegment(packId)}`);
      const saved = saveResultFiles(
        deps.config.agentWorkspace,
        result,
        stem,
        deps.config.mediaMaxBytes,
        Math.max(deps.config.mediaMaxBytes, 200 * 1024 * 1024),
      );
      return jsonOutput({
        saved_path: saved.savedPath,
        saved_paths: saved.files.map((file) => file.saved_path),
        files: saved.files,
        total_size: saved.totalSize,
        pack_id: packId,
      });
    },
  };

  const getPreparedStickerPreview: AgentToolDefinition = {
    name: 'wx_get_prepared_sticker_preview',
    description:
      'Render a preview image for a prepared sticker ID returned by wx_manage_stickers prepare, optionally as a contact sheet of sampled video frames. Saves the image into the agent workspace inbox and returns saved_path, content_type, and size; never returns inline bytes.',
    parameters: {
      type: 'object',
      properties: {
        prepared_id: {
          type: 'string',
          description: 'Prepared sticker ID returned by the prepare action.',
        },
        contact_sheet: {
          type: 'boolean',
          description: 'Optional: render sampled frames as a contact sheet instead of a single preview.',
        },
      },
      required: ['prepared_id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      allowedArguments(args, ['prepared_id', 'contact_sheet']);
      const preparedId = requiredIdentifier(args, 'prepared_id');
      const contactSheet = optionalBoolean(args, 'contact_sheet');
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.previewSticker !== 'function') {
        throw new Error('当前适配器不支持表情预览（仅 Native API）');
      }
      const preview = await adapter.previewSticker(
        context.account,
        '',
        { preparedId, ...(contactSheet !== undefined ? { contactSheet } : {}) },
      );
      if (!Buffer.isBuffer(preview.bytes)) throw new Error('表情预览响应缺少二进制数据');
      if (preview.bytes.length > deps.config.mediaMaxBytes) {
        throw new Error(`表情预览大小 ${preview.bytes.length} 字节，超过上限 ${deps.config.mediaMaxBytes} 字节`);
      }
      const extension = extensionFor(preview.contentType);
      const fileName = uniqueOutputName(`prepared-sticker-${safeSegment(preparedId)}`, extension);
      const savedPath = saveWorkspaceFile(deps.config.agentWorkspace, `inbox/${fileName}`, preview.bytes);
      return jsonOutput({
        saved_path: savedPath,
        content_type: preview.contentType,
        size: preview.bytes.length,
        prepared_id: preparedId,
      });
    },
  };

  return [manageChats, manageStickers, downloadSticker, downloadStickerPack, getPreparedStickerPreview, manageCalls];
}
