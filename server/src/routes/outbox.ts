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
    const statusesRaw = queryString(query.statuses);
    let statuses: OutboxStatus[] | undefined;
    if (statusesRaw) {
      statuses = statusesRaw.split(',').map((item) => item.trim()).filter(Boolean) as OutboxStatus[];
      if (statuses.length === 0 || statuses.some((item) => !STATUSES.includes(item))) {
        throw badRequest('invalid_status', `statuses 只能包含 ${STATUSES.join(' / ')}`);
      }
    } else if (status) {
      statuses = [status as OutboxStatus];
    }
    const beforeAtRaw = queryString(query.beforeAt);
    const beforeId = queryString(query.beforeId);
    let before: { createdAt: number; id: string } | undefined;
    if (beforeAtRaw || beforeId) {
      const createdAt = Number(beforeAtRaw);
      if (!beforeAtRaw || !beforeId || !Number.isSafeInteger(createdAt) || createdAt < 0) {
        throw badRequest('invalid_cursor', 'beforeAt 与 beforeId 必须同时提供，且 beforeAt 为有效时间戳');
      }
      before = { createdAt, id: beforeId };
    }
    const accountId = queryString(query.accountId);
    const conversationId = queryString(query.conversationId);
    const limit = queryInt(query.limit, 100, 1, 300);
    const rows = bridge.outbox.list({
      accountId,
      conversationId,
      statuses,
      before,
      limit: limit + 1,
    });
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    return {
      items,
      counts: bridge.outbox.countByStatus(accountId),
      hasMore,
      nextCursor: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null,
    };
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
