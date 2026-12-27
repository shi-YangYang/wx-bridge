import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { badRequest } from '../domain/errors.js';
import type { OutboxStatus } from '../domain/types.js';
import { queryInt, queryString } from './helpers.js';

const STATUSES: readonly OutboxStatus[] = ['pending', 'sending', 'sent', 'failed', 'cancelled', 'expired', 'blocked'];

export function registerOutboxRoutes(app: FastifyInstance, bridge: Bridge): void {
  app.get('/api/outbox', async (request) => {
    const query = request.query as Record<string, unknown>;
    const status = queryString(query.status);
    if (status !== undefined && !STATUSES.includes(status as OutboxStatus)) {
      throw badRequest('invalid_status', `status 只能是 ${STATUSES.join(' / ')}`);
    }
    const accountId = queryString(query.accountId);
    const items = bridge.outbox.list({
      accountId,
      status: status as OutboxStatus | undefined,
      limit: queryInt(query.limit, 100, 1, 300),
    });
    return { items, counts: bridge.outbox.countByStatus(accountId) };
  });

  app.get('/api/outbox/:id', async (request) => {
    const { id } = request.params as { id: string };
    return { outbox: bridge.outbox.get(id) };
  });

  app.post('/api/outbox/:id/cancel', async (request) => {
    const { id } = request.params as { id: string };
    return { outbox: bridge.outbox.cancel(id) };
  });

  app.post('/api/outbox/:id/retry', async (request) => {
    const { id } = request.params as { id: string };
    return { outbox: bridge.outbox.retry(id) };
  });
}
