import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { badRequest, unprocessable } from '../domain/errors.js';
import type { MessageDirection, OutboxItem, OutboxSource } from '../domain/types.js';
import { parseBody, queryInt, queryNumber, queryString } from './helpers.js';
import { sendMessageSchema } from './schemas.js';

/**
 * 所有「发送消息」HTTP 入口的公共实现：解析 accountId 后统一交给 OutboxService.enqueue，
 * 后续由 SendScheduler + Governor 决定何时真正发送。
 */
export function sendMessageFromBody(
  bridge: Bridge,
  body: unknown,
  headerKey: string | string[] | undefined,
  source: OutboxSource,
): OutboxItem {
  const parsed = parseBody(sendMessageSchema, body);
  const explicitKey = parsed.idempotencyKey ?? (typeof headerKey === 'string' ? headerKey : undefined);
  let accountId = parsed.accountId;
  if (!accountId) {
    const accounts = bridge.accounts.list();
    if (accounts.length !== 1) throw badRequest('account_required', '存在多个或零个账号，请指定 accountId');
    accountId = accounts[0].id;
  }
  const kind = parsed.kind ?? 'text';
  const sendOptions: Record<string, unknown> = {};
  if (parsed.replyToMessageId) {
    if (kind !== 'text') throw unprocessable('quote_requires_text', '引用回复目前仅支持文本消息');
    const target = bridge.messages.findById(parsed.replyToMessageId);
    if (!target || target.accountId !== accountId || target.conversationId !== parsed.conversationId) {
      throw unprocessable('reply_target_invalid', '引用的消息不存在或不属于当前会话');
    }
    if (!target.externalId) throw unprocessable('reply_target_unavailable', '该消息缺少可引用的外部消息 ID');
    sendOptions.quoteMessageId = target.externalId;
  }
  const mentions = (parsed.mentions ?? []).map((item) => item.trim()).filter(Boolean);
  if ((mentions.length > 0 || parsed.mentionAll) && kind !== 'text') {
    throw unprocessable('mention_requires_text', '提及成员目前仅支持文本消息');
  }
  if (mentions.length > 0) sendOptions.mentions = Array.from(new Set(mentions));
  if (parsed.mentionAll) sendOptions.mentionAll = true;
  return bridge.outbox.enqueue({
    accountId,
    conversationId: parsed.conversationId,
    kind,
    content: parsed.text ?? '',
    mediaPath: parsed.mediaPath,
    ...(parsed.fileName ? { fileName: parsed.fileName } : {}),
    source,
    idempotencyKey: explicitKey?.trim() || undefined,
    meta: { requestedVia: source, ...(Object.keys(sendOptions).length > 0 ? { sendOptions } : {}) },
  });
}

export function registerMessageRoutes(app: FastifyInstance, bridge: Bridge): void {
  app.get('/api/conversations', async (request) => {
    const query = request.query as Record<string, unknown>;
    const accounts = bridge.accounts.list();
    const accountId = queryString(query.accountId) ?? (accounts.length === 1 ? accounts[0].id : undefined);
    if (!accountId) throw badRequest('account_required', '请指定 accountId');
    bridge.accounts.get(accountId);
    return { conversations: bridge.messages.listConversations(accountId, queryInt(query.limit, 100, 1, 300)) };
  });

  app.get('/api/messages', async (request) => {
    const query = request.query as Record<string, unknown>;
    const direction = queryString(query.direction);
    if (direction !== undefined && direction !== 'in' && direction !== 'out') {
      throw badRequest('invalid_direction', 'direction 只能是 in 或 out');
    }
    const messages = bridge.messages.list({
      accountId: queryString(query.accountId),
      conversationId: queryString(query.conversationId),
      direction: direction as MessageDirection | undefined,
      search: queryString(query.search),
      since: queryNumber(query.since),
      before: queryNumber(query.before),
      limit: queryInt(query.limit, 80, 1, 300),
    });
    return { messages };
  });

  app.post('/api/messages/send', async (request, reply) => {
    const headerKey = request.headers['idempotency-key'];
    const item = sendMessageFromBody(bridge, request.body, headerKey, 'dashboard');
    reply.code(202);
    return { outbox: item };
  });
}
