import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import type { Account } from '../domain/types.js';
import { governorSettingsSchema, protectionSettingsSchema } from '../governor/profiles.js';
import { unprocessable } from '../domain/errors.js';
import type { LocalLoginService } from '../services/local-login.js';
import { parseBody, queryInt } from './helpers.js';
import { accountCreateSchema, accountUpdateSchema } from './schemas.js';

export function registerAccountRoutes(app: FastifyInstance, bridge: Bridge, localLogin?: LocalLoginService): void {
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
    let preparedAccount: Awaited<ReturnType<LocalLoginService['prepareManagedAccount']>> | undefined;
    let prepared = false;
    if (!adapter && localLogin?.managedAvailable) {
      // 本机模式：只需要名称，为每个账号分配独立的 wx alias 与 cursor；Worker 由核心在扫码成功后启动。
      preparedAccount = await localLogin.prepareManagedAccount();
      prepared = true;
      adapter = 'native-api';
      adapterConfig = {
        alias: preparedAccount.alias,
        cursorFile: preparedAccount.cursorFile,
        // 登录成功前不启动 Worker（LocalLoginService 注册表 autoStart 也会覆盖该门控）。
        autoStart: false,
      };
      if (raw.profile === undefined) profile = 'balanced';
      if (raw.warmupStartedAt === undefined) warmupStartedAt = bridge.clock.now() - 3 * 86_400_000;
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
    if (prepared && preparedAccount && localLogin) {
      try {
        localLogin.registerManagedAccount(account.id, preparedAccount);
      } catch (error) {
        await bridge.runtime.deleteAccount(account.id);
        throw error;
      }
    }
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
    if (localLogin?.isLocalAccount(id)) await localLogin.logoutAccount(id, { requireRemoteLogout: true });
    await localLogin?.removeAccount(id);
    await bridge.runtime.deleteAccount(id);
    return { ok: true };
  });

  app.post('/api/accounts/:id/logout', async (request) => {
    const { id } = request.params as { id: string };
    if (!localLogin || typeof localLogin.logoutAccount !== 'function') {
      throw unprocessable('local_login_unavailable', '当前服务未配置本机账号登出能力');
    }
    const result = await localLogin.logoutAccount(id);
    return { ok: true, ...result };
  });

  app.post('/api/accounts/:id/enable', async (request) => {
    const { id } = request.params as { id: string };
    const account = await bridge.runtime.setEnabled(id, true);
    localLogin?.ensureManagedRunning(id);
    return { account: view(account) };
  });

  app.post('/api/accounts/:id/disable', async (request) => {
    const { id } = request.params as { id: string };
    await localLogin?.cancel(id);
    await localLogin?.stopManagedNativeApi(id);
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

  app.get('/api/accounts/:id/protections', async (request) => {
    const { id } = request.params as { id: string };
    return bridge.accounts.protectionSettings(id);
  });

  app.put('/api/accounts/:id/protections', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(protectionSettingsSchema, request.body);
    const updated = bridge.accounts.setProtections(id, body);
    return { ...updated, account: view(updated.account) };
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
