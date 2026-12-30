import type { Message } from '../domain/types.js';
import type { SocialDomain } from '../services/social.js';
import type { AgentToolContext, AgentToolDefinition, JsonObject } from './types.js';
import { toolArgString } from './types.js';
import type { WxToolDeps } from './wx-tools.js';
import {
  decodeBase64,
  extensionFor,
  jsonOutput,
  mediaFromResult,
  saveResultFiles,
  saveWorkspaceFile,
  uniqueOutputName,
} from './wx-tool-utils.js';

const DOWNLOAD_ACTIONS = ['start', 'get', 'save', 'cancel'] as const;
type DownloadAction = (typeof DOWNLOAD_ACTIONS)[number];

const MEDIA_JOB_ACTIONS = ['get', 'cancel', 'retry', 'repair-writeback'] as const;
type MediaJobAction = (typeof MEDIA_JOB_ACTIONS)[number];

const DOWNLOAD_ARGS: Record<DownloadAction, readonly string[]> = {
  start: ['action', 'message_ids', 'from_chat', 'standard', 'cached_only', 'idempotency_key'],
  get: ['action', 'bundle_id'],
  save: ['action', 'bundle_id', 'format'],
  cancel: ['action', 'bundle_id', 'idempotency_key'],
};

const MEDIA_JOB_ARGS: Record<MediaJobAction, readonly string[]> = {
  get: ['action', 'job_id'],
  cancel: ['action', 'job_id', 'idempotency_key'],
  retry: ['action', 'job_id', 'reuse_completed_upload', 'idempotency_key'],
  'repair-writeback': ['action', 'limit', 'detach', 'wait', 'idempotency_key'],
};

function requiredString(args: JsonObject, key: string): string {
  const value = toolArgString(args, key)!.trim();
  if (!value) throw new Error(`${key} 不能为空`);
  if (value.includes('\0')) throw new Error(`${key} 包含非法字符`);
  return value;
}

function requiredIdentifier(args: JsonObject, key: string): string {
  const value = requiredString(args, key);
  if (value.startsWith('-') || /[\s\\/]/.test(value) || value.length > 200) {
    throw new Error(`${key} 格式不合法`);
  }
  return value;
}

function optionalString(args: JsonObject, key: string): string | undefined {
  const value = toolArgString(args, key, false);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${key} 不能为空`);
  if (trimmed.includes('\0')) throw new Error(`${key} 包含非法字符`);
  return trimmed;
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`参数 ${key} 必须是布尔值`);
  return value;
}

function optionalInteger(args: JsonObject, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`参数 ${key} 必须是整数`);
  if (value < min || value > max) throw new Error(`参数 ${key} 必须在 ${min}–${max} 之间`);
  return value;
}

function assertKnownArgs(args: JsonObject, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) throw new Error(`未知参数：${key}`);
  }
}

function requiredMessageIds(args: JsonObject): string[] {
  const raw = args.message_ids;
  if (!Array.isArray(raw)) throw new Error('message_ids 必须是字符串数组');
  if (raw.length < 1 || raw.length > 100) throw new Error('message_ids 数量必须在 1–100 之间');
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const [index, item] of raw.entries()) {
    if (typeof item !== 'string') throw new Error(`message_ids[${index}] 必须是字符串`);
    const trimmed = item.trim();
    if (!trimmed) throw new Error(`message_ids[${index}] 不能为空`);
    if (trimmed.includes('\0')) throw new Error(`message_ids[${index}] 包含非法字符`);
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  }
  return ids;
}

function resolveLocalMessages(
  deps: WxToolDeps,
  context: AgentToolContext,
  messageIds: string[],
): Array<{ message: Message; externalId: string }> {
  return messageIds.map((id) => {
    const message = deps.messages.findById(id);
    if (!message) throw new Error(`消息不存在：${id}`);
    if (message.accountId !== context.accountId) throw new Error(`消息不属于当前账号：${id}`);
    if (!message.externalId || !message.externalId.trim()) throw new Error(`消息缺少外部消息 ID：${id}`);
    return { message, externalId: message.externalId.trim() };
  });
}

function assertMaxSize(bytes: Buffer, maxBytes: number, label: string): void {
  if (bytes.length > maxBytes) throw new Error(`${label}大小 ${bytes.length} 字节，超过上限 ${maxBytes} 字节`);
}

function saveZipResult(deps: WxToolDeps, result: Record<string, unknown>): Record<string, unknown> {
  const media = mediaFromResult(result, '消息下载包');
  const bytes = decodeBase64(media.base64, '消息下载包');
  const maxBytes = Math.max(deps.config.mediaMaxBytes, 200 * 1024 * 1024);
  assertMaxSize(bytes, maxBytes, '消息下载包');
  const extension = extensionFor(media.contentType, media.filename);
  const savedPath = saveWorkspaceFile(
    deps.config.agentWorkspace,
    `inbox/${uniqueOutputName('message-bundle')}${extension}`,
    bytes,
  );
  return {
    saved_path: savedPath,
    saved_paths: [savedPath],
    format: 'zip',
    content_type: media.contentType,
    size: bytes.length,
    files: [{ name: media.filename ?? `message-bundle${extension}`, saved_path: savedPath, size: bytes.length }],
    total_size: bytes.length,
  };
}

/** 消息下载 bundle 生命周期与通用媒体任务管理；结果未知时由上层状态审计阻止盲重试。 */
export function createWxMaintenanceTools(deps: WxToolDeps): AgentToolDefinition[] {
  const manageDownloads: AgentToolDefinition = {
    name: 'wx_manage_message_downloads',
    description:
      'Manage asynchronous message download bundles. start creates a bundle from local message IDs without waiting; get inspects it; save writes a ready bundle into the agent workspace as ZIP or directory; cancel releases it. Use wait or retry get until ready.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...DOWNLOAD_ACTIONS],
          description: 'start, get, save, or cancel a message download bundle.',
        },
        message_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 100,
          description: 'start: local message IDs from one source conversation (1–100).',
        },
        from_chat: { type: 'string', description: 'start: optional source conversation ID guard.' },
        standard: { type: 'boolean', description: 'start: prefer standard media copies when available.' },
        cached_only: { type: 'boolean', description: 'start: use only already cached media.' },
        bundle_id: { type: 'string', description: 'Bundle ID required for get, save, and cancel.' },
        format: {
          type: 'string',
          enum: ['zip', 'dir'],
          default: 'zip',
          description: 'save: output ZIP (default) or extracted directory.',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional key for retrying a start or cancel request safely.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const action = requiredString(args, 'action') as DownloadAction;
      if (!DOWNLOAD_ACTIONS.includes(action)) {
        throw new Error('action 必须是 start、get、save 或 cancel');
      }
      assertKnownArgs(args, DOWNLOAD_ARGS[action]);
      if (action === 'start') {
        const ids = requiredMessageIds(args);
        const resolved = resolveLocalMessages(deps, context, ids);
        const requestedFromChat = optionalString(args, 'from_chat');
        const sources = new Set(resolved.map((item) => item.message.conversationId));
        if (requestedFromChat !== undefined) {
          if (resolved.some((item) => item.message.conversationId !== requestedFromChat)) {
            throw new Error('from_chat 与消息所属会话不一致');
          }
        } else if (sources.size > 1) {
          throw new Error('多条消息来自不同会话，无法确定统一 fromChat');
        }
        const fromChat = requestedFromChat ?? resolved[0]!.message.conversationId.trim();
        if (!fromChat) throw new Error('消息缺少会话 ID');
        const payload: Record<string, unknown> = {
          messageIds: resolved.map((item) => item.externalId),
          fromChat,
        };
        const standard = optionalBoolean(args, 'standard');
        const cachedOnly = optionalBoolean(args, 'cached_only');
        if (standard !== undefined) payload.standard = standard;
        if (cachedOnly !== undefined) payload.cachedOnly = cachedOnly;
        const startKey = optionalString(args, 'idempotency_key');
        if (startKey !== undefined) payload.idempotencyKey = startKey;
        const result = await deps.social.perform(
          context.accountId,
          'native/messages' as SocialDomain,
          'download-detach',
          payload,
        );
        const bundleId = typeof result.id === 'string' ? result.id
          : typeof result.bundleId === 'string' ? result.bundleId : null;
        return jsonOutput({ ...result, bundle_id: bundleId });
      }
      const bundleId = requiredIdentifier(args, 'bundle_id');
      if (action === 'get') {
        const result = await deps.social.perform(
          context.accountId,
          'native/messages' as SocialDomain,
          'downloads-get',
          { id: bundleId },
        );
        return jsonOutput(result);
      }
      if (action === 'cancel') {
        const cancelKey = optionalString(args, 'idempotency_key');
        const result = await deps.social.perform(
          context.accountId,
          'native/messages' as SocialDomain,
          'downloads-cancel',
          { id: bundleId, ...(cancelKey !== undefined ? { idempotencyKey: cancelKey } : {}) },
        );
        return jsonOutput(result);
      }
      let format: 'zip' | 'dir' = 'zip';
      if (args.format !== undefined && args.format !== null) {
        if (args.format !== 'zip' && args.format !== 'dir') throw new Error("format 必须是 'zip' 或 'dir'");
        format = args.format;
      }
      const result = await deps.social.perform(
        context.accountId,
        'native/messages' as SocialDomain,
        'downloads-save',
        { id: bundleId, format },
      );
      if (format === 'zip') return jsonOutput(saveZipResult(deps, result));
      const saved = saveResultFiles(
        deps.config.agentWorkspace,
        result,
        `inbox/${uniqueOutputName('message-bundle')}`,
        deps.config.mediaMaxBytes,
        Math.max(deps.config.mediaMaxBytes, 200 * 1024 * 1024),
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

  const manageMediaJobs: AgentToolDefinition = {
    name: 'wx_manage_media_jobs',
    description:
      'Inspect, cancel, or retry outgoing media jobs (file, image, video, voice, downloads, stickers), or run repair-writeback for local profile writes. Retry only failed retryable jobs. Write actions may have an unknown outcome—do not retry blindly.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...MEDIA_JOB_ACTIONS],
          description: 'get, cancel, or retry one job; or repair-writeback.',
        },
        job_id: { type: 'string', description: 'Media job ID (job_...) required for get, cancel, and retry.' },
        reuse_completed_upload: {
          type: 'boolean',
          description: 'retry: reuse a completed file upload whose message was never submitted.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'repair-writeback: repair at most 1–100 items (default 25).' },
        detach: { type: 'boolean', description: 'repair-writeback: return after queueing without waiting.' },
        wait: { type: 'integer', minimum: 0, maximum: 300, description: 'repair-writeback: seconds to wait (0–300).' },
        idempotency_key: { type: 'string', description: 'Optional key for retrying write actions safely.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const action = requiredString(args, 'action') as MediaJobAction;
      if (!MEDIA_JOB_ACTIONS.includes(action)) {
        throw new Error('action 必须是 get、cancel、retry 或 repair-writeback');
      }
      assertKnownArgs(args, MEDIA_JOB_ARGS[action]);
      const payload: Record<string, unknown> = {};
      if (action === 'repair-writeback') {
        const limit = optionalInteger(args, 'limit', 1, 100);
        const detach = optionalBoolean(args, 'detach');
        const wait = optionalInteger(args, 'wait', 0, 300);
        if (limit !== undefined) payload.limit = limit;
        if (detach !== undefined) payload.detach = detach;
        if (wait !== undefined) payload.wait = wait;
      } else {
        payload.id = requiredIdentifier(args, 'job_id');
        if (action === 'retry') {
          const reuse = optionalBoolean(args, 'reuse_completed_upload');
          if (reuse !== undefined) payload.reuseCompletedUpload = reuse;
        }
      }
      const idempotencyKey = optionalString(args, 'idempotency_key');
      if (action !== 'get' && idempotencyKey !== undefined) payload.idempotencyKey = idempotencyKey;
      const result = await deps.social.perform(
        context.accountId,
        'native/media-jobs' as SocialDomain,
        action,
        payload,
      );
      return jsonOutput(result);
    },
  };

  return [manageDownloads, manageMediaJobs];
}
