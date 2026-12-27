import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ONEBOT_ACTIONS, type JsonObject, type OneBotService } from '../services/onebot.js';

function extractAccessToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.trim()) {
    const match = /^(?:Bearer|Token)\s+(.+)$/i.exec(header.trim());
    return (match ? match[1] : header).trim() || undefined;
  }
  const accessHeader = request.headers['x-access-token'];
  if (typeof accessHeader === 'string' && accessHeader.trim()) return accessHeader.trim();
  const query = request.query as Record<string, unknown> | undefined;
  const queryToken = query?.access_token;
  return typeof queryToken === 'string' && queryToken.trim() ? queryToken.trim() : undefined;
}

function jsonParams(body: unknown): JsonObject | null {
  if (body === undefined || body === null) return {};
  if (typeof body === 'object' && !Array.isArray(body)) return body as JsonObject;
  return null;
}

function unauthorized(reply: FastifyReply) {
  return reply.code(401).send({
    status: 'failed',
    retcode: 1403,
    data: null,
    message: '未认证或 access token 无效',
    wording: 'unauthorized',
  });
}

/**
 * OneBot v11 兼容入口：
 * - HTTP API：POST /onebot/v11/:action，并兼容根路径 POST /<action>；
 * - 正向 WebSocket：GET /onebot/v11/ws（由 OneBot 实现作为服务端）；
 * - 反向 WebSocket：由 OneBotService 根据 WX_BRIDGE_ONEBOT_REVERSE_WS 主动连接；
 * - 鉴权：Authorization: Bearer/Token <access_token>、X-Access-Token 或 ?access_token=。
 */
export function registerOneBotRoutes(app: FastifyInstance, onebot: OneBotService): void {
  const handleHttp = async (request: FastifyRequest, reply: FastifyReply, action: string) => {
    if (!onebot.verifyAccessToken(extractAccessToken(request))) return unauthorized(reply);
    const params = jsonParams(request.body);
    if (!params) {
      return reply.code(200).send({
        status: 'failed',
        retcode: 100,
        data: null,
        message: '请求体必须是 JSON 对象',
        wording: 'invalid_request',
      });
    }
    return onebot.handleAction(action, params);
  };

  app.post('/onebot/v11/:action', async (request, reply) => {
    const { action } = request.params as { action: string };
    return handleHttp(request, reply, action);
  });

  // 兼容直接把 OneBot 实现地址配置为 http://host:port 的框架（例如 /send_private_msg）
  for (const action of ONEBOT_ACTIONS) {
    app.post(`/${action}`, async (request, reply) => handleHttp(request, reply, action));
  }

  // 兼容 POST /onebot/v11 { action, params } 调用方式
  app.post('/onebot/v11', async (request, reply) => {
    if (!onebot.verifyAccessToken(extractAccessToken(request))) return unauthorized(reply);
    const body = jsonParams(request.body);
    if (!body || typeof body.action !== 'string' || !body.action) {
      return reply.code(200).send({
        status: 'failed',
        retcode: 100,
        data: null,
        message: '请求体需要包含 action 字符串',
        wording: 'missing_action',
      });
    }
    const params = jsonParams(body.params);
    if (!params) {
      return reply.code(200).send({
        status: 'failed',
        retcode: 100,
        data: null,
        message: 'params 必须是 JSON 对象',
        wording: 'invalid_params',
      });
    }
    return onebot.handleAction(body.action, params);
  });

  app.get('/onebot/v11/ws', { websocket: true }, (socket, request) => {
    if (!onebot.verifyAccessToken(extractAccessToken(request))) {
      socket.close(1008, 'unauthorized');
      return;
    }
    onebot.attachClient(socket);
  });
}
