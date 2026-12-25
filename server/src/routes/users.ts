import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { badRequest, notFound } from '../domain/errors.js';
import { parseBody, queryInt, queryString } from './helpers.js';
import { memoryCreateSchema, userProfileUpdateSchema } from './schemas.js';

function resolveAccountId(bridge: Bridge, query: Record<string, unknown>): string {
  const accounts = bridge.accounts.list();
  const accountId = queryString(query.accountId) ?? (accounts.length === 1 ? accounts[0].id : undefined);
  if (!accountId) throw badRequest('account_required', '请指定 accountId');
  bridge.accounts.get(accountId);
  return accountId;
}

export function listUsersFromQuery(bridge: Bridge, query: Record<string, unknown>) {
  const accountId = resolveAccountId(bridge, query);
  const includeSelfRaw = queryString(query.includeSelf);
  const includeSelf =
    includeSelfRaw === undefined ? true : !['0', 'false', 'no'].includes(includeSelfRaw.toLowerCase());
  return {
    users: bridge.messages.listUsers({
      accountId,
      search: queryString(query.search),
      includeSelf,
      limit: queryInt(query.limit, 100, 1, 500),
    }),
  };
}

function registerAt(app: FastifyInstance, bridge: Bridge, prefix: string): void {
  app.get(`${prefix}/users`, async (request) => {
    const query = request.query as Record<string, unknown>;
    return listUsersFromQuery(bridge, query);
  });

  app.get(`${prefix}/users/:wxid/profile`, async (request) => {
    const { wxid } = request.params as { wxid: string };
    const query = request.query as Record<string, unknown>;
    const accountId = resolveAccountId(bridge, query);
    return { profile: bridge.users.getProfile(accountId, wxid) };
  });

  app.patch(`${prefix}/users/:wxid/profile`, async (request) => {
    const { wxid } = request.params as { wxid: string };
    const query = request.query as Record<string, unknown>;
    const accountId = resolveAccountId(bridge, query);
    const body = parseBody(userProfileUpdateSchema, request.body);
    return { profile: bridge.users.updateProfile(accountId, wxid, body) };
  });

  app.get(`${prefix}/users/:wxid/memories`, async (request) => {
    const { wxid } = request.params as { wxid: string };
    const query = request.query as Record<string, unknown>;
    const accountId = resolveAccountId(bridge, query);
    bridge.users.getProfile(accountId, wxid);
    return {
      memories: bridge.users.listMemories(accountId, wxid, {
        query: queryString(query.query) ?? queryString(query.search),
        limit: queryInt(query.limit, 100, 1, 500),
      }),
    };
  });

  app.post(`${prefix}/users/:wxid/memories`, async (request, reply) => {
    const { wxid } = request.params as { wxid: string };
    const query = request.query as Record<string, unknown>;
    const accountId = resolveAccountId(bridge, query);
    const body = parseBody(memoryCreateSchema, request.body);
    const memory = bridge.users.addMemory(accountId, wxid, body);
    reply.code(201);
    return { memory };
  });

  app.delete(`${prefix}/users/:wxid/memories/:id`, async (request) => {
    const { wxid, id } = request.params as { wxid: string; id: string };
    const query = request.query as Record<string, unknown>;
    const accountId = resolveAccountId(bridge, query);
    const deleted = bridge.users.deleteMemory(accountId, wxid, id);
    if (!deleted) throw notFound('memory_not_found', '记忆不存在');
    return { deleted: true };
  });
}

/** 用户目录、画像与记忆：管理 API 与 Bot API 共用处理逻辑。 */
export function registerUserRoutes(app: FastifyInstance, bridge: Bridge): void {
  registerAt(app, bridge, '/api');
  registerAt(app, bridge, '/api/v1');
}
