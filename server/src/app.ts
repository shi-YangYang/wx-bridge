import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { Bridge } from './bridge.js';
import type { AppConfig } from './config.js';
import { systemClock, type Clock } from './domain/clock.js';
import { AppError } from './domain/errors.js';
import { randomToken } from './domain/ids.js';
import { silentLogger, type LoggerLike } from './domain/logger.js';
import { openDatabase, type Db } from './db/index.js';
import { makeLocalWorkerTarget } from './native/worker-client.js';
import { registerAccountRoutes } from './routes/accounts.js';
import { registerAgentRoutes } from './routes/agent.js';
import { createAuth, registerAuthRoutes, type AuthHelper } from './routes/auth.js';
import { registerBotApiRoutes } from './routes/bot-api.js';
import { registerDevRoutes } from './routes/dev.js';
import { registerEventRoutes } from './routes/events.js';
import { registerIntegrationRoutes } from './routes/integrations.js';
import { registerMessageRoutes } from './routes/messages.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerOneBotRoutes } from './routes/onebot.js';
import { registerOutboxRoutes } from './routes/outbox.js';
import { registerOverviewRoutes } from './routes/overview.js';
import { registerOnboardingRoutes } from './routes/onboarding.js';
import { registerRuleRoutes } from './routes/rules.js';
import { registerProtocolRoutes } from './routes/protocol.js';
import { registerSocialRoutes } from './routes/social.js';
import { registerUserRoutes } from './routes/users.js';
import { LocalLoginService } from './services/local-login.js';
import { OneBotService } from './services/onebot.js';
import { VERSION } from './version.js';

/** 读取或生成管理令牌（自动生成时写入 <dataDir>/admin-token.txt，权限 0600）。 */
export function ensureAdminToken(config: AppConfig): string {
  if (config.adminToken) return config.adminToken;
  mkdirSync(config.dataDir, { recursive: true });
  const file = path.join(config.dataDir, 'admin-token.txt');
  try {
    const existing = readFileSync(file, 'utf8').trim();
    if (existing.length >= 16) {
      config.adminToken = existing;
      return existing;
    }
  } catch {
    // 文件不存在 → 生成新令牌
  }
  const token = randomToken(32);
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  config.adminToken = token;
  return token;
}

export interface BuildAppOptions {
  config: AppConfig;
  clock?: Clock;
  rng?: () => number;
  logger?: LoggerLike;
  /** 是否自动启动调度器；测试可设为 false 后手动 tick。默认 true。 */
  startScheduler?: boolean;
  /** 复用外部数据库连接（测试用）；默认按 config.dataDir 打开。 */
  db?: Db;
}

export interface BuiltApp {
  app: FastifyInstance;
  bridge: Bridge;
  config: AppConfig;
  auth: AuthHelper;
  db: Db;
  onebot: OneBotService;
}

export async function buildApp(options: BuildAppOptions): Promise<BuiltApp> {
  const config: AppConfig = { ...options.config };
  ensureAdminToken(config);
  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: 1_048_576,
    trustProxy: true,
  });
  const db = options.db ?? openDatabase(path.join(config.dataDir, 'wx-bridge.sqlite'));
  const logger: LoggerLike = options.logger ?? (config.logLevel === 'silent' ? silentLogger : (app.log as unknown as LoggerLike));
  const clock = options.clock ?? systemClock;
  const bridge = new Bridge({
    config,
    db,
    clock,
    rng: options.rng ?? Math.random,
    logger,
  });
  const auth = createAuth(config);
  const localLogin = new LocalLoginService(config, bridge.accounts, logger, {
    reconnectAdapter: (accountId) => bridge.adapters.reconnect(accountId),
    restartAdapter: (accountId) => { bridge.runtime.restartAdapter(accountId); },
    stopAdapter: (accountId) => bridge.adapters.stopAccount(accountId),
    isAdapterConnected: (accountId) => bridge.adapters.isConnected(accountId),
    cancelPendingOutbox: (accountId) => { bridge.outbox.cancelPendingForAccount(accountId); },
    cancelAgentRuns: (accountId) => { bridge.agent.cancelRunsForAccount(accountId); },
  });
  // 原生 API 账号：有 baseUrl 走旧 HTTP 兼容路径；否则由核心按注册表/主账号绑定托管 stdio Worker。
  bridge.nativeApi.configureWorkers({
    canStartWorker: (account) => localLogin.canStartWorker(account),
    resolveWorkerTarget: (account) => {
      const legacyBaseUrl = (account.adapterConfig as { baseUrl?: unknown }).baseUrl;
      if (typeof legacyBaseUrl === 'string' && legacyBaseUrl.trim() && !localLogin.hasManagedRegistryEntry(account.id)) {
        return null;
      }
      if (!localLogin.canStartWorker(account)) return null;
      const binding = localLogin.resolveWorkerBinding(account);
      return binding ? makeLocalWorkerTarget(config, binding) : null;
    },
  });

  await app.register(cookie);
  if (config.onebotEnabled) await app.register(websocket);
  app.decorateRequest('auth', null);

  const onebot = new OneBotService({
    db,
    clock,
    config,
    accounts: bridge.accounts,
    messages: bridge.messages,
    users: bridge.users,
    outbox: bridge.outbox,
    events: bridge.events,
    logger,
  });

  app.addHook('onRequest', async (request, reply) => {
    const rawPath = request.url.split('?')[0];
    let decodedPath = rawPath;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      // 保留原始路径，非法编码交给路由层返回 404
    }
    const routeUrl = typeof request.routeOptions?.url === 'string' ? request.routeOptions.url : '';
    const apiRoute = routeUrl === '/api' || routeUrl.startsWith('/api/');
    const path = apiRoute ? routeUrl : decodedPath;
    if (!apiRoute && !(decodedPath === '/api' || decodedPath.startsWith('/api/'))) return;
    // 仅健康检查与登录允许匿名；session / logout 同样需要 Bearer 或会话 Cookie
    if (path === '/api/healthz' || path === '/api/auth/login') return;
    if (auth.verifyAdmin(request)) {
      request.auth = { kind: 'admin' };
      return;
    }
    if (path.startsWith('/api/v1/') || decodedPath.startsWith('/api/v1/')) {
      const header = request.headers.authorization;
      if (header?.startsWith('Bearer ')) {
        const token = bridge.tokens.verify(header.slice(7).trim());
        if (token) {
          request.auth = { kind: 'bot', tokenId: token.id };
          return;
        }
      }
    }
    return reply.code(401).send({ error: { code: 'unauthorized', message: '未认证或凭证无效' } });
  });

  const indexFile = path.join(config.webDist, 'index.html');
  const hasWeb = existsSync(indexFile);
  if (existsSync(config.webDist)) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      prefix: '/',
      // 用通配路由按请求读取磁盘，服务不重启也能拿到重新构建后的新 hash 资源。
      wildcard: true,
      index: ['index.html'],
      cacheControl: true,
      maxAge: '1h',
    });
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) },
      });
    }
    if (error instanceof ZodError) {
      return reply.code(422).send({
        error: {
          code: 'validation_error',
          message: error.issues[0]?.message ?? '请求参数不合法',
          details: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
      });
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({
        error: { code: (error as { code?: string }).code ?? 'bad_request', message: error instanceof Error ? error.message : '请求不合法' },
      });
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'internal_error', message: '服务内部错误' } });
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/') || request.method !== 'GET') {
      return reply.code(404).send({ error: { code: 'not_found', message: '接口不存在' } });
    }
    if (hasWeb) {
      reply.header('cache-control', 'no-cache');
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: { code: 'not_found', message: '页面不存在（前端尚未构建）' } });
  });

  registerAuthRoutes(app, auth);
  registerAccountRoutes(app, bridge, localLogin);
  registerOnboardingRoutes(app, bridge, localLogin);
  registerMessageRoutes(app, bridge);
  registerMediaRoutes(app, bridge);
  registerProtocolRoutes(app, bridge);
  registerSocialRoutes(app, bridge);
  registerUserRoutes(app, bridge);
  registerAgentRoutes(app, bridge);
  registerRuleRoutes(app, bridge);
  registerOutboxRoutes(app, bridge);
  registerIntegrationRoutes(app, bridge);
  registerOverviewRoutes(app, bridge);
  registerBotApiRoutes(app, bridge);
  registerEventRoutes(app, bridge);
  if (config.onebotEnabled) registerOneBotRoutes(app, onebot);
  if (config.enableDevRoutes) registerDevRoutes(app, bridge);

  // 先初始化本机账号注册表，再启动适配器（每个符合条件的原生账号由适配器拉起独立 Worker）。
  await localLogin.init();
  await bridge.init();
  if (options.startScheduler !== false) bridge.startScheduler();

  /**
   * 就绪探针（匿名、只读）：与 /healthz 存活探针分离。
   * 仅当数据库可查询且发送调度器正在运行（未处于关闭状态）时返回 200，否则 503。
   * 不返回任何账号/令牌/队列详情，适合负载均衡、容器与 systemd ExecStartPost 检查。
   */
  app.get('/readyz', async (_request, reply) => {
    let database = false;
    try {
      const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
      database = row?.ok === 1;
    } catch {
      database = false;
    }
    const scheduler = bridge.scheduler.started;
    const ready = database && scheduler;
    reply.code(ready ? 200 : 503);
    reply.header('cache-control', 'no-store');
    return {
      ok: ready,
      ready,
      name: 'wx-bridge',
      version: VERSION,
      uptimeSec: Math.floor(process.uptime()),
      checks: { database, scheduler },
    };
  });

  app.addHook('onClose', async () => {
    onebot.close();
    await localLogin.close();
    await bridge.close();
    try {
      db.close();
    } catch {
      // 已关闭
    }
  });

  return { app, bridge, config, auth, db, onebot };
}
