import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { badRequest } from '../domain/errors.js';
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
  return bridge.outbox.enqueue({
    accountId,
    conversationId: parsed.conversationId,
    content: parsed.text,
    source,
    idempotencyKey: explicitKey?.trim() || undefined,
    meta: { requestedVia: source },
  });
}

export function listUsersFromQuery(bridge: Bridge, query: Record<string, unknown>) {
  const accounts = bridge.accounts.list();
  let accountId = queryString(query.accountId) ?? (accounts.length === 1 ? accounts[0].id : undefined);
  if (!accountId) throw badRequest('account_required', '请指定 accountId');
  bridge.accounts.get(accountId);
  const includeSelfRaw = queryString(query.includeSelf);
  const includeSelf =
    includeSelfRaw === undefined ? true : !['0', 'false', 'no'].includes(includeSelfRaw.toLowerCase());
  return {
    users: bridge.messages.listUsers({
      accountId,
      search: queryString(query.search),
      includeSelf,
      limit: queryInt(query.limit, 100, 1, 500),
    }),
  };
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

  app.get('/api/users', async (request) => {
    const query = request.query as Record<string, unknown>;
    return listUsersFromQuery(bridge, query);
  });

  app.post('/api/messages/send', async (request, reply) => {
    const headerKey = request.headers['idempotency-key'];
    const item = sendMessageFromBody(bridge, request.body, headerKey, 'dashboard');
    reply.code(202);
    return { outbox: item };
  });
}
