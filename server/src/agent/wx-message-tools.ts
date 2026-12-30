import type { Message } from '../domain/types.js';
import type { SocialDomain } from '../services/social.js';
import type { AgentToolContext, AgentToolDefinition, JsonObject } from './types.js';
import { toolArgString } from './types.js';
import type { WxToolDeps } from './wx-tools.js';
import {
  asRecord,
  decodeBase64,
  jsonOutput,
  mediaFromResult,
  safeSegment,
  saveResultFiles,
  saveWorkspaceFile,
  uniqueOutputName,
} from './wx-tool-utils.js';

const ZIP_SAFETY_MIN_BYTES = 200 * 1024 * 1024;
const APP_ID_PATTERN = /^wx[0-9a-f]{16}$/;

const MANAGE_ACTIONS = [
  'sync',
  'sends-get',
  'sends-lookup',
  'sends-cancel',
  'red-packet-show',
  'red-packet-open',
  'transfer-accept',
  'transfer-refuse',
] as const;
type ManageAction = (typeof MANAGE_ACTIONS)[number];

const MANAGE_WRITE_ACTIONS: ReadonlySet<ManageAction> = new Set([
  'sends-cancel',
  'red-packet-open',
  'transfer-accept',
  'transfer-refuse',
]);

function requiredString(args: JsonObject, key: string): string {
  const value = toolArgString(args, key)!;
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${key} 不能为空`);
  return trimmed;
}

function optionalString(args: JsonObject, key: string, nonEmpty = false): string | undefined {
  const value = toolArgString(args, key, false);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) {
    if (nonEmpty) throw new Error(`${key} 不能为空`);
    return undefined;
  }
  return trimmed;
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`参数 ${key} 必须是布尔值`);
  return value;
}

function requiredNumber(args: JsonObject, key: string): number {
  const value = args[key];
  if (value === undefined || value === null) throw new Error(`缺少参数 ${key}`);
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`参数 ${key} 必须是数字`);
  return value;
}

function optionalInteger(args: JsonObject, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`参数 ${key} 必须是整数`);
  if (value < min || value > max) throw new Error(`参数 ${key} 必须在 ${min}–${max} 之间`);
  return value;
}

function requiredStringArray(args: JsonObject, key: string, min: number, max: number): string[] {
  const value = args[key];
  if (!Array.isArray(value)) throw new Error(`${key} 必须是字符串数组`);
  if (value.length < min || value.length > max) throw new Error(`${key} 数量必须在 ${min}–${max} 之间`);
  return value.map((item, index) => {
    if (typeof item !== 'string') throw new Error(`${key}[${index}] 必须是字符串`);
    const trimmed = item.trim();
    if (!trimmed) throw new Error(`${key}[${index}] 不能为空`);
    return trimmed;
  });
}

function resolveConversationId(args: JsonObject, context: AgentToolContext): string {
  const provided = optionalString(args, 'conversation_id', true);
  const fallback = typeof context.conversationId === 'string' ? context.conversationId.trim() : '';
  const conversationId = provided ?? fallback;
  if (!conversationId) throw new Error('conversation_id 不能为空');
  return conversationId;
}

function validateHttpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('url 必须是有效的 http/https 链接');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('url 必须是 http/https 链接');
  }
  return rawUrl;
}

function shortText(value: string, maxChars: number): string {
  const chars = [...value];
  return chars.length <= maxChars ? value : `${chars.slice(0, maxChars).join('')}…`;
}

function assertMaxSize(bytes: Buffer, maxBytes: number, label: string): void {
  if (bytes.length > maxBytes) {
    throw new Error(`${label}大小 ${bytes.length} 字节，超过上限 ${maxBytes} 字节`);
  }
}

function redactBinary(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[truncated]';
  if (Array.isArray(value)) return value.map((entry) => redactBinary(entry, depth + 1));
  const record = asRecord(value);
  if (record) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      const normalized = key.toLowerCase();
      if (normalized === 'contentbase64' || normalized === 'content_base64') {
        if (typeof entry === 'string') {
          const compact = entry.replace(/\s+/g, '');
          output.content_bytes = compact ? Buffer.from(compact, 'base64').length : 0;
        }
        continue;
      }
      output[key] = redactBinary(entry, depth + 1);
    }
    return output;
  }
  if (typeof value === 'string' && value.length > 2000) return `${value.slice(0, 2000)}…[已截断]`;
  return value;
}

function summarizeDownload(value: unknown): Record<string, unknown> {
  const redacted = redactBinary(value);
  return asRecord(redacted) ?? { result: redacted };
}

function resolveLocalMessages(
  deps: WxToolDeps,
  context: AgentToolContext,
  messageIds: string[],
): Message[] {
  return messageIds.map((id) => {
    const message = deps.messages.findById(id);
    if (!message) throw new Error(`消息不存在：${id}`);
    if (message.accountId !== context.accountId) throw new Error(`消息不属于当前账号：${id}`);
    if (!message.externalId || !message.externalId.trim()) {
      throw new Error(`消息缺少外部消息 ID：${id}`);
    }
    return message;
  });
}

function enqueueNativeSend(
  deps: WxToolDeps,
  context: AgentToolContext,
  options: {
    tool: string;
    sendType: string;
    conversationId: string;
    summary: string;
    nativeSend: Record<string, unknown>;
  },
): string {
  const item = deps.outbox.enqueue({
    accountId: context.accountId,
    conversationId: options.conversationId,
    kind: 'text',
    content: options.summary,
    source: 'api',
    priority: 5,
    humanDelay: true,
    meta: {
      agent: { runId: context.runId, sessionId: context.sessionId, tool: options.tool },
      nativeSend: options.nativeSend,
    },
  });
  return jsonOutput({
    queued: true,
    outbox_id: item.id,
    kind: 'text',
    conversation_id: options.conversationId,
    send_type: options.sendType,
  });
}

/** 高级发送、消息转发/下载、消息管理与小程序包下载工具；外发统一经 OutboxService/Governor 排队。 */
export function createWxMessageTools(deps: WxToolDeps): AgentToolDefinition[] {
  const sendLink: AgentToolDefinition = {
    name: 'wx_send_link',
    description:
      'Queue a WeChat link card (title, URL, optional description and thumbnail) to the current or a specified conversation for automatic paced delivery. The URL must use http or https.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Link URL (http or https).' },
        title: { type: 'string', description: 'Link card title.' },
        description: { type: 'string', description: 'Optional link description.' },
        thumbnail_url: { type: 'string', description: 'Optional thumbnail image URL.' },
        conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current chat.' },
      },
      required: ['url', 'title'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const url = validateHttpUrl(requiredString(args, 'url'));
      const title = requiredString(args, 'title');
      const description = optionalString(args, 'description');
      const thumbnailUrl = optionalString(args, 'thumbnail_url');
      const conversationId = resolveConversationId(args, context);
      const nativeSend: Record<string, unknown> = { action: 'link', url, title };
      if (description !== undefined) nativeSend.description = description;
      if (thumbnailUrl !== undefined) nativeSend.thumbnailUrl = thumbnailUrl;
      return enqueueNativeSend(deps, context, {
        tool: 'wx_send_link',
        sendType: 'link',
        conversationId,
        summary: `[链接] ${shortText(title, 80)} ${shortText(url, 200)}`,
        nativeSend,
      });
    },
  };

  const sendMusic: AgentToolDefinition = {
    name: 'wx_send_music',
    description:
      'Queue a WeChat music card to the current or a specified conversation for automatic paced delivery. When music_video is true or video_object_id/video_nonce_id is provided, both video IDs are required.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Music page URL.' },
        title: { type: 'string', description: 'Track title.' },
        singer: { type: 'string', description: 'Optional singer name.' },
        album: { type: 'string', description: 'Optional album name.' },
        audio_url: { type: 'string', description: 'Optional direct audio URL.' },
        cover_url: { type: 'string', description: 'Optional cover image URL.' },
        lyric: { type: 'string', description: 'Optional lyric text.' },
        app_id: { type: 'string', description: 'Optional music app ID.' },
        music_video: { type: 'boolean', description: 'Whether to use the music-video form; requires both video IDs.' },
        video_object_id: { type: 'string', description: 'Music-video object ID (required with music_video and video_nonce_id).' },
        video_nonce_id: { type: 'string', description: 'Music-video nonce ID (required with music_video and video_object_id).' },
        conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current chat.' },
      },
      required: ['url', 'title'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const url = requiredString(args, 'url');
      const title = requiredString(args, 'title');
      const singer = optionalString(args, 'singer');
      const album = optionalString(args, 'album');
      const audioUrl = optionalString(args, 'audio_url');
      const coverUrl = optionalString(args, 'cover_url');
      const lyric = optionalString(args, 'lyric');
      const appId = optionalString(args, 'app_id');
      const musicVideo = optionalBoolean(args, 'music_video');
      const videoObjectId = optionalString(args, 'video_object_id');
      const videoNonceId = optionalString(args, 'video_nonce_id');
      const videoMode = musicVideo === true || videoObjectId !== undefined || videoNonceId !== undefined;
      if (videoMode && (!videoObjectId || !videoNonceId)) {
        throw new Error('music_video 模式必须同时提供 video_object_id 与 video_nonce_id');
      }
      const conversationId = resolveConversationId(args, context);
      const nativeSend: Record<string, unknown> = { action: 'music', url, title };
      if (singer !== undefined) nativeSend.singer = singer;
      if (album !== undefined) nativeSend.album = album;
      if (audioUrl !== undefined) nativeSend.audioUrl = audioUrl;
      if (coverUrl !== undefined) nativeSend.coverUrl = coverUrl;
      if (lyric !== undefined) nativeSend.lyric = lyric;
      if (appId !== undefined) nativeSend.appId = appId;
      if (videoMode) {
        nativeSend.musicVideo = true;
        nativeSend.videoObjectId = videoObjectId;
        nativeSend.videoNonceId = videoNonceId;
      }
      return enqueueNativeSend(deps, context, {
        tool: 'wx_send_music',
        sendType: 'music',
        conversationId,
        summary: `[音乐] ${shortText(title, 80)} ${shortText(url, 200)}`,
        nativeSend,
      });
    },
  };

  const sendContactCard: AgentToolDefinition = {
    name: 'wx_send_contact_card',
    description:
      'Queue a WeChat contact card to the current or a specified conversation for automatic paced delivery.',
    parameters: {
      type: 'object',
      properties: {
        contact_id: { type: 'string', description: 'Contact wxid to share.' },
        conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current chat.' },
      },
      required: ['contact_id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const contactId = requiredString(args, 'contact_id');
      const conversationId = resolveConversationId(args, context);
      return enqueueNativeSend(deps, context, {
        tool: 'wx_send_contact_card',
        sendType: 'contact-card',
        conversationId,
        summary: `[名片] ${shortText(contactId, 120)}`,
        nativeSend: { action: 'contact-card', contactId },
      });
    },
  };

  const sendLocation: AgentToolDefinition = {
    name: 'wx_send_location',
    description:
      'Queue a location card to the current or a specified conversation for automatic paced delivery. Latitude must be within -90..90 and longitude within -180..180; coordinate_system defaults to wgs84.',
    parameters: {
      type: 'object',
      properties: {
        latitude: { type: 'number', minimum: -90, maximum: 90, description: 'Latitude in decimal degrees (-90 to 90).' },
        longitude: { type: 'number', minimum: -180, maximum: 180, description: 'Longitude in decimal degrees (-180 to 180).' },
        title: { type: 'string', description: 'Location title.' },
        address: { type: 'string', description: 'Optional address text.' },
        coordinate_system: {
          type: 'string',
          enum: ['wgs84', 'gcj02'],
          default: 'wgs84',
          description: 'Coordinate system: wgs84 or gcj02. Defaults to wgs84.',
        },
        conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current chat.' },
      },
      required: ['latitude', 'longitude', 'title'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const latitude = requiredNumber(args, 'latitude');
      const longitude = requiredNumber(args, 'longitude');
      if (latitude < -90 || latitude > 90) throw new Error('latitude 必须在 -90 到 90 之间');
      if (longitude < -180 || longitude > 180) throw new Error('longitude 必须在 -180 到 180 之间');
      const title = requiredString(args, 'title');
      const address = optionalString(args, 'address');
      const rawCoordinateSystem = optionalString(args, 'coordinate_system');
      let coordinateSystem: 'wgs84' | 'gcj02' = 'wgs84';
      if (rawCoordinateSystem !== undefined) {
        if (rawCoordinateSystem !== 'wgs84' && rawCoordinateSystem !== 'gcj02') {
          throw new Error('coordinate_system 必须是 wgs84 或 gcj02');
        }
        coordinateSystem = rawCoordinateSystem;
      }
      const conversationId = resolveConversationId(args, context);
      const nativeSend: Record<string, unknown> = {
        action: 'location',
        latitude,
        longitude,
        title,
        coordinateSystem,
      };
      if (address !== undefined) nativeSend.address = address;
      return enqueueNativeSend(deps, context, {
        tool: 'wx_send_location',
        sendType: 'location',
        conversationId,
        summary: `[位置] ${shortText(title, 80)} ${latitude},${longitude}`,
        nativeSend,
      });
    },
  };

  const sendGroupNote: AgentToolDefinition = {
    name: 'wx_send_group_note',
    description:
      'Queue a WeChat group note to the current or a specified conversation for automatic paced delivery. Provide exactly one of title (create a new note; format/extra are allowed only here) or join_message_id (join an existing note; format/extra are rejected).',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Group note text.' },
        title: { type: 'string', description: 'Title for creating a new group note. Mutually exclusive with join_message_id.' },
        join_message_id: { type: 'string', description: 'Existing group-note message ID to join. Mutually exclusive with title.' },
        format: { type: 'string', description: 'Optional note format; allowed only when creating with title.' },
        extra: { type: 'string', description: 'Optional note extra data; allowed only when creating with title.' },
        conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current chat.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const text = requiredString(args, 'text');
      const title = optionalString(args, 'title');
      const joinMessageId = optionalString(args, 'join_message_id');
      if ((title !== undefined) === (joinMessageId !== undefined)) {
        throw new Error('title 与 join_message_id 必须且只能提供一个');
      }
      const hasFormatOrExtra =
        (args.format !== undefined && args.format !== null)
        || (args.extra !== undefined && args.extra !== null);
      const conversationId = resolveConversationId(args, context);
      const nativeSend: Record<string, unknown> = { action: 'group-note', text };
      if (joinMessageId !== undefined) {
        if (hasFormatOrExtra) throw new Error('join_message_id 模式不接受 format 或 extra');
        nativeSend.joinMessageId = joinMessageId;
        return enqueueNativeSend(deps, context, {
          tool: 'wx_send_group_note',
          sendType: 'group-note',
          conversationId,
          summary: `[群笔记] ${shortText(joinMessageId, 120)}`,
          nativeSend,
        });
      }
      const format = optionalString(args, 'format');
      const extra = optionalString(args, 'extra');
      nativeSend.title = title;
      if (format !== undefined) nativeSend.format = format;
      if (extra !== undefined) nativeSend.extra = extra;
      return enqueueNativeSend(deps, context, {
        tool: 'wx_send_group_note',
        sendType: 'group-note',
        conversationId,
        summary: `[群笔记] ${shortText(title!, 120)}`,
        nativeSend,
      });
    },
  };

  const sendPat: AgentToolDefinition = {
    name: 'wx_send_pat',
    description:
      'Queue a WeChat "pat" (拍一拍) to the current or a specified conversation for automatic paced delivery. Optionally target a specific message with message_id.',
    parameters: {
      type: 'object',
      properties: {
        user_id: { type: 'string', description: 'Target user wxid to pat.' },
        message_id: { type: 'string', description: 'Optional message ID to pat.' },
        conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current chat.' },
      },
      required: ['user_id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const userId = requiredString(args, 'user_id');
      const messageId = optionalString(args, 'message_id');
      const conversationId = resolveConversationId(args, context);
      const nativeSend: Record<string, unknown> = { action: 'pat', userId };
      if (messageId !== undefined) nativeSend.messageId = messageId;
      return enqueueNativeSend(deps, context, {
        tool: 'wx_send_pat',
        sendType: 'pat',
        conversationId,
        summary: `[拍一拍] ${shortText(userId, 120)}`,
        nativeSend,
      });
    },
  };

  const forwardMessage: AgentToolDefinition = {
    name: 'wx_forward_message',
    description:
      'Queue forwarding of 1–100 local messages from a single source conversation to the current or a specified target conversation. Local IDs are resolved to external IDs; duplicates are removed preserving order. mode=combine merges them into one chat record and is the only mode that accepts title.',
    parameters: {
      type: 'object',
      properties: {
        message_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 100,
          description: 'Local message IDs to forward (1–100). Must all belong to the same source conversation.',
        },
        conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current chat.' },
        mode: {
          type: 'string',
          enum: ['separate', 'combine'],
          default: 'separate',
          description: 'Forward separately or combined into one chat record. Defaults to separate.',
        },
        title: { type: 'string', description: 'Optional combined-record title; only allowed with mode=combine.' },
        note: { type: 'string', description: 'Optional note attached to the forwarded messages.' },
      },
      required: ['message_ids'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const rawIds = requiredStringArray(args, 'message_ids', 1, 100);
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const id of rawIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        uniqueIds.push(id);
      }
      const resolved = resolveLocalMessages(deps, context, uniqueIds);
      const fromChat = resolved[0]!.conversationId;
      if (resolved.some((message) => message.conversationId !== fromChat)) {
        throw new Error('只能转发来自同一会话的消息');
      }
      const conversationId = resolveConversationId(args, context);
      let mode: 'separate' | 'combine' = 'separate';
      if (args.mode !== undefined && args.mode !== null) {
        if (args.mode !== 'separate' && args.mode !== 'combine') {
          throw new Error("mode 必须是 'separate' 或 'combine'");
        }
        mode = args.mode;
      }
      const title = optionalString(args, 'title');
      if (title !== undefined && mode !== 'combine') {
        throw new Error('title 仅能与 mode=combine 一起使用');
      }
      const note = optionalString(args, 'note');
      const externalIds = resolved.map((message) => message.externalId!.trim());
      const nativeForward: Record<string, unknown> = { messageIds: externalIds, fromChat, mode };
      if (title !== undefined) nativeForward.title = title;
      if (note !== undefined) nativeForward.note = note;
      const summary = `[转发] ${externalIds.length} 条消息${note !== undefined ? `：${shortText(note, 120)}` : ''}`;
      const item = deps.outbox.enqueue({
        accountId: context.accountId,
        conversationId,
        kind: 'text',
        content: summary,
        source: 'api',
        priority: 5,
        humanDelay: true,
        meta: {
          agent: { runId: context.runId, sessionId: context.sessionId, tool: 'wx_forward_message' },
          nativeForward,
        },
      });
      return jsonOutput({
        queued: true,
        outbox_id: item.id,
        conversation_id: conversationId,
        mode,
        message_count: externalIds.length,
        from_chat: fromChat,
      });
    },
  };

  const downloadMessages: AgentToolDefinition = {
    name: 'wx_download_messages',
    description:
      'Download 1–100 local messages (resolved to native message IDs) as a ZIP archive (default) or individual files into the agent workspace inbox. Supports dry_run to preview a redacted summary without writing files. Returns relative saved_path(s), files, and sizes; never returns base64 bytes.',
    parameters: {
      type: 'object',
      properties: {
        message_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 100,
          description: 'Local message IDs to download (1–100).',
        },
        from_chat: { type: 'string', description: 'Optional source conversation ID; must match every message conversation.' },
        format: {
          type: 'string',
          enum: ['zip', 'dir'],
          default: 'zip',
          description: 'Download format: zip (default) or dir.',
        },
        standard: { type: 'boolean', description: 'Optional: download standard/non-high-definition media when supported.' },
        cached_only: { type: 'boolean', description: 'Optional: use only already cached media when supported.' },
        dry_run: { type: 'boolean', description: 'Optional: return a redacted summary only; do not write files.' },
        wait: { type: 'integer', minimum: 0, maximum: 300, description: 'Optional wait timeout in seconds (0–300).' },
      },
      required: ['message_ids'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const rawIds = requiredStringArray(args, 'message_ids', 1, 100);
      const resolved = resolveLocalMessages(deps, context, rawIds);
      const requestedFromChat = optionalString(args, 'from_chat', true);
      let fromChat: string;
      if (requestedFromChat !== undefined) {
        if (resolved.some((message) => message.conversationId !== requestedFromChat)) {
          throw new Error('from_chat 与消息所属会话不一致');
        }
        fromChat = requestedFromChat;
      } else {
        const conversations = new Set(resolved.map((message) => message.conversationId));
        if (conversations.size > 1) throw new Error('多条消息来自不同会话，无法确定统一 fromChat');
        fromChat = resolved[0]!.conversationId.trim();
        if (!fromChat) throw new Error('消息缺少会话 ID');
      }
      let format: 'zip' | 'dir' = 'zip';
      if (args.format !== undefined && args.format !== null) {
        if (args.format !== 'zip' && args.format !== 'dir') throw new Error("format 必须是 'zip' 或 'dir'");
        format = args.format;
      }
      const standard = optionalBoolean(args, 'standard');
      const cachedOnly = optionalBoolean(args, 'cached_only');
      const dryRun = optionalBoolean(args, 'dry_run');
      const wait = optionalInteger(args, 'wait', 0, 300);
      const payload: Record<string, unknown> = {
        messageIds: resolved.map((message) => message.externalId!.trim()),
        fromChat,
        format,
      };
      if (standard !== undefined) payload.standard = standard;
      if (cachedOnly !== undefined) payload.cachedOnly = cachedOnly;
      if (dryRun !== undefined) payload.dryRun = dryRun;
      if (wait !== undefined) payload.wait = wait;
      const result = await deps.social.perform(
        context.accountId,
        'native/messages' as SocialDomain,
        'download',
        payload,
      );
      if (dryRun === true) {
        return jsonOutput({ ...summarizeDownload(result), dry_run: true });
      }
      if (format === 'zip') {
        const media = mediaFromResult(result, '消息下载');
        const bytes = decodeBase64(media.base64, '消息压缩包');
        assertMaxSize(bytes, deps.config.mediaMaxBytes, '消息压缩包');
        const savedPath = saveWorkspaceFile(
          deps.config.agentWorkspace,
          uniqueOutputName('inbox/messages', '.zip'),
          bytes,
        );
        return jsonOutput({
          saved_path: savedPath,
          saved_paths: [savedPath],
          format: 'zip',
          content_type: media.contentType,
          size: bytes.length,
          files: [{ name: media.filename ?? 'messages.zip', saved_path: savedPath, size: bytes.length }],
          total_size: bytes.length,
        });
      }
      const saved = saveResultFiles(
        deps.config.agentWorkspace,
        result,
        uniqueOutputName('inbox/messages'),
        deps.config.mediaMaxBytes,
        Math.max(deps.config.mediaMaxBytes, ZIP_SAFETY_MIN_BYTES),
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

  const manageMessages: AgentToolDefinition = {
    name: 'wx_manage_messages',
    description:
      'Manage messages: sync; sends-get/lookup/cancel for outbound sends; red-packet-show; red-packet-open; transfer-accept/transfer-refuse. Red-packet-open and transfer actions are real fund operations. If the outcome is unknown, do not blindly retry; verify first.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...MANAGE_ACTIONS],
          description: 'Native message action to perform.',
        },
        message_id: { type: 'string', description: 'Message ID; required for red-packet-show, red-packet-open, transfer-accept, and transfer-refuse.' },
        send_id: { type: 'string', description: 'Send ID; required for sends-get and sends-cancel.' },
        idempotency_key: { type: 'string', description: 'Idempotency key; required for sends-lookup and attached to write actions when provided.' },
        detail: { type: 'boolean', description: 'Optional red-packet-show flag for detailed output.' },
        offset: { type: 'integer', minimum: 0, maximum: 1000000, description: 'Optional red-packet-show offset.' },
        before_timestamp: { type: 'string', description: 'Optional red-packet-show pagination timestamp.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Optional red-packet-show page size (1–50).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const action = requiredString(args, 'action') as ManageAction;
      if (!MANAGE_ACTIONS.includes(action)) throw new Error(`action 不受支持：${action}`);
      const messageId = optionalString(args, 'message_id');
      const sendId = optionalString(args, 'send_id');
      const idempotencyKey = optionalString(args, 'idempotency_key', true);
      const detail = optionalBoolean(args, 'detail');
      const offset = optionalInteger(args, 'offset', 0, 1_000_000);
      const beforeTimestamp = optionalString(args, 'before_timestamp');
      const limit = optionalInteger(args, 'limit', 1, 50);
      const payload: Record<string, unknown> = {};
      const requireParam = (value: string | undefined, key: string): string => {
        if (!value) throw new Error(`${action} 缺少参数 ${key}`);
        return value;
      };
      if (action === 'sends-get' || action === 'sends-cancel') {
        payload.id = requireParam(sendId, 'send_id');
      } else if (action === 'sends-lookup') {
        payload.idempotencyKey = requireParam(idempotencyKey, 'idempotency_key');
      } else if (action === 'red-packet-show') {
        payload.id = requireParam(messageId, 'message_id');
        if (detail !== undefined) payload.detail = detail;
        if (offset !== undefined) payload.offset = offset;
        if (beforeTimestamp !== undefined) payload.beforeTimestamp = beforeTimestamp;
        if (limit !== undefined) payload.limit = limit;
      } else if (action === 'red-packet-open' || action === 'transfer-accept' || action === 'transfer-refuse') {
        payload.id = requireParam(messageId, 'message_id');
      }
      if (MANAGE_WRITE_ACTIONS.has(action) && idempotencyKey !== undefined) {
        payload.idempotencyKey = idempotencyKey;
      }
      const result = await deps.social.perform(
        context.accountId,
        'native/messages' as SocialDomain,
        action,
        payload,
      );
      return jsonOutput(result);
    },
  };

  const downloadMiniprogram: AgentToolDefinition = {
    name: 'wx_download_miniprogram',
    description:
      'Download a WeChat mini program package into the agent workspace inbox. unpack=false (default) saves one .wxapkg file; unpack=true extracts files into an inbox subdirectory. Returns relative saved_path(s), files, and sizes; never returns base64 bytes.',
    parameters: {
      type: 'object',
      properties: {
        app_id: {
          type: 'string',
          pattern: '^wx[0-9a-f]{16}$',
          description: 'Mini program app ID: wx followed by 16 lowercase hexadecimal characters.',
        },
        unpack: {
          type: 'boolean',
          default: false,
          description: 'Whether to unpack the .wxapkg into individual files. Defaults to false.',
        },
      },
      required: ['app_id'],
      additionalProperties: false,
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const appId = requiredString(args, 'app_id');
      if (!APP_ID_PATTERN.test(appId)) {
        throw new Error('app_id 必须是 wx 加 16 位小写十六进制');
      }
      const unpack = optionalBoolean(args, 'unpack') ?? false;
      const result = await deps.social.perform(
        context.accountId,
        'native/miniprogram' as SocialDomain,
        'fetch',
        { appId, unpack },
      );
      if (!unpack) {
        const media = mediaFromResult(result, '小程序包下载');
        const bytes = decodeBase64(media.base64, '小程序包');
        assertMaxSize(bytes, deps.config.mediaMaxBytes, '小程序包');
        const savedPath = saveWorkspaceFile(
          deps.config.agentWorkspace,
          uniqueOutputName('inbox/miniprogram', '.wxapkg'),
          bytes,
        );
        return jsonOutput({
          saved_path: savedPath,
          content_type: media.contentType,
          size: bytes.length,
        });
      }
      const saved = saveResultFiles(
        deps.config.agentWorkspace,
        result,
        uniqueOutputName(`inbox/miniprogram-${safeSegment(appId)}`),
        deps.config.mediaMaxBytes,
        Math.max(deps.config.mediaMaxBytes, ZIP_SAFETY_MIN_BYTES),
      );
      return jsonOutput({
        saved_path: saved.savedPath,
        saved_paths: saved.files.map((file) => file.saved_path),
        files: saved.files,
        total_size: saved.totalSize,
      });
    },
  };

  return [
    sendLink,
    sendMusic,
    sendContactCard,
    sendLocation,
    sendGroupNote,
    sendPat,
    forwardMessage,
    downloadMessages,
    manageMessages,
    downloadMiniprogram,
  ];
}
