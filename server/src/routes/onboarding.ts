import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { conflict, notFound } from '../domain/errors.js';
import type { LocalLoginService } from '../services/local-login.js';

export function normalizeLocalSidecarUrl(value: string | undefined): string {
  return (value ?? '').trim().replace(/\/+$/, '');
}

export function localSidecarAccount(bridge: Bridge) {
  const url = normalizeLocalSidecarUrl(bridge.config.localSidecarUrl);
  if (!url) return null;
  return bridge.accounts.list().find(
    (account) => account.adapter === 'sidecar' && normalizeLocalSidecarUrl(String(account.adapterConfig.baseUrl ?? '')) === url,
  ) ?? null;
}

export function registerOnboardingRoutes(app: FastifyInstance, bridge: Bridge, localLogin: LocalLoginService): void {
  app.get('/api/onboarding', async () => {
    const localAccount = localSidecarAccount(bridge);
    return {
      local: {
        available: localLogin.available,
        accountId: localAccount?.id ?? null,
      },
    };
  });

  app.post('/api/onboarding/login', async (request) => {
    if (!localLogin.available) {
      throw conflict('local_login_unavailable', '当前服务未接管本机 sidecar，暂时无法使用扫码登录');
    }
    const body = (request.body && typeof request.body === 'object' ? request.body : {}) as { forceQr?: unknown };
    return { login: await localLogin.start({ forceQr: body.forceQr !== false }) };
  });

  app.get('/api/onboarding/login', async () => ({ login: await localLogin.snapshot() }));

  app.get('/api/onboarding/login/qr.png', async (_request, reply) => {
    const qr = await localLogin.qr();
    if (!qr) throw notFound('login_qr_unavailable', '二维码尚未生成');
    reply.header('Cache-Control', 'no-store');
    reply.type(qr.contentType);
    return reply.send(qr.bytes);
  });

  app.delete('/api/onboarding/login', async () => ({ login: await localLogin.cancel() }));
}
