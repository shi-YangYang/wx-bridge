import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import type { Account } from '../domain/types.js';
import { governorSettingsSchema } from '../governor/profiles.js';
import { conflict, unprocessable } from '../domain/errors.js';
import { localSidecarAccount, normalizeLocalSidecarUrl } from './onboarding.js';
import { parseBody, queryInt } from './helpers.js';
import { accountCreateSchema, accountUpdateSchema } from './schemas.js';

export function registerAccountRoutes(app: FastifyInstance, bridge: Bridge): void {
  const view = (account: Account) => ({ ...account, connected: bridge.adapters.isConnected(account.id) });

  app.get('/api/governor/defaults', async () => ({
    profiles: {
      cautious: bridge.accounts.profileDefaults('cautious'),
      balanced: bridge.accounts.profileDefaults('balanced'),
    },
  }));

  app.get('/api/accounts', async () => ({ accounts: bridge.accounts.list().map(view) }));

  app.post('/api/accounts', async (request, reply) => {
    const body = parseBody(accountCreateSchema, request.body);
    let adapter = body.adapter;
    let adapterConfig = body.adapterConfig;
    let profile = body.profile;
    let warmupStartedAt = body.warmupStartedAt;
    const raw = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>;
    const localUrl = normalizeLocalSidecarUrl(bridge.config.localSidecarUrl);
    const localKey = bridge.config.localSidecarApiKey;
    if (!adapter && localUrl && localKey) {
      // 本机 CLI 模式：前端只需要提交名字，本机 sidecar 连接与密钥由服务端注入
      if (localSidecarAccount(bridge)) {
        throw conflict('local_account_exists', '本机微信账号已接入，可直接在账号页扫码登录', {
          accountId: localSidecarAccount(bridge)?.id ?? null,
        });
      }
      adapter = 'sidecar';
      adapterConfig = { baseUrl: localUrl, apiKey: localKey };
      if (raw.profile === undefined) profile = 'balanced';
      if (raw.warmupStartedAt === undefined) warmupStartedAt = Date.now() - 3 * 86_400_000;
    }
    if (!adapter) throw unprocessable('adapter_required', '缺少适配器类型');
    const account = await bridge.runtime.createAccount({
      name: body.name,
      adapter,
      adapterConfig,
      profile,
      limits: body.limits ?? null,
      warmupStartedAt,
    });
    reply.code(201);
    return { account: view(account) };
  });

  app.get('/api/accounts/:id', async (request) => {
    const { id } = request.params as { id: string };
    return { account: view(bridge.accounts.get(id)) };
  });

  app.patch('/api/accounts/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountUpdateSchema, request.body);
    const account = await bridge.runtime.updateAccount(id, body);
    return { account: view(account) };
  });

  app.delete('/api/accounts/:id', async (request) => {
    const { id } = request.params as { id: string };
    await bridge.runtime.deleteAccount(id);
    return { ok: true };
  });

  app.post('/api/accounts/:id/enable', async (request) => {
    const { id } = request.params as { id: string };
    return { account: view(await bridge.runtime.setEnabled(id, true)) };
  });

  app.post('/api/accounts/:id/disable', async (request) => {
    const { id } = request.params as { id: string };
    return { account: view(await bridge.runtime.setEnabled(id, false)) };
  });

  app.post('/api/accounts/:id/pause', async (request) => {
    const { id } = request.params as { id: string };
    return { account: view(bridge.runtime.pause(id)) };
  });

  app.post('/api/accounts/:id/resume', async (request) => {
    const { id } = request.params as { id: string };
    return { account: view(bridge.runtime.resume(id)) };
  });

  app.get('/api/accounts/:id/governor', async (request) => {
    const { id } = request.params as { id: string };
    const account = bridge.accounts.get(id);
    return { governor: { ...bridge.accounts.governorSnapshot(account), usage: bridge.insights.usageOf(account) } };
  });

  app.put('/api/accounts/:id/governor', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(governorSettingsSchema, request.body);
    const account = bridge.accounts.setGovernor(id, body);
    return {
      account: view(account),
      governor: { ...bridge.accounts.governorSnapshot(account), usage: bridge.insights.usageOf(account) },
    };
  });

  app.get('/api/accounts/:id/risk-events', async (request) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    bridge.accounts.get(id);
    return { events: bridge.accounts.listRiskEvents(id, queryInt(query.limit, 50, 1, 200)) };
  });

  app.get('/api/accounts/:id/overview', async (request) => {
    const { id } = request.params as { id: string };
    return bridge.insights.accountOverview(id);
  });
}
