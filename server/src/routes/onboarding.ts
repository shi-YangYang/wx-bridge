import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { notFound } from '../domain/errors.js';
import type { LocalLoginService } from '../services/local-login.js';

function bodyAccountId(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const value = (body as { accountId?: unknown }).accountId;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function queryAccountId(query: unknown): string | undefined {
  if (!query || typeof query !== 'object') return undefined;
  const value = (query as { accountId?: unknown }).accountId;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function registerOnboardingRoutes(app: FastifyInstance, bridge: Bridge, localLogin: LocalLoginService): void {
  app.get('/api/onboarding', async () => {
    return {
      local: {
        available: localLogin.available,
        canAdd: localLogin.managedAvailable,
        accountIds: localLogin.localAccountIds(),
      },
    };
  });

  app.post('/api/onboarding/login', async (request) => {
    const accountId = bodyAccountId(request.body);
    const body = (request.body && typeof request.body === 'object' ? request.body : {}) as { forceQr?: unknown };
    return { login: await localLogin.start(accountId, { forceQr: body.forceQr !== false }) };
  });

  app.get('/api/onboarding/login', async (request) => ({
    login: await localLogin.snapshot(queryAccountId(request.query)),
  }));

  app.get('/api/onboarding/login/qr.png', async (request, reply) => {
    const query = (request.query && typeof request.query === 'object' ? request.query : {}) as { accountId?: unknown; t?: unknown };
    const accountId = typeof query.accountId === 'string' && query.accountId.trim() ? query.accountId.trim() : undefined;
    const qr = await localLogin.qr(accountId);
    if (!qr) throw notFound('login_qr_unavailable', '二维码尚未生成');
    reply.header('Cache-Control', 'no-store');
    reply.type(qr.contentType);
    return reply.send(qr.bytes);
  });

  app.delete('/api/onboarding/login', async (request) => ({
    login: await localLogin.cancel(bodyAccountId(request.body) ?? queryAccountId(request.query)),
  }));
}
