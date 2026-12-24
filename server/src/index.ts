import path from 'node:path';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const { app, config: activeConfig } = await buildApp({ config });
  try {
    await app.listen({ port: activeConfig.port, host: activeConfig.host });
  } catch (error) {
    app.log.error({ err: error }, 'failed to listen');
    process.exit(1);
  }
  app.log.info(`wx-bridge ${process.env.npm_package_version ?? '0.1.0'} 已启动：http://${activeConfig.host}:${activeConfig.port}`);
  app.log.info(`管理令牌文件：${path.join(activeConfig.dataDir, 'admin-token.txt')}`);
  app.log.info(`数据目录：${activeConfig.dataDir}`);
  if (activeConfig.enableDevRoutes) app.log.warn('WX_BRIDGE_ENABLE_DEV_ROUTES 已开启：/api/dev/* 仅用于本地演示');
  if (activeConfig.enableMock && activeConfig.isProduction) app.log.warn('生产模式下显式开启了 mock 适配器');

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    app.log.info(`收到 ${signal}，正在关闭…`);
    try {
      await app.close();
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
