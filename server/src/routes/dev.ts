import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { badRequest } from '../domain/errors.js';
import { parseBody } from './helpers.js';
import { devFaultSchema, devInboundSchema, devRiskSchema } from './schemas.js';

/**
 * 开发/演示路由（仅当 WX_BRIDGE_ENABLE_DEV_ROUTES=1 时注册）：
 * 驱动 Mock 适配器模拟入站、故障、风控与断线，用于 scripts/demo.mjs 与本地调试。
 */
export function registerDevRoutes(app: FastifyInstance, bridge: Bridge): void {
  const requireMock = (id: string): void => {
    const account = bridge.accounts.get(id);
    if (account.adapter !== 'mock') throw badRequest('not_mock_account', '该接口仅适用于 mock 适配器账号');
  };

  app.post('/api/dev/accounts/:id/inbound', async (request) => {
    const { id } = request.params as { id: string };
    requireMock(id);
    const body = parseBody(devInboundSchema, request.body);
    const senderId = body.senderId || (body.conversationType === 'group' ? 'wxid_member' : body.conversationId);
    await bridge.mock.simulateInbound(id, {
      externalId: body.externalId,
      conversationId: body.conversationId,
      conversationName: body.conversationName,
      conversationType: body.conversationType,
      senderId,
      senderName: body.senderName,
      kind: body.kind,
      content: body.content,
      isSelf: body.isSelf,
      timestamp: body.timestamp,
    });
    return { ok: true };
  });

  app.post('/api/dev/accounts/:id/fault', async (request) => {
    const { id } = request.params as { id: string };
    requireMock(id);
    const body = parseBody(devFaultSchema, request.body);
    bridge.mock.setFaults(id, body.codes);
    return { ok: true };
  });

  app.post('/api/dev/accounts/:id/risk', async (request) => {
    const { id } = request.params as { id: string };
    requireMock(id);
    const body = parseBody(devRiskSchema, request.body);
    await bridge.mock.simulateRisk(id, { type: body.type, message: body.message });
    return { ok: true };
  });

  app.post('/api/dev/accounts/:id/disconnect', async (request) => {
    const { id } = request.params as { id: string };
    requireMock(id);
    bridge.mock.disconnect(id);
    return { ok: true };
  });

  app.post('/api/dev/accounts/:id/connect', async (request) => {
    const { id } = request.params as { id: string };
    requireMock(id);
    bridge.mock.connect(id);
    return { ok: true };
  });
}
