import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import type { Account } from '../domain/types.js';
import { governorSettingsSchema } from '../governor/profiles.js';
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
    const account = await bridge.runtime.createAccount({
      name: body.name,
      adapter: body.adapter,
      adapterConfig: body.adapterConfig,
      profile: body.profile,
      limits: body.limits ?? null,
      warmupStartedAt: body.warmupStartedAt,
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
