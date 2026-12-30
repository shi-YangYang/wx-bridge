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
      'Queue a text message to a conversation for automatic paced delivery. Use only for proactive or cross-conversation messages: the final answer is already delivered to the current chat. Optionally quote a message or mention group members.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Target conversation ID: a contact wxid or a group ID.' },
        text: { type: 'string', description: 'Text to send.' },
        reply_to_message_id: { type: 'string', description: 'Optional ID of a message in this conversation to quote.' },
        mentions: { type: 'array', items: { type: 'string' }, description: 'Optional group member IDs to @mention (up to 20).' },
        mention_all: { type: 'boolean', description: 'Optionally @all in a group when the account allows it.' },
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
    description: 'List recent private and group conversations with their latest message.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum conversations to return (1–50, default 20).' },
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
    description: 'Read recent messages from the current or a specified conversation, optionally filtered by keyword.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Conversation ID. Defaults to the current chat.' },
        search: { type: 'string', description: 'Optional keyword to filter message text or sender name.' },
        limit: { type: 'number', description: 'Maximum messages to return (1–100, default 20).' },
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
      'Download a non-text message attachment (image, sticker, file, voice, or video) into the agent workspace and return its saved path. Use a message ID from wx_get_messages.',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'Message ID returned by wx_get_messages.' },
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
        if (typeof adapter.fetchMedia !== 'function') throw new Error('当前适配器不支持媒体下载（仅 Native API）');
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
    description: 'Get the current sender\'s profile, tags, note, and saved memories.',
    parameters: {
      type: 'object',
      properties: {
        wxid: { type: 'string', description: 'Only the current sender is supported; omit this field.' },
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
    description: 'Save a memory about the current sender. Reuse the same key to update an existing memory.',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Memory text to save.' },
        key: { type: 'string', description: 'Optional key (letters, digits, and _ . -; up to 64 characters).' },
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
    description: 'Update the current sender\'s note, tags, or extended profile attributes. Provide at least one field.',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'New note; an empty string clears it.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Replacement tag list.' },
        profile: { type: 'object', description: 'Replacement JSON object for extended attributes (up to 8 KB).' },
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
        description: 'Queue an image from the agent workspace to the current or a specified conversation. Formats: jpg, jpeg, png, gif, webp. An optional caption is queued as a separate text message.',
      },
      file: {
        name: 'wx_send_file', arg: 'file_path',
        description: 'Queue a file from the agent workspace as an attachment. Executable and script files are rejected. An optional caption is queued as a separate text message.',
      },
      voice: {
        name: 'wx_send_voice', arg: 'voice_path',
        description: 'Queue a voice clip from the agent workspace. Formats: silk, amr, mp3, wav, m4a, ogg. An optional caption is queued as a separate text message.',
      },
      video: {
        name: 'wx_send_video', arg: 'video_path',
        description: 'Queue an MP4 video from the agent workspace. An optional caption is queued as a separate text message.',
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
            description: `Path to the ${kind} file inside the agent workspace.`,
          },
          conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current chat.' },
          caption: { type: 'string', description: 'Optional text to send as a separate queued message.' },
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
    description: 'List saved stickers available to send with wx_send_sticker.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum stickers to return (1–200, default 50).' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.listStickers !== 'function') throw new Error('当前适配器不支持表情包列表（仅 Native API）');
      const result = await adapter.listStickers(context.account);
      const limit = Math.min(200, Math.max(1, Math.floor(toolArgNumber(args, 'limit', 50) ?? 50)));
      return json({ items: result.items.slice(0, limit), total: result.items.length });
    },
  };

  const sendSticker: AgentToolDefinition = {
    name: 'wx_send_sticker',
    description: 'Queue a saved sticker to the current or a specified conversation. Use a sticker ID from wx_list_stickers.',
    parameters: {
      type: 'object',
      properties: {
        sticker_id: { type: 'string', description: 'Sticker ID returned by wx_list_stickers.' },
        conversation_id: { type: 'string', description: 'Target conversation ID. Defaults to the current chat.' },
        sticker_pack: { type: 'string', description: 'Optional pack identifier if the sticker belongs to an added pack.' },
        caption: { type: 'string', description: 'Optional text to send as a separate queued message.' },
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
    description: 'Queue a quoted text reply to a specific message in its conversation. Use a message ID from wx_get_messages.',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'Message ID to quote.' },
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
    description: 'Read chat metadata such as display name, type, unread count, and mute or pin state. Defaults to the current chat.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Conversation ID. Defaults to the current chat.' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const conversationId = (toolArgString(args, 'conversation_id', false) || context.conversationId).trim();
      if (!conversationId) throw new Error('conversation_id 不能为空');
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.chatAction !== 'function') throw new Error('当前适配器不支持会话状态操作（仅 Native API）');
      const result = await adapter.chatAction(context.account, { conversationId, action: 'get' });
      return json({ conversation_id: conversationId, chat: result.chat ?? {} });
    },
  };

  const CHAT_ACTIONS = ['read', 'unread', 'mute', 'unmute', 'pin', 'unpin'] as const;
  const setChatState: AgentToolDefinition = {
    name: 'wx_set_chat_state',
    description: 'Change a chat\'s state: mark read or unread, mute or unmute, or pin or unpin. Defaults to the current chat.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...CHAT_ACTIONS], description: 'State change to apply.' },
        conversation_id: { type: 'string', description: 'Conversation ID. Defaults to the current chat.' },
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
      if (typeof adapter.chatAction !== 'function') throw new Error('当前适配器不支持会话状态操作（仅 Native API）');
      const result = await adapter.chatAction(context.account, { conversationId, action });
      return json({ conversation_id: conversationId, ...result });
    },
  };

  const getGroupMembers: AgentToolDefinition = {
    name: 'wx_get_group_members',
    description: 'List members of a group with their IDs, display names, nicknames, and mention names. Defaults to the current chat.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Group conversation ID. Defaults to the current chat.' },
        limit: { type: 'number', description: 'Maximum members to return (1–200, default 100).' },
      },
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const conversationId = (toolArgString(args, 'conversation_id', false) || context.conversationId).trim();
      if (!conversationId) throw new Error('conversation_id 不能为空');
      const limit = Math.min(200, Math.max(1, Math.floor(toolArgNumber(args, 'limit', 100) ?? 100)));
      const adapter = deps.adapters.get(context.account.adapter);
      if (typeof adapter.groupMembers !== 'function') throw new Error('当前适配器不支持群成员读取（仅 Native API）');
      const result = await adapter.groupMembers(context.account, { conversationId, limit });
      return json({ conversation_id: conversationId, items: result.items });
    },
  };

  const recallMessage: AgentToolDefinition = {
    name: 'wx_recall_message',
    description: 'Recall a message sent by this account. Use a message ID from wx_get_messages; only your own outgoing messages can be recalled.',
    parameters: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'Message ID of an outgoing message.' },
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
      if (typeof adapter.recallMessage !== 'function') throw new Error('当前适配器不支持消息撤回（仅 Native API）');
      const result = await adapter.recallMessage(context.account, { conversationId: message.conversationId, messageId: message.externalId });
      return json({ ...result, local_message_id: messageId });
    },
  };

  const socialCapabilities: AgentToolDefinition = {
    name: 'wx_social_capabilities',
    description: 'Check which social features and event types the current account supports, such as contacts, labels, friend requests, moments, and groups.',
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
    description: `${description} Provide an optional payload with action-specific fields; media paths must be inside the agent workspace.`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...actions], description: 'Action to invoke.' },
        payload: { type: 'object', additionalProperties: true, description: 'Action-specific fields. Media paths must be inside the agent workspace.' },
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
    'Manage contacts: list, find, get, search, lookup, refresh, or sync; update details, privacy flags, remarks, labels, star or block state (set accepts one change category per call); or remove a contact. search returns recipientRef values for friend requests.',
    ['list', 'find', 'get', 'search', 'lookup', 'refresh', 'sync', 'set', 'remove'],
  );
  const contactLabelsTool = socialTool(
    'wx_contact_labels', 'contact-labels',
    'List, refresh, create, rename, or delete contact labels.',
    ['list', 'refresh', 'create', 'rename', 'delete'],
  );
  const friendRequestsTool = socialTool(
    'wx_friend_requests', 'friend-requests',
    'Read or manage friend requests: list or get; send using a recipientRef from wx_contacts search; accept using the current expectedVersion (optionally set chatsOnly, hideMyPosts, or hideTheirPosts); or reject, cancel, or ignore. cancel and ignore only update local records.',
    ['list', 'get', 'send', 'accept', 'reject', 'cancel', 'ignore'],
  );
  const momentsTool = socialTool(
    'wx_moments', 'moments',
    'Read or interact with Moments: list, get, status, read, article, media, download, and notices inspect; like, unlike, comment, uncomment, post, delete, pin, or unpin modify. article reads only mp.weixin.qq.com links; for other links return the original URL. comment, post, and delete can have an uncertain outcome—do not retry blindly.',
    ['list', 'get', 'status', 'read', 'article', 'media', 'download', 'notices', 'notices-read', 'like', 'unlike', 'comment', 'uncomment', 'post', 'delete', 'pin', 'unpin'],
  );
  const groupsTool = socialTool(
    'wx_groups', 'groups',
    'Read and manage groups: list or find, get, refresh, sync, create (2–40 initial members), update name or remark, manage admins, members, pins, announcements, join approval, QR codes, leave, or save and remove contacts.',
    ['list', 'find', 'lookup', 'get', 'refresh', 'sync', 'create', 'rename', 'remark', 'my-name', 'leave', 'join-approval', 'announce', 'clear-announcement', 'admins-add', 'admins-remove', 'members-add', 'members-remove', 'members-list', 'members-get', 'pins-list', 'pins-add', 'pins-remove', 'qr-code', 'save-to-contacts', 'remove-from-contacts'],
  );

  const nativeActions: Record<string, readonly string[]> = {
    me: ['get', 'set', 'qr', 'qr-reset', 'avatar-get', 'avatar-set', 'cover-get', 'cover-set'],
    favorites: ['list', 'get', 'tags', 'article', 'media', 'download', 'add-text', 'add-message', 'add-note', 'edit-note', 'remove', 'star', 'set-tags', 'tags-rename', 'tags-remove'],
    transfers: ['list'],
    miniprogram: ['info', 'fetch'],
    messages: ['transcribe', 'translate', 'article', 'reminders', 'reminder-add', 'reminder-remove', 'download', 'download-detach', 'downloads-get', 'downloads-save', 'downloads-cancel', 'sync', 'sends-get', 'send-status', 'sends-lookup', 'sends-cancel', 'voice-get', 'voice-cancel', 'voice-retry', 'red-packet-show', 'red-packet-open', 'transfer-accept', 'transfer-refuse'],
    chats: ['list', 'find', 'typing', 'fold', 'unfold'],
    stickers: ['list', 'show', 'prepare', 'add', 'remove', 'move', 'sync', 'download', 'packs-list', 'packs-browse', 'packs-show', 'packs-items', 'packs-add', 'packs-remove', 'packs-download'],
    calls: ['status', 'devices'],
    'media-jobs': ['get', 'cancel', 'retry', 'repair-writeback'],
    'account-operations': ['get', 'cancel'],
  };
  const allNativeActions = [...new Set(Object.values(nativeActions).flat())];
  const nativeProtocolTool: AgentToolDefinition = {
    name: 'wx_native_protocol',
    description: 'Call allowlisted native WeChat account features. Use only when the user explicitly requests these account, favorites, transfer, mini program, chat, sticker, call, message, or media-job actions; article reads only support mp.weixin.qq.com links. Prefer dedicated download tools for binary results. Writes may have an uncertain outcome—do not retry blindly.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', enum: ['me', 'favorites', 'transfers', 'miniprogram', 'messages', 'chats', 'stickers', 'calls', 'media-jobs', 'account-operations'], description: 'Feature domain.' },
        action: { type: 'string', enum: allNativeActions, description: 'Action to call; must be supported by the selected domain.' },
        payload: { type: 'object', additionalProperties: true, description: 'Action-specific fields, such as {nickname}, {id, starred}, {ids}, {addTags, removeTags}, {text}, {messageId}, {appId}, {to}, {at}, or {id}.' },
        idempotency_key: { type: 'string', description: 'Optional key that prevents duplicate writes.' },
      },
      required: ['domain', 'action'],
    },
    source: 'wx-bridge',
    async execute(args: JsonObject, context: AgentToolContext): Promise<string> {
      const domain = toolArgString(args, 'domain')!.trim();
      const action = toolArgString(args, 'action')!.trim();
      if (!nativeActions[domain]?.includes(action)) throw new Error(`不支持的 native 动作：${domain}/${action}`);
      const payload = toolArgObject(args, 'payload');
      const idempotencyKey = toolArgString(args, 'idempotency_key', false);
      if (idempotencyKey) payload.idempotencyKey = idempotencyKey;
      const safePath = (value: unknown, kind: 'image' | 'video' | 'file', label: string): string => {
        if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 必须是非空字符串`);
        const local = path.isAbsolute(value) ? value : path.resolve(deps.config.agentWorkspace, value);
        return resolveSendableMedia(local, kind, [deps.config.agentWorkspace, deps.config.mediaDir], deps.config.mediaMaxBytes).path;
      };
      const safePathList = (value: unknown, kind: 'image' | 'video' | 'file', label: string): void => {
        if (value === undefined) return;
        if (!Array.isArray(value)) throw new Error(`${label} 必须是字符串数组`);
        for (let index = 0; index < value.length; index += 1) {
          value[index] = safePath(value[index], kind, `${label}[${index}]`);
        }
      };
      if (domain === 'me' && (action === 'avatar-set' || action === 'cover-set')) {
        for (const key of ['path', 'filePath', 'mediaPath'] as const) {
          if (payload[key] !== undefined) payload[key] = safePath(payload[key], 'image', key);
        }
      }
      if (domain === 'favorites' && (action === 'add-note' || action === 'edit-note')) {
        safePathList(payload.images, 'image', 'images');
        safePathList(payload.videos, 'video', 'videos');
        safePathList(payload.files, 'file', 'files');
      }
      if (domain === 'stickers' && (action === 'prepare' || action === 'add')) {
        for (const key of ['path', 'file', 'filePath'] as const) {
          if (payload[key] === undefined) continue;
          if (typeof payload[key] !== 'string' || !payload[key].trim()) throw new Error(`${key} 必须是非空字符串`);
          const extension = path.posix.extname(String(payload[key]).replace(/\\/g, '/')).toLowerCase();
          const kind = extension === '.mp4' ? 'video' : extension === '.mov' ? 'file' : 'image';
          payload[key] = safePath(payload[key], kind, key);
        }
      }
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
