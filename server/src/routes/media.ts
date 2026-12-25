import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { notFound } from '../domain/errors.js';
import { resolveSendableMedia, storeUploadedMedia } from '../services/media.js';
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

  const imageMime: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  };
  /** 管理端图片预览：按 outbox 记录读取已入队媒体，重定向前重新校验目录/类型/大小。 */
  app.get('/api/outbox/:id/media', async (request, reply) => {
    const { id } = request.params as { id: string };
    const item = bridge.outbox.get(id);
    if (item.kind !== 'image' || !item.mediaPath) throw notFound('outbox_media_not_found', '该发送记录没有可预览的图片');
    const media = resolveSendableMedia(
      item.mediaPath,
      'image',
      [bridge.config.agentWorkspace, bridge.config.mediaDir],
      bridge.config.mediaMaxBytes,
    );
    reply.header('Cache-Control', 'private, max-age=60');
    reply.type(imageMime[path.extname(media.name).toLowerCase()] ?? 'application/octet-stream');
    return reply.send(fs.createReadStream(media.path));
  });
}
