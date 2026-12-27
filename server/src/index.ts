import path from 'node:path';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { acquireInstanceLock, type InstanceLock } from './instance-lock.js';

async function main(): Promise<void> {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`wx-bridge 配置错误：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
    return;
  }
  let instanceLock: InstanceLock | null = null;
  let app: Awaited<ReturnType<typeof buildApp>>['app'] | null = null;
  try {
    instanceLock = acquireInstanceLock(config.dataDir);
    const built = await buildApp({ config });
    app = built.app;
    const activeConfig = built.config;
    try {
      await app.listen({ port: activeConfig.port, host: activeConfig.host });
    } catch (error) {
      app.log.error({ err: error }, 'failed to listen');
      throw error;
    }
    app.log.info(`wx-bridge ${process.env.npm_package_version ?? '0.1.0'} 已启动：http://${activeConfig.host}:${activeConfig.port}`);
    app.log.info(`管理令牌文件：${path.join(activeConfig.dataDir, 'admin-token.txt')}`);
    app.log.info(`数据目录：${activeConfig.dataDir}`);
    if (activeConfig.enableDevRoutes) app.log.warn('WX_BRIDGE_ENABLE_DEV_ROUTES 已开启：/api/dev/* 仅用于本地演示');
    if (activeConfig.enableMock && activeConfig.isProduction) app.log.warn('生产模式下显式开启了 mock 适配器');

    let closing = false;
    const release = () => {
      try {
        instanceLock?.release();
      } catch {
        // 退出阶段忽略清理错误
      }
    };
    const shutdown = async (signal: string): Promise<void> => {
      if (closing) return;
      closing = true;
      app?.log.info(`收到 ${signal}，正在关闭…`);
      const force = setTimeout(() => {
        app?.log.error('关闭超时（15s），强制退出');
        release();
        process.exit(1);
      }, 15_000);
      force.unref();
      try {
        await app?.close();
        clearTimeout(force);
        release();
        process.exit(0);
      } catch (error) {
        clearTimeout(force);
        app?.log.error({ err: error }, 'shutdown failed');
        release();
        process.exit(1);
      }
    };
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    process.once('exit', release);
  } catch (error) {
    if (app) {
      try {
        await app.close();
      } catch {
        // 保留原始错误
      }
    }
    instanceLock?.release();
    const message = error instanceof Error ? error.message : String(error);
    console.error(`wx-bridge 启动失败：${message}`);
    process.exit(1);
  }
}

void main().catch((error) => {
  console.error(`wx-bridge 启动失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
