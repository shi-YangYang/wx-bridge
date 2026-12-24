import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { VERSION } from '../version.js';

export function registerOverviewRoutes(app: FastifyInstance, bridge: Bridge): void {
  app.get('/api/overview', async () => ({
    ...bridge.insights.overview(),
    timezone: bridge.config.timezone,
    version: VERSION,
    features: {
      mock: bridge.config.enableMock,
      devRoutes: bridge.config.enableDevRoutes,
    },
  }));
}
