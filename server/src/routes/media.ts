import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { storeUploadedMedia } from '../services/media.js';
import { parseBody } from './helpers.js';
import { mediaUploadSchema } from './schemas.js';

/** 管理 API：Base64 上传外发媒体到私有媒体目录；返回的 mediaPath 可用于 /api/messages/send 或 /api/v1/messages。 */
export function registerMediaRoutes(app: FastifyInstance, bridge: Bridge): void {
  const bodyLimit = Math.ceil((bridge.config.mediaMaxBytes * 4) / 3) + 64 * 1024;
  app.post('/api/media', { bodyLimit }, async (request, reply) => {
    const body = parseBody(mediaUploadSchema, request.body);
    const media = storeUploadedMedia(bridge.config, body);
    reply.code(201);
    return { media };
  });
}
