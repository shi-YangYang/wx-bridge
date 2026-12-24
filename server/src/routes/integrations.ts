import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { parseBody, queryInt } from './helpers.js';
import { tokenCreateSchema, webhookCreateSchema, webhookUpdateSchema } from './schemas.js';

export function registerIntegrationRoutes(app: FastifyInstance, bridge: Bridge): void {
  // ---- Bot API 令牌 ----
  app.get('/api/tokens', async () => ({ tokens: bridge.tokens.list() }));

  app.post('/api/tokens', async (request, reply) => {
    const body = parseBody(tokenCreateSchema, request.body);
    const created = bridge.tokens.create(body.name);
    reply.code(201);
    return created;
  });

  app.delete('/api/tokens/:id', async (request) => {
    const { id } = request.params as { id: string };
    bridge.tokens.remove(id);
    return { ok: true };
  });

  // ---- Webhook ----
  app.get('/api/webhooks', async () => ({ webhooks: bridge.webhooks.list() }));

  app.post('/api/webhooks', async (request, reply) => {
    const body = parseBody(webhookCreateSchema, request.body);
    const webhook = bridge.webhooks.create(body);
    reply.code(201);
    return { webhook };
  });

  app.patch('/api/webhooks/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(webhookUpdateSchema, request.body);
    return { webhook: bridge.webhooks.update(id, body) };
  });

  app.delete('/api/webhooks/:id', async (request) => {
    const { id } = request.params as { id: string };
    bridge.webhooks.remove(id);
    return { ok: true };
  });

  app.get('/api/webhooks/:id/deliveries', async (request) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    return { deliveries: bridge.webhooks.listDeliveries(id, queryInt(query.limit, 20, 1, 100)) };
  });
}
