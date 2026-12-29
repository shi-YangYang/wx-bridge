import { z } from 'zod';
import { governorLimitsSchema } from '../governor/profiles.js';
import { WEBHOOK_EVENTS } from '../services/webhooks.js';

export const httpUrlSchema = z.string().max(2000).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}, '必须是 http(s) URL');

export const accountCreateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  /** 省略 adapter 时由本地 CLI 注入的本机 Native API 自动接入（小白化添加账号）。 */
  adapter: z.enum(['native-api', 'mock']).optional(),
  adapterConfig: z.record(z.string(), z.unknown()).optional().default({}),
  profile: z.enum(['cautious', 'balanced', 'custom']).optional().default('cautious'),
  limits: governorLimitsSchema.optional(),
  warmupStartedAt: z.number().int().nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.profile === 'custom' && !value.limits) {
    ctx.addIssue({ code: 'custom', message: '自定义档案必须提供完整限额', path: ['limits'] });
  }
});

export const accountUpdateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  adapterConfig: z.record(z.string(), z.unknown()).optional(),
  warmupStartedAt: z.number().int().nullable().optional(),
}).strict();

export const ruleFieldsSchema = z.object({
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().optional().default(true),
  priority: z.number().int().min(0).max(100_000).optional().default(100),
  matchType: z.enum(['exact', 'contains', 'prefix', 'regex', 'any']),
  pattern: z.string().max(500).optional().default(''),
  scope: z.enum(['all', 'private', 'group']).optional().default('all'),
  scopeIds: z.array(z.string().trim().min(1).max(128)).max(200).optional().default([]),
  replyText: z.string().trim().min(1).max(4000),
  cooldownSec: z.number().int().min(0).max(2_592_000).optional().default(300),
  maxPerDay: z.number().int().min(0).max(1_000_000).optional().default(50),
  oncePerConversation: z.boolean().optional().default(false),
});

export const ruleCreateSchema = ruleFieldsSchema.superRefine((value, ctx) => {
  if (value.matchType !== 'any' && value.pattern.trim() === '') {
    ctx.addIssue({ code: 'custom', message: '该匹配方式需要填写关键词或正则', path: ['pattern'] });
  }
  if (value.matchType === 'regex') {
    try {
      new RegExp(value.pattern);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: `正则表达式无效：${(error as Error).message}`, path: ['pattern'] });
    }
  }
});

export const ruleTestSchema = z.object({
  text: z.string().min(1).max(4000),
  conversationType: z.enum(['private', 'group']).optional().default('private'),
  nickname: z.string().max(80).optional(),
  conversationId: z.string().max(128).optional(),
  accountId: z.string().trim().min(1).max(80).optional(),
});

export const sendMessageSchema = z.object({
  accountId: z.string().trim().min(1).max(80).optional(),
  conversationId: z.string().trim().min(1).max(128),
  kind: z.enum(['text', 'image', 'file', 'voice', 'video']).optional(),
  text: z.string().max(20_000).optional(),
  mediaPath: z.string().trim().min(1).max(1000).optional(),
  fileName: z.string().trim().min(1).max(200).optional(),
  idempotencyKey: z.string().max(200).optional(),
  replyToMessageId: z.string().trim().min(1).max(200).optional(),
  mentions: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
  mentionAll: z.boolean().optional(),
}).superRefine((value, ctx) => {
  const kind = value.kind ?? 'text';
  if (kind === 'text' && !(value.text && value.text.trim())) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: '文本消息需要非空 text' });
  }
  if (kind === 'text' && value.mediaPath) {
    ctx.addIssue({ code: 'custom', path: ['mediaPath'], message: '文本消息不能携带 mediaPath' });
  }
  if (kind !== 'text' && !value.mediaPath) {
    ctx.addIssue({ code: 'custom', path: ['mediaPath'], message: `${kind} 消息需要 mediaPath` });
  }
});

export const stickerSendSchema = z.object({
  accountId: z.string().trim().min(1).max(80).optional(),
  conversationId: z.string().trim().min(1).max(128),
  stickerId: z.string().trim().min(1).max(200),
  stickerPack: z.string().trim().min(1).max(200).optional(),
});

export const chatActionSchema = z.object({
  accountId: z.string().trim().min(1).max(80).optional(),
  conversationId: z.string().trim().min(1).max(128),
  action: z.enum(['get', 'read', 'unread', 'mute', 'unmute', 'pin', 'unpin']),
});

export const recallMessageSchema = z.object({
  accountId: z.string().trim().min(1).max(80).optional(),
  messageId: z.string().trim().min(1).max(200),
});

export const mediaUploadSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  kind: z.enum(['image', 'file', 'voice', 'video']),
  contentBase64: z.string().min(1),
});

export const tokenCreateSchema = z.object({ name: z.string().trim().min(1).max(60) });

export const userProfileUpdateSchema = z
  .object({
    note: z.string().trim().max(2000).nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(50).optional(),
    profile: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, '至少提供一个要修改的画像字段');

export const memoryCreateSchema = z.object({
  key: z.string().trim().min(1).max(64).optional(),
  content: z.string().trim().min(1).max(2000),
  source: z.enum(['command', 'api', 'cli', 'system']).optional().default('api'),
});

export const agentConversationReplySchema = z.object({
  accountId: z.string().trim().min(1).max(80),
  conversationId: z.string().trim().min(1).max(128),
  mode: z.enum(['inherit', 'on', 'off']),
}).strict();

export const agentConversationReplyBulkSchema = z.object({
  accountId: z.string().trim().min(1).max(80),
  mode: z.enum(['inherit', 'on', 'off']),
}).strict();

export const agentChatSchema = z.object({
  accountId: z.string().trim().min(1).optional(),
  conversationId: z.string().trim().min(1).max(200),
  conversationType: z.enum(['private', 'group']).optional(),
  senderId: z.string().trim().min(1).max(200).optional(),
  senderName: z.string().trim().max(200).nullable().optional(),
  text: z.string().trim().min(1).max(20000),
  deliver: z.boolean().optional(),
  messageId: z.string().trim().max(200).nullable().optional(),
  imageMessageIds: z.array(z.string().trim().min(1).max(200)).max(4).optional(),
});

export const agentSettingsSchema = z.object({
  profileId: z.string().trim().min(1, '缺少 API 配置 ID').max(120).optional(),
  autoReply: z.boolean().optional(),
  systemPrompt: z.string().max(12_000, '系统提示词不能超过 12000 个字符').optional(),
  temperature: z.number().min(0, 'temperature 范围为 0–2').max(2, 'temperature 范围为 0–2').optional(),
  maxSteps: z.number().int('最大步数必须是整数').min(0, '最大步数范围为 0–200，0 表示无上限').max(200, '最大步数范围为 0–200，0 表示无上限').optional(),
  historyLimit: z.number().int('历史条数必须是整数').min(2, '历史条数范围为 2–200').max(200, '历史条数范围为 2–200').optional(),
  contextMaxChars: z.number().int('上下文容量必须是整数').min(0, '上下文容量范围为 0–1000000，0 表示无上限').max(1_000_000, '上下文容量范围为 0–1000000，0 表示无上限').optional(),
  model: z.string().trim().max(200, '模型 ID 不能超过 200 个字符').optional(),
  reasoningEffort: z.string().trim().max(32, '思考强度名称不能超过 32 个字符').optional(),
  maxTokens: z.number().int('最大输出 token 必须是整数').min(0, '最大输出 token 范围为 0–32768').max(32768, '最大输出 token 范围为 0–32768').optional(),
  enabledTools: z.array(z.string().trim().min(1).max(120)).max(64, '最多选择 64 个工具').optional(),
}).strict().refine((value) => Object.keys(value).length > 0, '至少修改一项 Agent 设置');

const agentApiProfileFields = {
  name: z.string().trim().min(1, '请填写 API 名称').max(60, 'API 名称不能超过 60 个字符'),
  baseUrl: z.string().trim().min(1, '请填写 API 地址').max(500, 'API 地址过长'),
  apiKey: z.string().trim().max(500, 'API Key 过长').optional(),
  presetId: z.string().trim().max(60, '预设标识过长').optional(),
};
export const agentApiProfileSchema = z.object({
  id: z.string().trim().min(1).max(120).optional(),
  ...agentApiProfileFields,
}).strict();
export const agentApiTestSchema = z.object({
  id: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().max(60).optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().max(500).optional(),
  presetId: z.string().trim().max(60).optional(),
}).strict();

export const webhookCreateSchema = z.object({
  url: httpUrlSchema,
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).optional().default(['message.inbound']),
  secret: z.string().min(8).max(200).optional(),
  enabled: z.boolean().optional().default(true),
});

export const webhookUpdateSchema = z.object({
  url: httpUrlSchema.optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).optional(),
  secret: z.string().min(8).max(200).optional(),
  enabled: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, '至少提供一个要修改的字段');

export const devInboundSchema = z.object({
  conversationId: z.string().trim().min(1).max(128),
  conversationName: z.string().max(128).optional(),
  conversationType: z.enum(['private', 'group']).optional().default('private'),
  senderId: z.string().max(128).optional(),
  senderName: z.string().max(128).optional(),
  kind: z.enum(['text', 'image', 'file', 'voice', 'video', 'other']).optional().default('text'),
  content: z.string().max(10_000).optional().default(''),
  isSelf: z.boolean().optional().default(false),
  externalId: z.string().max(128).optional(),
  timestamp: z.number().int().optional(),
});

export const devFaultSchema = z.object({
  codes: z.array(z.enum(['risk', 'transient', 'invalid', 'offline', 'unsupported'])).min(1).max(20),
});

export const devRiskSchema = z.object({
  type: z.enum(['rate_limited', 'verification_required', 'environment_abnormal', 'session_expired', 'other']).optional().default('rate_limited'),
  message: z.string().max(500).optional(),
});
