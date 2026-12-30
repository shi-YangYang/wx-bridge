import type { AgentToolContext, AgentToolDefinition, JsonObject } from './types.js';
import { toolArgString } from './types.js';
import type { WxToolDeps } from './wx-tools.js';
import { jsonOutput, resolveWorkspaceUpload } from './wx-tool-utils.js';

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

/** 批量图片/视频发送：仍通过 OutboxService 排队，由 SendGovernor 统一限流。 */
export function createWxBatchMediaTools(deps: WxToolDeps): AgentToolDefinition[] {
  const sendMediaBatch: AgentToolDefinition = {
    name: 'wx_send_media_batch',
    description:
      'Queue 1–10 local images/videos (jpg/jpeg/png/gif/webp/mp4) to the current or specified conversation for paced delivery. Supports as_set grouping, image/video quality, and quoting one local message.',
    parameters: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 10,
          description: 'Local image/video paths inside the agent workspace or media directory (1–10).',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional target conversation ID; defaults to the current conversation.',
        },
        as_set: {
          type: 'boolean',
          description: 'Optional: show multiple images/videos as one grouped set (requires at least 3 files).',
        },
        image_quality: {
          type: 'string',
          enum: ['standard', 'original'],
          description: 'Optional image quality: standard (compressed) or original.',
        },
        video_quality: {
          type: 'string',
          enum: ['normal', 'original'],
          description: 'Optional video quality: normal or original.',
        },
        quote_message_id: {
          type: 'string',
          description: 'Optional local message ID to quote with the media batch.',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional key that prevents duplicate queueing of the same request.',
        },
      },
      required: ['files'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const allowed = new Set([
        'files', 'conversation_id', 'as_set', 'image_quality', 'video_quality', 'quote_message_id', 'idempotency_key',
      ]);
      for (const key of Object.keys(args)) {
        if (!allowed.has(key)) throw new Error(`不支持的参数 ${key}`);
      }
      const rawFiles = args.files;
      if (!Array.isArray(rawFiles)) throw new Error('files 必须是字符串数组');
      if (rawFiles.length < 1 || rawFiles.length > 10) throw new Error('files 数量必须在 1–10 之间');
      const paths: string[] = [];
      for (const [index, item] of rawFiles.entries()) {
        if (typeof item !== 'string' || !item.trim()) throw new Error(`files[${index}] 必须是非空字符串`);
        const trimmed = item.trim();
        const lower = trimmed.toLowerCase();
        const kind = lower.endsWith('.mp4') ? 'video' : 'image';
        paths.push(resolveWorkspaceUpload(trimmed, kind, deps.config, `files[${index}]`));
      }
      const conversationId = (optionalString(args, 'conversation_id') || context.conversationId || '').trim();
      if (!conversationId) throw new Error('conversation_id 不能为空');
      const asSet = optionalBoolean(args, 'as_set');
      if (asSet === true && paths.length < 3) throw new Error('as_set 至少需要 3 个媒体文件');
      const imageQuality = optionalString(args, 'image_quality');
      if (imageQuality !== undefined && imageQuality !== 'standard' && imageQuality !== 'original') {
        throw new Error('image_quality 必须是 standard 或 original');
      }
      const videoQuality = optionalString(args, 'video_quality');
      if (videoQuality !== undefined && videoQuality !== 'normal' && videoQuality !== 'original') {
        throw new Error('video_quality 必须是 normal 或 original');
      }
      const quoteMessageId = optionalString(args, 'quote_message_id');
      let quoteExternalId: string | undefined;
      if (quoteMessageId !== undefined) {
        const quoted = deps.messages.findById(quoteMessageId);
        if (!quoted || quoted.accountId !== context.accountId) throw new Error('引用的消息不存在或不属于当前账号');
        if (!quoted.externalId || !quoted.externalId.trim()) throw new Error('引用的消息缺少外部消息 ID');
        quoteExternalId = quoted.externalId.trim();
      }
      const idempotencyKey = optionalString(args, 'idempotency_key');
      const nativeSend: Record<string, unknown> = { action: 'media-batch', paths };
      if (asSet !== undefined) nativeSend.asSet = asSet;
      if (imageQuality !== undefined) nativeSend.imageQuality = imageQuality;
      if (videoQuality !== undefined) nativeSend.videoQuality = videoQuality;
      if (quoteExternalId !== undefined) nativeSend.quoteMessageId = quoteExternalId;
      const item = deps.outbox.enqueue({
        accountId: context.accountId,
        conversationId,
        kind: 'text',
        content: `[批量媒体] ${paths.length} 个文件`,
        source: 'api',
        priority: 5,
        humanDelay: true,
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        meta: {
          agent: { runId: context.runId, sessionId: context.sessionId, tool: 'wx_send_media_batch' },
          nativeSend,
        },
      });
      return jsonOutput({
        queued: true,
        outbox_id: item.id,
        kind: 'text',
        conversation_id: conversationId,
        send_type: 'media-batch',
        media_count: paths.length,
      });
    },
  };

  return [sendMediaBatch];
}
