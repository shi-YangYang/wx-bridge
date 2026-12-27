import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { AdapterSendError } from '../domain/types.js';
import type { Account } from '../domain/types.js';
import { badRequest, notFound, unprocessable } from '../domain/errors.js';
import { parseBody, queryInt, queryString } from './helpers.js';
import { chatActionSchema, recallMessageSchema, stickerSendSchema } from './schemas.js';

function resolveAccount(bridge: Bridge, rawAccountId: unknown): Account {
  const accountId = typeof rawAccountId === 'string' && rawAccountId.trim()
    ? rawAccountId.trim()
    : bridge.accounts.list().length === 1 ? bridge.accounts.list()[0].id : '';
  if (!accountId) throw badRequest('account_required', '请指定 accountId');
  return bridge.accounts.get(accountId);
}

function protocolError(error: unknown): never {
  if (error instanceof AdapterSendError) {
    throw unprocessable('protocol_action_failed', error.message);
  }
  throw error;
}

/** 管理端协议能力 API：已保存表情包、会话状态、群成员、消息撤回与引用/提及发送。 */
export function registerProtocolRoutes(app: FastifyInstance, bridge: Bridge): void {
  app.get('/api/stickers', async (request) => {
    const query = request.query as Record<string, unknown>;
    const account = resolveAccount(bridge, queryString(query.accountId));
    const adapter = bridge.adapters.get(account.adapter);
    if (typeof adapter.listStickers !== 'function') return { items: [], supported: false };
    try {
      return { ...(await adapter.listStickers(account)), supported: true };
    } catch (error) {
      protocolError(error);
    }
  });

  app.get('/api/stickers/:id/preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    const account = resolveAccount(bridge, queryString(query.accountId));
    const adapter = bridge.adapters.get(account.adapter);
    if (typeof adapter.previewSticker !== 'function') {
      throw unprocessable('stickers_unsupported', '当前适配器不支持表情预览');
    }
    try {
      const preview = await adapter.previewSticker(account, id);
      reply.header('Cache-Control', 'private, max-age=3600');
      reply.type(preview.contentType || 'image/png');
      return reply.send(preview.bytes);
    } catch (error) {
      protocolError(error);
    }
  });

  app.post('/api/stickers/send', async (request, reply) => {
    const parsed = parseBody(stickerSendSchema, request.body);
    const account = resolveAccount(bridge, parsed.accountId);
    const item = bridge.outbox.enqueue({
      accountId: account.id,
      conversationId: parsed.conversationId,
      kind: 'sticker',
      source: 'api',
      priority: 5,
      humanDelay: true,
      meta: {
        requestedVia: 'dashboard',
        sticker: { id: parsed.stickerId, ...(parsed.stickerPack ? { pack: parsed.stickerPack } : {}) },
      },
    });
    reply.code(202);
    return { outbox: item };
  });

  app.post('/api/chats/action', async (request) => {
    const parsed = parseBody(chatActionSchema, request.body);
    const account = resolveAccount(bridge, parsed.accountId);
    const adapter = bridge.adapters.get(account.adapter);
    if (typeof adapter.chatAction !== 'function') {
      throw unprocessable('chat_action_unsupported', '当前适配器不支持会话状态操作');
    }
    try {
      return await adapter.chatAction(account, { conversationId: parsed.conversationId, action: parsed.action });
    } catch (error) {
      protocolError(error);
    }
  });

  app.get('/api/chats/info', async (request) => {
    const query = request.query as Record<string, unknown>;
    const conversationId = queryString(query.conversationId);
    if (!conversationId) throw badRequest('invalid_conversation', 'conversationId 不能为空');
    const account = resolveAccount(bridge, queryString(query.accountId));
    const adapter = bridge.adapters.get(account.adapter);
    if (typeof adapter.chatAction !== 'function') {
      throw unprocessable('chat_action_unsupported', '当前适配器不支持会话状态操作');
    }
    try {
      const result = await adapter.chatAction(account, { conversationId, action: 'get' });
      return { chat: result.chat ?? {} };
    } catch (error) {
      protocolError(error);
    }
  });

  app.get('/api/groups/members', async (request) => {
    const query = request.query as Record<string, unknown>;
    const conversationId = queryString(query.conversationId);
    if (!conversationId) throw badRequest('invalid_conversation', 'conversationId 不能为空');
    const account = resolveAccount(bridge, queryString(query.accountId));
    const adapter = bridge.adapters.get(account.adapter);
    if (typeof adapter.groupMembers !== 'function') {
      throw unprocessable('group_members_unsupported', '当前适配器不支持群成员读取');
    }
    try {
      return await adapter.groupMembers(account, { conversationId, limit: queryInt(query.limit, 100, 1, 200) });
    } catch (error) {
      protocolError(error);
    }
  });

  app.post('/api/messages/recall', async (request) => {
    const parsed = parseBody(recallMessageSchema, request.body);
    const account = resolveAccount(bridge, parsed.accountId);
    const message = bridge.messages.findById(parsed.messageId);
    if (!message || message.accountId !== account.id) throw notFound('message_not_found', '消息不存在');
    if (!message.isSelf && message.direction !== 'out') {
      throw unprocessable('recall_not_self', '只能撤回自己发送的消息');
    }
    if (!message.externalId) throw unprocessable('recall_unavailable', '该消息缺少外部消息 ID，无法撤回');
    const adapter = bridge.adapters.get(account.adapter);
    if (typeof adapter.recallMessage !== 'function') {
      throw unprocessable('recall_unsupported', '当前适配器不支持消息撤回');
    }
    try {
      return await adapter.recallMessage(account, { conversationId: message.conversationId, messageId: message.externalId });
    } catch (error) {
      protocolError(error);
    }
  });
}
