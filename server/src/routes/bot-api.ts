import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import type { MessageDirection } from '../domain/types.js';
import { listUsersFromQuery, sendMessageFromBody } from './messages.js';
import { queryInt, queryNumber, queryString } from './helpers.js';

/** Bot API v1：供外部机器人/脚本使用（Bearer Bot Token），管理会话同样可调用。 */
export function registerBotApiRoutes(app: FastifyInstance, bridge: Bridge): void {
  app.get('/api/v1/accounts', async () => ({
    accounts: bridge.accounts.list().map((account) => ({
      id: account.id,
      name: account.name,
      status: account.status,
      enabled: account.enabled,
      adapter: account.adapter,
      wxid: account.wxid,
      nickname: account.nickname,
    })),
  }));

  app.post('/api/v1/messages', async (request, reply) => {
    const headerKey = request.headers['idempotency-key'];
    const item = sendMessageFromBody(bridge, request.body, headerKey, 'api');
    reply.code(202);
    return { outbox: item };
  });

  app.get('/api/v1/messages', async (request) => {
    const query = request.query as Record<string, unknown>;
    const direction = queryString(query.direction);
    const messages = bridge.messages.list({
      accountId: queryString(query.accountId),
      conversationId: queryString(query.conversationId),
      direction: direction === 'in' || direction === 'out' ? (direction as MessageDirection) : undefined,
      since: queryNumber(query.since),
      limit: queryInt(query.limit, 50, 1, 300),
    });
    return { messages };
  });

  app.get('/api/v1/users', async (request) => {
    const query = request.query as Record<string, unknown>;
    return listUsersFromQuery(bridge, query);
  });

  app.get('/api/v1/outbox/:id', async (request) => {
    const { id } = request.params as { id: string };
    return { outbox: bridge.outbox.get(id) };
  });
}
