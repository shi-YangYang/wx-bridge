import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { parseBody, queryInt, queryString } from './helpers.js';
import { agentChatSchema, agentSettingsSchema } from './schemas.js';

/** 服务端 Agent API：对话、工具目录、会话/消息与运行记录（管理端认证）。 */
export function registerAgentRoutes(app: FastifyInstance, bridge: Bridge): void {
  app.get('/api/agent/tools', async () => ({
    enabled: bridge.agent.isAvailable(),
    configured: bridge.agent.isConfigured(),
    autoReply: bridge.agent.getAutoReplyEnabled(),
    provider: bridge.agent.providerInfo(),
    tools: bridge.agent.listTools(),
  }));

  app.get('/api/agent/settings', async () => ({
    ...bridge.agent.getSettings(),
    available: bridge.agent.isAvailable(),
    configured: bridge.agent.isConfigured(),
    provider: bridge.agent.providerInfo(),
  }));

  app.put('/api/agent/settings', async (request) => {
    const body = parseBody(agentSettingsSchema, request.body);
    return {
      ...bridge.agent.updateSettings(body),
      available: bridge.agent.isAvailable(),
      configured: bridge.agent.isConfigured(),
      provider: bridge.agent.providerInfo(),
    };
  });

  app.post('/api/agent/chat', async (request) => {
    const body = parseBody(agentChatSchema, request.body);
    const result = await bridge.agent.chat(body);
    return { result };
  });

  app.get('/api/agent/sessions', async (request) => {
    const query = request.query as Record<string, unknown>;
    const accountId = queryString(query.accountId);
    if (accountId) bridge.accounts.get(accountId);
    return {
      sessions: bridge.agent.listSessions(accountId, queryInt(query.limit, 50, 1, 200)),
    };
  });

  app.get('/api/agent/runs', async (request) => {
    const query = request.query as Record<string, unknown>;
    const accountId = queryString(query.accountId);
    if (accountId) bridge.accounts.get(accountId);
    return {
      runs: bridge.agent.listRuns({
        accountId,
        sessionId: queryString(query.sessionId),
        limit: queryInt(query.limit, 30, 1, 200),
      }),
    };
  });

  app.get('/api/agent/sessions/:id/messages', async (request) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    return {
      messages: bridge.agent.listSessionMessages(id, queryInt(query.limit, 100, 1, 500)),
    };
  });

  app.post('/api/agent/sessions/:id/reset', async (request) => {
    const { id } = request.params as { id: string };
    bridge.agent.resetSession(id);
    return { reset: true, sessionId: id };
  });

  app.get('/api/agent/runs/:id', async (request) => {
    const { id } = request.params as { id: string };
    return { run: bridge.agent.getRun(id) };
  });
}
