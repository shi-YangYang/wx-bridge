import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { notFound, unprocessable } from '../domain/errors.js';
import { AdapterSendError } from '../domain/types.js';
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

  /** 管理端文件附件下载：按 outbox 记录读取并重新校验目录/大小/类型签名。 */
  app.get('/api/outbox/:id/file', async (request, reply) => {
    const { id } = request.params as { id: string };
    const item = bridge.outbox.get(id);
    if (item.kind !== 'file' || !item.mediaPath) throw notFound('outbox_file_not_found', '该发送记录没有可下载的文件');
    const media = resolveSendableMedia(
      item.mediaPath,
      'file',
      [bridge.config.agentWorkspace, bridge.config.mediaDir],
      bridge.config.mediaMaxBytes,
    );
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(media.name)}`);
    reply.type('application/octet-stream');
    return reply.send(fs.createReadStream(media.path));
  });

  /** 管理端入站图片预览：经 sidecar 按需下载并返回；不落地保存原始附件。 */
  app.get('/api/messages/:id/media', async (request, reply) => {
    const { id } = request.params as { id: string };
    const message = bridge.messages.findById(id);
    if (!message || message.kind !== 'image') {
      throw notFound('message_media_not_found', '该消息没有可预览的图片附件');
    }
    if (message.mediaPath) {
      const media = resolveSendableMedia(
        message.mediaPath,
        'image',
        [bridge.config.agentWorkspace, bridge.config.mediaDir],
        bridge.config.mediaMaxBytes,
      );
      reply.header('Cache-Control', 'private, max-age=60');
      reply.type(imageMime[path.extname(media.name).toLowerCase()] ?? 'application/octet-stream');
      return reply.send(fs.createReadStream(media.path));
    }
    if (!message.externalId) {
      throw notFound('message_media_not_found', '该消息没有可预览的图片附件');
    }
    const account = bridge.accounts.get(message.accountId);
    const adapter = bridge.adapters.get(account.adapter);
    if (typeof adapter.fetchMedia !== 'function') {
      throw unprocessable('media_download_unsupported', '当前适配器不支持媒体下载');
    }
    try {
      const downloaded = await adapter.fetchMedia(account, {
        conversationId: message.conversationId,
        messageId: message.externalId,
        maxBytes: bridge.config.mediaMaxBytes,
      });
      reply.header('Cache-Control', 'private, max-age=60');
      reply.type(downloaded.contentType);
      return reply.send(downloaded.bytes);
    } catch (error) {
      if (error instanceof AdapterSendError) throw unprocessable('media_download_failed', error.message);
      throw error;
    }
  });
}
