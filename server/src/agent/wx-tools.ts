import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import { effectiveLimits } from '../governor/profiles.js';
import type { MessageService } from '../services/messages.js';
import type { OutboxService } from '../services/outbox.js';
import type { UserService } from '../services/users.js';
import type { SocialDomain, SocialService } from '../services/social.js';
import type { AgentToolDefinition, AgentToolContext, JsonObject } from './types.js';
import { toolArgBoolean, toolArgNumber, toolArgString, truncateText } from './types.js';
import { enqueueWechatText } from './text-format.js';
import { assertImageContent, resolveSendableMedia } from '../services/media.js';

export interface WxToolDeps {
  messages: MessageService;
  users: UserService;
  social: SocialService;
  outbox: OutboxService;
  config: AppConfig;
  adapters: AdapterRegistry;
}

function json(value: unknown): string {
  return truncateText(JSON.stringify(value), 12_000);
}

function profileSummary(users: UserService, context: AgentToolContext): JsonObject {
  try {
    const profile = users.getProfile(context.accountId, context.senderId);
    return {
      wxid: profile.wxid,
      nickname: profile.nickname,
      note: profile.note,
      tags: profile.tags,
      profile: profile.profile,
      message_count: profile.messageCount,
      memory_count: profile.memories.length,
      memories: profile.memories.slice(0, 10).map((memory) => ({
        id: memory.id,
        key: memory.key,
        content: truncateText(memory.content, 300),
        updated_at: memory.updatedAt,
      })),
    };
  } catch {
    return {
      wxid: context.senderId,
      nickname: context.senderName || context.senderId,
      note: null,
      tags: [],
      profile: {},
      message_count: 0,
      memory_count: 0,
      memories: [],
    };
  }
}

function resolveWorkspaceFile(workspace: string, rawPath: string): string {
  let root = path.resolve(workspace);
  try {
    root = fs.realpathSync(root);
  } catch {
    // 工作目录尚未创建时保持解析后的路径
  }
  let resolved = path.resolve(root, rawPath);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // 保留原路径，由 outbox 给出“媒体文件不存在”
  }
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('只能发送 Agent 工作目录内的文件');
  }
  return resolved;
}

/** 基于 wx-bridge 领域能力封装的 Agent 工具；所有发送仍走 OutboxService/Governor。 */
export function createWxTools(deps: WxToolDeps): AgentToolDefinition[] {
  const sendMessage: AgentToolDefinition = {
    name: 'wx_send_message',
    description:
      'Send a text message through wx-bridge to a conversation (wxid for private chat or group ID). Supports quoting an existing message and @mentioning group members. The final assistant answer is already delivered to the current conversation; use this only for proactive or cross-conversation sending.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Target conversation ID: peer wxid or group conversation ID.' },
        text: { type: 'string', description: 'Text content to enqueue through outbox and SendGovernor.' },
        reply_to_message_id: { type: 'string', description: 'Optional wx-bridge message_id (from wx_get_messages) to quote in this conversation.' },
        mentions: { type: 'array', items: { type: 'string' }, description: 'Optional group member account IDs to @mention (max 20).' },
        mention_all: { type: 'boolean', description: 'Optional: @all group members (subject to account permission).' },
      },
      required: ['conversation_id', 'text'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const conversationId = toolArgString(args, 'conversation_id')!.trim();
      const text = toolArgString(args, 'text')!.trim();
      if (!conversationId) throw new Error('conversation_id 不能为空');
      if (!text) throw new Error('text 不能为空');
      const sendOptions: Record<string, unknown> = {};
      const replyId = toolArgString(args, 'reply_to_message_id', false)?.trim();
      if (replyId) {
        const target = deps.messages.findById(replyId);
        if (!target || target.accountId !== context.accountId) throw new Error('引用的消息不存在或不属于当前账号');
        if (target.conversationId !== conversationId) throw new Error('引用的消息不属于目标会话');
        if (!target.externalId) throw new Error('引用的消息缺少外部消息 ID');
        sendOptions.quoteMessageId = target.externalId;
      }
      if (args.mentions !== undefined) {
        if (!Array.isArray(args.mentions) || args.mentions.some((item) => typeof item !== 'string')) throw new Error('mentions 必须是字符串数组');
        const mentions = [...new Set((args.mentions as string[]).map((item) => item.trim()).filter(Boolean))].slice(0, 20);
        if (mentions.length > 0) sendOptions.mentions = mentions;
      }
      if (toolArgBoolean(args, 'mention_all', false)) sendOptions.mentionAll = true;
      const delivery = enqueueWechatText({
        outbox: deps.outbox,
        account: context.account,
        conversationId,
        text,
        source: 'api',
        maxChars: effectiveLimits(context.account, deps.config.timezone).content.maxChars,
        priority: 5,
        maxParts: 4,
        humanDelay: true,
        ...(Object.keys(sendOptions).length > 0 ? { sendOptions } : {}),
        meta: { agent: { runId: context.runId, sessionId: context.sessionId, tool: 'wx_send_message' } },
      });
      if (delivery.outboxIds.length === 0) throw new Error(delivery.deliveryError || '消息入队失败');
      return json({
        queued: true,
        outbox_ids: delivery.outboxIds,
        parts: delivery.outboxIds.length,
        conversation_id: conversationId,
        ...(delivery.deliveryError ? { delivery_error: delivery.deliveryError } : {}),
      });
    },
  };

  const listConversations: AgentToolDefinition = {
    name: 'wx_list_conversations',
    description: 'List recent wx-bridge conversations (private chats and groups) with their last message.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum number of conversations to return (1-50, default 20).' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const limit = Math.min(50, Math.max(1, Math.floor(toolArgNumber(args, 'limit', 20) ?? 20)));
      const conversations = deps.messages.listConversations(context.accountId, limit).map((item) => ({
        conversation_id: item.conversationId,
        name: item.name,
        conversation_type: item.conversationType,
        last_at: item.lastAt,
        last_message: {
          sender_id: item.lastMessage.senderId,
          sender_name: item.lastMessage.senderName,
          direction: item.lastMessage.direction,
          content: truncateText(item.lastMessage.content, 300),
        },
      }));
      return json(conversations);
    },
  };

  const getMessages: AgentToolDefinition = {
    name: 'wx_get_messages',
    description: 'Read recent wx-bridge messages. Defaults to the current conversation; supports filtering by keyword.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Conversation ID to read. Defaults to the current conversation.' },
        search: { type: 'string', description: 'Optional keyword to filter message content or sender name.' },
        limit: { type: 'number', description: 'Maximum number of messages (1-100, default 20).' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const conversationId = toolArgString(args, 'conversation_id', false) || context.conversationId;
      const search = toolArgString(args, 'search', false);
      const limit = Math.min(100, Math.max(1, Math.floor(toolArgNumber(args, 'limit', 20) ?? 20)));
      const messages = deps.messages.list({
        accountId: context.accountId,
        conversationId,
        search,
        limit,
      }).map((message) => ({
        message_id: message.id,
        conversation_id: message.conversationId,
        conversation_type: message.conversationType,
        sender_id: message.senderId,
        sender_name: message.senderName,
        direction: message.direction,
        kind: message.kind,
        content: truncateText(message.content, 500),
        created_at: message.createdAt,
        is_self: message.isSelf,
      }));
      return json(messages);
    },
  };

  const getMedia: AgentToolDefinition = {
    name: 'wx_get_media',
    description:
      'Download the attachment of a non-text message (image/sticker/file/voice/video) into the agent workspace inbox using a message_id from wx_get_messages. Requires a sidecar account; size is capped by the media limit. The returned saved_path is relative to the workspace and can be sent with wx_send_image/wx_send_file when appropriate.',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'wx-bridge message_id returned by wx_get_messages.' },
      },
      required: ['message_id'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const messageId = toolArgString(args, 'message_id')!.trim();
      const message = deps.messages.findById(messageId);
      if (!message || message.accountId !== context.accountId) throw new Error('消息不存在或不属于当前账号');
      if (message.kind === 'text') throw new Error('文本消息没有可下载附件');
      let downloaded: { bytes: Buffer; contentType: string; filename: string; size: number; sha256: string } | null = null;
      if (message.mediaPath) {
        try {
          const localKind = message.kind === 'image' || message.kind === 'sticker' || message.kind === 'other'
            ? 'image'
            : message.kind as 'file' | 'voice' | 'video';
          const local = resolveSendableMedia(
            message.mediaPath,
            localKind,
            [deps.config.agentWorkspace, deps.config.mediaDir],
            deps.config.mediaMaxBytes,
          );
          const ext = path.extname(local.name).toLowerCase();
          const contentType = ext === '.png' ? 'image/png'
            : ext === '.gif' ? 'image/gif'
              : ext === '.webp' ? 'image/webp'
                : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
                  : ext === '.mp4' ? 'video/mp4'
                    : ext === '.pdf' ? 'application/pdf'
                      : ext === '.txt' ? 'text/plain'
                        : ext === '.mp3' ? 'audio/mpeg'
                          : ext === '.wav' ? 'audio/wav'
                            : ext === '.amr' ? 'audio/amr'
                              : ext === '.ogg' ? 'audio/ogg'
                                : ext === '.m4a' ? 'audio/mp4'
                                  : ext === '.silk' ? 'audio/silk' : 'application/octet-stream';
          downloaded = { bytes: fs.readFileSync(local.path), contentType, filename: local.name, size: local.size, sha256: local.sha256 };
        } catch {
          downloaded = null;
        }
      }
      if (!downloaded) {
        if (!message.externalId) throw new Error('该消息没有可下载的外部消息 ID');
        const adapter = deps.adapters.get(context.account.adapter);
        if (typeof adapter.fetchMedia !== 'function') throw new Error('当前适配器不支持媒体下载（仅 sidecar）');
        downloaded = await adapter.fetchMedia(context.account, {
          conversationId: message.conversationId,
          messageId: message.externalId,
          maxBytes: deps.config.mediaMaxBytes,
        });
      }
      const mimeExt: Record<string, string> = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/gif': '.gif',
        'image/webp': '.webp',
        'application/pdf': '.pdf',
        'text/plain': '.txt',
        'video/mp4': '.mp4',
      };
      let ext = mimeExt[downloaded.contentType.split(';')[0].trim().toLowerCase()] || '';
      if (!ext && downloaded.filename) {
        const candidate = path.extname(path.basename(downloaded.filename)).toLowerCase();
        if (/^\.[a-z0-9]{1,8}$/.test(candidate)) ext = candidate;
      }
      if (!ext) ext = message.kind === 'image' ? '.png' : message.kind === 'sticker' ? '.sticker' : message.kind === 'video' ? '.mp4' : message.kind === 'voice' ? '.silk' : '.bin';
      if (message.kind === 'image') assertImageContent(downloaded.bytes, ext);
      let workspaceRoot = path.resolve(deps.config.agentWorkspace);
      try {
        workspaceRoot = fs.realpathSync(workspaceRoot);
      } catch {
        // 工作目录尚未创建时使用解析后的绝对路径
      }
      const inboxDir = path.join(workspaceRoot, 'inbox');
      fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
      const fileName = `${message.id.replace(/[^A-Za-z0-9_-]/g, '_')}${ext}`;
      const target = path.join(inboxDir, fileName);
      fs.writeFileSync(target, downloaded.bytes, { mode: 0o600 });
      return json({
        saved_path: `inbox/${fileName}`,
        message_id: message.id,
        kind: message.kind,
        content_type: downloaded.contentType,
        size: downloaded.size,
        sha256: downloaded.sha256,
      });
    },
  };

  const getUserProfile: AgentToolDefinition = {
    name: 'wx_get_user_profile',
    description: 'Get the current sender\'s wx-bridge profile, tags, note and saved memories.',
    parameters: {
      type: 'object',
      properties: {
        wxid: { type: 'string', description: 'Optional; only the current sender is allowed (defaults to the sender).' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const requested = toolArgString(args, 'wxid', false);
      if (requested && requested !== context.senderId) {
        throw new Error('只能查看当前发送者的用户画像');
      }
      return json(profileSummary(deps.users, context));
    },
  };

  const remember: AgentToolDefinition = {
    name: 'wx_remember',
    description: 'Save a memory for the current sender (optional key updates an existing keyed memory).',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Memory content to save.' },
        key: { type: 'string', description: 'Optional key (letters, digits, _ . -; max 64 chars); same key updates the memory.' },
      },
      required: ['content'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const content = toolArgString(args, 'content')!;
      const key = toolArgString(args, 'key', false);
      const memory = deps.users.addMemory(context.accountId, context.senderId, { content, key, source: 'api' });
      return json(memory);
    },
  };

  const updateProfile: AgentToolDefinition = {
    name: 'wx_update_profile',
    description: 'Update the current sender\'s profile (note, tags and/or JSON profile attributes).',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'Profile note/remark (empty string clears it).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Full replacement list of tags.' },
        profile: { type: 'object', description: 'Full replacement JSON object for extended profile attributes (max 8KB).' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const input: { note?: string; tags?: string[]; profile?: Record<string, unknown> } = {};
      if (args.note !== undefined) {
        if (typeof args.note !== 'string') throw new Error('note 必须是字符串');
        input.note = args.note;
      }
      if (args.tags !== undefined) {
        if (!Array.isArray(args.tags) || args.tags.some((tag) => typeof tag !== 'string')) throw new Error('tags 必须是字符串数组');
        input.tags = args.tags as string[];
      }
      if (args.profile !== undefined) {
        if (!args.profile || typeof args.profile !== 'object' || Array.isArray(args.profile)) throw new Error('profile 必须是 JSON 对象');
        input.profile = args.profile as Record<string, unknown>;
      }
      if (Object.keys(input).length === 0) throw new Error('至少提供 note、tags 或 profile 之一');
      const updated = deps.users.updateProfile(context.accountId, context.senderId, input);
      return json({
        wxid: updated.wxid,
        nickname: updated.nickname,
        note: updated.note,
        tags: updated.tags,
        profile: updated.profile,
        updated_at: updated.updatedAt,
      });
    },
  };

  const mediaTool = (kind: 'image' | 'file' | 'voice' | 'video'): AgentToolDefinition => {
    const configs = {
      image: {
        name: 'wx_send_image', arg: 'image_path',
        description: 'Send an image file from the agent workspace to a conversation. Defaults to the current conversation. Supported: jpg/jpeg/png/gif/webp within size limits; enqueued through outbox and SendGovernor.',
      },
      file: {
        name: 'wx_send_file', arg: 'file_path',
        description: 'Send a file attachment from the agent workspace to a conversation. Defaults to the current conversation. Executable/script extensions are blocked; enqueued through outbox and SendGovernor.',
      },
      voice: {
        name: 'wx_send_voice', arg: 'voice_path',
        description: 'Send a voice file from the agent workspace to a conversation. Defaults to the current conversation. Supported: silk/amr/mp3/wav/m4a/ogg within size limits; enqueued through outbox and SendGovernor.',
      },
      video: {
        name: 'wx_send_video', arg: 'video_path',
        description: 'Send an mp4 video from the agent workspace to a conversation. Defaults to the current conversation; enqueued through outbox and SendGovernor.',
      },
    } as const;
    const config = configs[kind];
    return {
      name: config.name,
      description: config.description,
      parameters: {
        type: 'object',
        properties: {
          [config.arg]: {
            type: 'string',
            description: `Path to the ${kind} file inside the agent workspace (relative paths resolve against the workspace).`,
          },
          conversation_id: { type: 'string', description: 'Target conversation ID (peer wxid or group ID). Defaults to the current conversation.' },
          caption: { type: 'string', description: 'Optional caption; enqueued as a separate governed text message by the core.' },
        },
        required: [config.arg],
      },
      source: 'wx-bridge',
      async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
        const rawPath = toolArgString(args, config.arg)!;
        const mediaPath = resolveWorkspaceFile(deps.config.agentWorkspace, rawPath);
        const conversationId = (toolArgString(args, 'conversation_id', false) || context.conversationId).trim();
        if (!conversationId) throw new Error('conversation_id 不能为空');
        const caption = toolArgString(args, 'caption', false) || '';
        const item = deps.outbox.enqueue({
          accountId: context.accountId,
          conversationId,
          kind,
          mediaPath,
          content: caption,
          source: 'api',
          priority: 5,
          humanDelay: true,
          meta: { agent: { runId: context.runId, sessionId: context.sessionId, tool: config.name } },
        });
        return json({
          queued: true,
          outbox_id: item.id,
          kind: item.kind,
          conversation_id: conversationId,
          media: item.meta?.media,
          caption_outbox_id: item.meta?.captionOutboxId,
        });
      },
    };
  };

  const listStickers: AgentToolDefinition = {
    name: 'wx_list_stickers',
    description: 'List saved WeChat stickers (stable sticker_id, optional caption/pack) that can be sent with wx_send_sticker. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum number of stickers to return (1-200, default 50).' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.listStickers !== 'function') throw new Error('当前适配器不支持表情包列表（仅 sidecar）');
      const result = await adapter.listStickers(context.account);
      const limit = Math.min(200, Math.max(1, Math.floor(toolArgNumber(args, 'limit', 50) ?? 50)));
      return json({ items: result.items.slice(0, limit), total: result.items.length });
    },
  };

  const sendSticker: AgentToolDefinition = {
    name: 'wx_send_sticker',
    description: 'Send a saved WeChat sticker by sticker_id from wx_list_stickers. Defaults to the current conversation. Enqueued as outbox kind sticker and delivered through SendGovernor.',
    parameters: {
      type: 'object',
      properties: {
        sticker_id: { type: 'string', description: 'Stable sticker ID returned by wx_list_stickers.' },
        conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current conversation.' },
        sticker_pack: { type: 'string', description: 'Optional pack identity if the sticker comes from an added official pack.' },
        caption: { type: 'string', description: 'Optional caption sent as a separate governed text message.' },
      },
      required: ['sticker_id'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const stickerId = toolArgString(args, 'sticker_id')!.trim();
      if (!stickerId) throw new Error('sticker_id 不能为空');
      const conversationId = (toolArgString(args, 'conversation_id', false) || context.conversationId).trim();
      if (!conversationId) throw new Error('conversation_id 不能为空');
      const pack = toolArgString(args, 'sticker_pack', false)?.trim();
      const caption = toolArgString(args, 'caption', false)?.trim() || '';
      const item = deps.outbox.enqueue({
        accountId: context.accountId,
        conversationId,
        kind: 'sticker',
        content: caption,
        source: 'api',
        priority: 5,
        humanDelay: true,
        meta: {
          agent: { runId: context.runId, sessionId: context.sessionId, tool: 'wx_send_sticker' },
          sticker: { id: stickerId, ...(pack ? { pack } : {}) },
        },
      });
      return json({
        queued: true,
        outbox_id: item.id,
        kind: item.kind,
        conversation_id: conversationId,
        sticker_id: stickerId,
        ...(item.meta?.captionOutboxId ? { caption_outbox_id: item.meta.captionOutboxId } : {}),
      });
    },
  };

  const replyMessage: AgentToolDefinition = {
    name: 'wx_reply_message',
    description: 'Reply to a specific wx-bridge message (from wx_get_messages) in the same conversation, quoting it in WeChat. Text is enqueued through outbox and SendGovernor.',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'wx-bridge message_id to quote.' },
        text: { type: 'string', description: 'Reply text.' },
      },
      required: ['message_id', 'text'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const messageId = toolArgString(args, 'message_id')!.trim();
      const text = toolArgString(args, 'text')!.trim();
      const target = deps.messages.findById(messageId);
      if (!target || target.accountId !== context.accountId) throw new Error('消息不存在或不属于当前账号');
      if (!target.externalId) throw new Error('引用的消息缺少外部消息 ID');
      if (!text) throw new Error('text 不能为空');
      const delivery = enqueueWechatText({
        outbox: deps.outbox,
        account: context.account,
        conversationId: target.conversationId,
        text,
        source: 'api',
        maxChars: effectiveLimits(context.account, deps.config.timezone).content.maxChars,
        priority: 5,
        maxParts: 4,
        humanDelay: true,
        sendOptions: { quoteMessageId: target.externalId },
        meta: { agent: { runId: context.runId, sessionId: context.sessionId, tool: 'wx_reply_message' } },
      });
      if (delivery.outboxIds.length === 0) throw new Error(delivery.deliveryError || '回复入队失败');
      return json({ queued: true, outbox_ids: delivery.outboxIds, replied_to: messageId, conversation_id: target.conversationId });
    },
  };

  const getChatInfo: AgentToolDefinition = {
    name: 'wx_get_chat_info',
    description: 'Read live WeChat chat metadata (display name, kind, unread count, muted/pinned flags) via sidecar.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Conversation ID. Defaults to the current conversation.' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const conversationId = (toolArgString(args, 'conversation_id', false) || context.conversationId).trim();
      if (!conversationId) throw new Error('conversation_id 不能为空');
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.chatAction !== 'function') throw new Error('当前适配器不支持会话状态操作（仅 sidecar）');
      const result = await adapter.chatAction(context.account, { conversationId, action: 'get' });
      return json({ conversation_id: conversationId, chat: result.chat ?? {} });
    },
  };

  const CHAT_ACTIONS = ['read', 'unread', 'mute', 'unmute', 'pin', 'unpin'] as const;
  const setChatState: AgentToolDefinition = {
    name: 'wx_set_chat_state',
    description: 'Change a WeChat chat state via sidecar: read, unread, mute, unmute, pin or unpin. Defaults to the current conversation.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...CHAT_ACTIONS], description: 'State action to apply.' },
        conversation_id: { type: 'string', description: 'Conversation ID. Defaults to the current conversation.' },
      },
      required: ['action'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const rawAction = toolArgString(args, 'action')!.trim();
      if (!CHAT_ACTIONS.includes(rawAction as typeof CHAT_ACTIONS[number])) throw new Error('action 不受支持');
      const action = rawAction as typeof CHAT_ACTIONS[number];
      const conversationId = (toolArgString(args, 'conversation_id', false) || context.conversationId).trim();
      if (!conversationId) throw new Error('conversation_id 不能为空');
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.chatAction !== 'function') throw new Error('当前适配器不支持会话状态操作（仅 sidecar）');
      const result = await adapter.chatAction(context.account, { conversationId, action });
      return json({ conversation_id: conversationId, ...result });
    },
  };

  const getGroupMembers: AgentToolDefinition = {
    name: 'wx_get_group_members',
    description: 'List members of a WeChat group (id, display name, nickname, mention name) via sidecar. Defaults to the current conversation.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Group conversation ID. Defaults to the current conversation.' },
        limit: { type: 'number', description: 'Maximum members to return (1-200, default 100).' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const conversationId = (toolArgString(args, 'conversation_id', false) || context.conversationId).trim();
      if (!conversationId) throw new Error('conversation_id 不能为空');
      const limit = Math.min(200, Math.max(1, Math.floor(toolArgNumber(args, 'limit', 100) ?? 100)));
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.groupMembers !== 'function') throw new Error('当前适配器不支持群成员读取（仅 sidecar）');
      const result = await adapter.groupMembers(context.account, { conversationId, limit });
      return json({ conversation_id: conversationId, items: result.items });
    },
  };

  const recallMessage: AgentToolDefinition = {
    name: 'wx_recall_message',
    description: 'Recall a message sent by this account (from wx_get_messages) using its wx-bridge message_id. Only own outgoing messages can be recalled.',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'wx-bridge message_id of an outgoing message.' },
      },
      required: ['message_id'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const messageId = toolArgString(args, 'message_id')!.trim();
      const message = deps.messages.findById(messageId);
      if (!message || message.accountId !== context.accountId) throw new Error('消息不存在或不属于当前账号');
      if (!message.isSelf && message.direction !== 'out') throw new Error('只能撤回自己发送的消息');
      if (!message.externalId) throw new Error('该消息缺少外部消息 ID，无法撤回');
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.recallMessage !== 'function') throw new Error('当前适配器不支持消息撤回（仅 sidecar）');
      const result = await adapter.recallMessage(context.account, { conversationId: message.conversationId, messageId: message.externalId });
      return json({ ...result, local_message_id: messageId });
    },
  };

  const socialCapabilities: AgentToolDefinition = {
    name: 'wx_social_capabilities',
    description: 'Read which social extensions the bound account supports: contacts, contact_labels, friend_requests, moments, groups and live social event names. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    source: 'wx-bridge',
    async execute(_args: JsonObject, context: AgentToolContext): Promise<string> {
      return json(deps.social.capabilities(context.accountId));
    },
  };

  const toolArgObject = (args: JsonObject, key: string): Record<string, unknown> => {
    const raw = args[key];
    if (raw === undefined || raw === null) return {};
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {
        throw new Error(`${key} 必须是 JSON 对象`);
      }
      throw new Error(`${key} 必须是 JSON 对象`);
    }
    if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
    throw new Error(`${key} 必须是 JSON 对象`);
  };

  const socialTool = (
    name: string,
    domain: SocialDomain,
    description: string,
    actions: readonly string[],
  ): AgentToolDefinition => ({
    name,
    description: `${description} Actions: ${actions.join(', ')}. Pass action plus an optional payload object (or JSON string) matching the wx-bridge social API; writes are audited and return action_id.`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...actions], description: 'Social action to invoke.' },
        payload: { type: 'object', additionalProperties: true, description: 'Action payload; paths for uploaded media must stay inside the Agent workspace.' },
      },
      required: ['action'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const action = toolArgString(args, 'action')!.trim();
      if (!actions.includes(action)) throw new Error(`不支持的 ${domain} 动作：${action}`);
      const payload = toolArgObject(args, 'payload');
      const workspaceFile = (value: unknown, kind: 'image' | 'video'): string | undefined => {
        if (value === undefined || value === null || value === '') return undefined;
        if (typeof value !== 'string') throw new Error('媒体路径必须是字符串');
        if (/^https?:\/\//i.test(value)) return value;
        const local = path.isAbsolute(value) ? value : path.resolve(deps.config.agentWorkspace, value);
        const safe = resolveSendableMedia(local, kind, [deps.config.agentWorkspace], deps.config.mediaMaxBytes);
        return safe.path;
      };
      if (domain === 'moments' && action === 'post') {
        if (Array.isArray(payload.images)) payload.images = payload.images.map((item) => workspaceFile(item, 'image'));
        if (payload.video !== undefined) payload.video = workspaceFile(payload.video, 'video');
        for (const key of ['cover', 'photoCover'] as const) {
          if (typeof payload[key] === 'string' && !/^https?:\/\//i.test(payload[key])) payload[key] = workspaceFile(payload[key], 'image');
        }
      }
      if (domain === 'contacts' && action === 'set') {
        for (const key of ['remarkImage', 'remarkImagePath', 'remarkImageMediaPath'] as const) {
          if (typeof payload[key] === 'string') payload[key] = workspaceFile(payload[key], 'image');
        }
      }
      const result = await deps.social.perform(context.accountId, domain, action, payload);
      return json(result);
    },
  });

  const contactsTool = socialTool(
    'wx_contacts', 'contacts',
    'Read and manage WeChat contacts: list/find/get/search/lookup/refresh/sync contacts; set privacy flags, remark, description, labels, star/block, remark image; remove a contact. search returns opaque recipientRef candidates for friend requests; remote writes are audited.',
    ['list', 'find', 'get', 'search', 'lookup', 'refresh', 'sync', 'set', 'remove'],
  );
  const contactLabelsTool = socialTool(
    'wx_contact_labels', 'contact-labels',
    'List, refresh, create, rename or delete contact labels.',
    ['list', 'refresh', 'create', 'rename', 'delete'],
  );
  const friendRequestsTool = socialTool(
    'wx_friend_requests', 'friend-requests',
    'Inspect incoming/outgoing friend requests, send a request with an opaque recipientRef, accept an exact expectedVersion (optional chatsOnly/hideMyPosts/hideTheirPosts), or reject/cancel/ignore. reject submits the real remote rejection via our native core verifyuser opcode 4 and reports remoteRejected=true only on confirmed acceptance; cancel/ignore are local-only. Legacy binaries fall back to local deletion and report localOnly=true. Writes accept idempotencyKey.',
    ['list', 'get', 'send', 'accept', 'reject', 'cancel', 'ignore'],
  );
  const momentsTool = socialTool(
    'wx_moments', 'moments',
    'Read/interact with WeChat Moments. list/get/status/read/article/media/download/notices inspect; like/unlike/comment/uncomment/pin/unpin/delete modify; post publishes with text/images/video/link/article/card, onlyMe/visibleTo/hiddenFrom/hiddenFromLabels and mentions. article only reads mp.weixin.qq.com Official Account articles; for other share links return the original URL instead of calling article. comment/post/delete require idempotencyKey and can return outcomeUnknown; do not blindly repost. Images/video must be files in the Agent workspace; use inbox paths from wx_get_media.',
    ['list', 'get', 'status', 'read', 'article', 'media', 'download', 'notices', 'notices-read', 'like', 'unlike', 'comment', 'uncomment', 'post', 'delete', 'pin', 'unpin'],
  );
  const groupsTool = socialTool(
    'wx_groups', 'groups',
    'Read and manage WeChat groups: list (with search or find), get/refresh/sync, create (2-40 initial members), rename, remark, my-name, leave, join-approval, announce/clear-announcement, admins add/remove, members list/get/add/remove, pins list/add/remove, qr-code, save-to-contact/remove-from-contacts. Group mutations are audited and idempotencyKey is supported where the native core accepts it.',
    ['list', 'find', 'lookup', 'get', 'refresh', 'sync', 'create', 'rename', 'remark', 'my-name', 'leave', 'join-approval', 'announce', 'clear-announcement', 'admins-add', 'admins-remove', 'members-add', 'members-remove', 'members-list', 'members-get', 'pins-list', 'pins-add', 'pins-remove', 'qr-code', 'save-to-contacts', 'remove-from-contacts'],
  );

  const nativeProtocolTool: AgentToolDefinition = {
    name: 'wx_native_protocol',
    description: 'Invoke allowlisted extensions of the owned native core: profile get/set/qr/qr-reset; favorites list/get/tags/article/media/add-text/add-message/remove/star/set-tags/tags-rename/tags-remove; transfers list (read-only); miniprogram info (read-only); messages transcribe/translate/article/reminders/reminder-add/reminder-remove; account-operations get/cancel. Writes are audited with idempotency and unknown-outcome protection; only perform profile/favorites/message mutations when the user explicitly asked. messages/article reads only mp.weixin.qq.com Official Account articles; plain links cannot be fetched through it. Transfers never expose automatic accept/refuse.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', enum: ['me', 'favorites', 'transfers', 'miniprogram', 'messages', 'account-operations'] },
        action: { type: 'string', description: 'Action for the selected domain.' },
        payload: { type: 'object', additionalProperties: true, description: 'Action payload, e.g. {nickname}, {id, starred}, {ids}, {addTags, removeTags}, {text}, {messageId}, {appId}, {to}, {at}, or {id}.' },
        idempotency_key: { type: 'string', description: 'Optional idempotency key for write actions.' },
      },
      required: ['domain', 'action'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const nativeActions: Record<string, readonly string[]> = {
        me: ['get', 'set', 'qr', 'qr-reset'],
        favorites: ['list', 'get', 'tags', 'article', 'media', 'add-text', 'add-message', 'remove', 'star', 'set-tags', 'tags-rename', 'tags-remove'],
        transfers: ['list'],
        miniprogram: ['info'],
        messages: ['transcribe', 'translate', 'article', 'reminders', 'reminder-add', 'reminder-remove'],
        'account-operations': ['get', 'cancel'],
      };
      const domain = toolArgString(args, 'domain')!.trim();
      const action = toolArgString(args, 'action')!.trim();
      if (!nativeActions[domain]?.includes(action)) throw new Error(`不支持的 native 动作：${domain}/${action}`);
      const payload = toolArgObject(args, 'payload');
      const idempotencyKey = toolArgString(args, 'idempotency_key', false);
      if (idempotencyKey) payload.idempotencyKey = idempotencyKey;
      const result = await deps.social.perform(context.accountId, `native/${domain}` as SocialDomain, action, payload);
      return json(result);
    },
  };

  return [
    sendMessage,
    socialCapabilities,
    nativeProtocolTool,
    contactsTool,
    contactLabelsTool,
    friendRequestsTool,
    momentsTool,
    groupsTool,
    listStickers,
    sendSticker,
    replyMessage,
    getChatInfo,
    setChatState,
    getGroupMembers,
    recallMessage,
    listConversations,
    getMessages,
    getMedia,
    getUserProfile,
    remember,
    updateProfile,
    mediaTool('image'),
    mediaTool('file'),
    mediaTool('voice'),
    mediaTool('video'),
  ];
}
