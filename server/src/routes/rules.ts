import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { parseBody } from './helpers.js';
import { ruleCreateSchema, ruleTestSchema } from './schemas.js';

export function registerRuleRoutes(app: FastifyInstance, bridge: Bridge): void {
  app.get('/api/rules', async () => ({ rules: bridge.rules.list() }));

  app.post('/api/rules', async (request, reply) => {
    const body = parseBody(ruleCreateSchema, request.body);
    const rule = bridge.rules.create(body);
    reply.code(201);
    return { rule };
  });

  app.put('/api/rules/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(ruleCreateSchema, request.body);
    return { rule: bridge.rules.update(id, body) };
  });

  app.delete('/api/rules/:id', async (request) => {
    const { id } = request.params as { id: string };
    bridge.rules.remove(id);
    return { ok: true };
  });

  app.post('/api/rules/test', async (request) => {
    const body = parseBody(ruleTestSchema, request.body);
    return bridge.rules.test(body);
  });
}
