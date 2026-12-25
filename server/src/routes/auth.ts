import { createHmac } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { unauthorized } from '../domain/errors.js';
import { constantTimeEqual } from '../services/tokens.js';
import { COOKIE_NAME, VERSION } from '../version.js';
import { parseBody } from './helpers.js';

export interface AuthHelper {
  readonly adminToken: string;
  readonly adminPassword: string;
  readonly sessionValue: string;
  verifyAdmin(request: FastifyRequest): boolean;
  setCookie(reply: FastifyReply): void;
  clearCookie(reply: FastifyReply): void;
}

export function createAuth(config: AppConfig): AuthHelper {
  if (!config.adminToken) throw new Error('admin token must be ensured before createAuth');
  const adminToken = config.adminToken;
  const adminPassword = config.adminPassword;
  const sessionValue = createHmac('sha256', adminToken).update('wxbridge-session:v1').digest('hex');
  return {
    adminToken,
    adminPassword,
    sessionValue,
    verifyAdmin(request: FastifyRequest): boolean {
      const header = request.headers.authorization;
      if (header?.startsWith('Bearer ')) {
        const token = header.slice(7).trim();
        if (token && constantTimeEqual(token, adminToken)) return true;
      }
      const cookie = request.cookies?.[COOKIE_NAME];
      return Boolean(cookie && constantTimeEqual(cookie, sessionValue));
    },
    setCookie(reply: FastifyReply): void {
      reply.setCookie(COOKIE_NAME, sessionValue, {
        httpOnly: true,
        sameSite: 'strict',
        path: '/',
        maxAge: 7 * 24 * 3600,
      });
    },
    clearCookie(reply: FastifyReply): void {
      reply.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'strict', path: '/' });
    },
  };
}

const loginSchema = z.object({
  token: z.string().min(1).max(500).optional(),
  password: z.string().min(1).max(500).optional(),
}).refine((value) => Boolean(value.token || value.password), {
  message: '请输入管理密码或管理令牌',
});

export function registerAuthRoutes(app: FastifyInstance, auth: AuthHelper): void {
  app.post('/api/auth/login', async (request, reply) => {
    const body = parseBody(loginSchema, request.body);
    const passwordOk = Boolean(body.password && constantTimeEqual(body.password, auth.adminPassword));
    const tokenOk = Boolean(body.token && constantTimeEqual(body.token, auth.adminToken));
    if (!passwordOk && !tokenOk) {
      auth.clearCookie(reply);
      throw unauthorized('invalid_token', '管理密码或管理令牌不正确');
    }
    auth.setCookie(reply);
    return { authenticated: true };
  });

  // 以下端点均需已认证（Cookie 会话或管理 Bearer）；匿名请求由全局钩子返回 401
  app.post('/api/auth/logout', async (_request, reply) => {
    auth.clearCookie(reply);
    return { ok: true };
  });

  app.get('/api/auth/session', async () => ({ authenticated: true }));

  // 健康检查：Spec 口径为 /healthz（匿名）；/api/healthz 保留为兼容别名（容器健康检查等）
  const health = async () => ({ ok: true, name: 'wx-bridge', version: VERSION });
  app.get('/healthz', health);
  app.get('/api/healthz', health);
}
