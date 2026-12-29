import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';
import { notFound, unprocessable } from '../domain/errors.js';
import { AdapterSendError } from '../domain/types.js';
import { resolveSendableMedia, storeUploadedMedia } from '../services/media.js';
import { parseBody } from './helpers.js';
import { mediaUploadSchema } from './schemas.js';

function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';
  const [, startRaw, endRaw] = match;
  if (startRaw === '' && endRaw === '') return 'invalid';
  let start: number;
  let end: number;
  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startRaw);
    if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'invalid';
    end = endRaw === '' ? size - 1 : Math.min(Number(endRaw), size - 1);
    if (!Number.isSafeInteger(end) || end < start) return 'invalid';
  }
  return { start, end };
}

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
  const audioMime: Record<string, string> = {
    '.silk': 'audio/silk',
    '.amr': 'audio/amr',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
  };
  /**
   * 管理端发送记录媒体预览：图片/视频/语音读取 outbox 归档的受控媒体，重新校验目录/类型/大小。
   * 视频与语音支持 HTTP Range，供发送详情内联播放器使用；不对文件附件开放（文件走 /file 下载）。
   */
  app.get('/api/outbox/:id/media', async (request, reply) => {
    const { id } = request.params as { id: string };
    const item = bridge.outbox.get(id);
    if (!item || !item.mediaPath || (item.kind !== 'image' && item.kind !== 'video' && item.kind !== 'voice')) {
      throw notFound('outbox_media_not_found', '该发送记录没有可预览的媒体');
    }
    const media = resolveSendableMedia(
      item.mediaPath,
      item.kind,
      [bridge.config.agentWorkspace, bridge.config.mediaDir],
      bridge.config.mediaMaxBytes,
    );
    const ext = path.extname(media.name).toLowerCase();
    const contentType = item.kind === 'image'
      ? (imageMime[ext] ?? 'application/octet-stream')
      : item.kind === 'video'
        ? 'video/mp4'
        : (audioMime[ext] ?? 'application/octet-stream');
    reply.header('Cache-Control', 'private, max-age=60');
    reply.type(contentType);
    if (item.kind === 'image') {
      return reply.send(fs.createReadStream(media.path));
    }
    reply.header('Accept-Ranges', 'bytes');
    const range = parseByteRange(request.headers.range, media.size);
    if (range === 'invalid') {
      reply.code(416).header('Content-Range', `bytes */${media.size}`);
      return reply.send();
    }
    if (range) {
      reply.code(206);
      reply.header('Content-Range', `bytes ${range.start}-${range.end}/${media.size}`);
      reply.header('Content-Length', String(range.end - range.start + 1));
      return reply.send(fs.createReadStream(media.path, { start: range.start, end: range.end }));
    }
    reply.header('Content-Length', String(media.size));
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

  /** 管理端图片/视频预览：出站媒体读本地受控目录；入站媒体经 Native API 按需下载；视频支持 HTTP Range。 */
  app.get('/api/messages/:id/media', async (request, reply) => {
    const { id } = request.params as { id: string };
    const message = bridge.messages.findById(id);
    if (!message || !['image', 'video', 'sticker', 'file', 'other'].includes(message.kind)) {
      throw notFound('message_media_not_found', '该消息没有可预览的媒体附件');
    }
    if (message.kind === 'file') {
      if (message.mediaPath) {
        const media = resolveSendableMedia(
          message.mediaPath,
          'file',
          [bridge.config.agentWorkspace, bridge.config.mediaDir],
          bridge.config.mediaMaxBytes,
        );
        const storedFile = message.meta.file && typeof message.meta.file === 'object' ? message.meta.file as Record<string, unknown> : {};
        const downloadName = typeof storedFile.name === 'string' && storedFile.name.trim() ? storedFile.name.trim() : media.name;
        const storedType = typeof storedFile.contentType === 'string' && storedFile.contentType.trim()
          ? storedFile.contentType.trim().toLowerCase()
          : 'application/octet-stream';
        reply.header('Cache-Control', 'private, no-store');
        reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
        reply.type(storedType);
        return reply.send(fs.createReadStream(media.path));
      }
      if (!message.externalId) throw notFound('message_media_not_found', '该文件消息没有可下载的附件');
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
        bridge.mediaArchive.cacheDownloaded(message, downloaded);
        const contentType = downloaded.contentType && downloaded.contentType !== 'application/octet-stream'
          ? downloaded.contentType.split(';')[0].trim().toLowerCase()
          : 'application/octet-stream';
        const fileName = downloaded.filename || `file-${message.id}`;
        const existingFile = message.meta.file && typeof message.meta.file === 'object' ? message.meta.file as Record<string, unknown> : {};
        if (!existingFile.name) {
          bridge.messages.patchMeta(message.id, { file: { name: fileName, size: downloaded.size, contentType } });
        }
        reply.header('Cache-Control', 'private, no-store');
        reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName.replace(/[\r\n"\\/]/g, '_').slice(0, 180))}`);
        reply.type(contentType);
        return reply.send(downloaded.bytes);
      } catch (error) {
        if (error instanceof AdapterSendError) throw unprocessable('media_download_failed', error.message);
        throw error;
      }
    }
    if (message.kind === 'sticker' || message.kind === 'other') {
      if (message.mediaPath) {
        const media = resolveSendableMedia(
          message.mediaPath,
          'image',
          [bridge.config.agentWorkspace, bridge.config.mediaDir],
          bridge.config.mediaMaxBytes,
        );
        reply.header('Cache-Control', 'private, max-age=300');
        reply.type(imageMime[path.extname(media.name).toLowerCase()] ?? 'image/png');
        return reply.send(fs.createReadStream(media.path));
      }
      if (!message.externalId) throw notFound('message_media_not_found', '该消息没有可预览的表情附件');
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
        bridge.mediaArchive.cacheDownloaded(message, downloaded);
        let contentType = downloaded.contentType && downloaded.contentType !== 'application/octet-stream'
          ? downloaded.contentType.split(';')[0].trim().toLowerCase()
          : '';
        if (!contentType) {
          const head = downloaded.bytes.subarray(0, 12);
          if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) contentType = 'image/png';
          else if (head[0] === 0xff && head[1] === 0xd8) contentType = 'image/jpeg';
          else if (['GIF87a', 'GIF89a'].includes(head.subarray(0, 6).toString('ascii'))) contentType = 'image/gif';
          else if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') contentType = 'image/webp';
          else if (head.subarray(4, 8).toString('ascii') === 'ftyp') contentType = 'video/mp4';
          else contentType = 'application/octet-stream';
        }
        reply.header('Cache-Control', 'private, max-age=300');
        reply.type(contentType);
        return reply.send(downloaded.bytes);
      } catch (error) {
        if (error instanceof AdapterSendError) throw unprocessable('media_download_failed', error.message);
        throw error;
      }
    }
    if (message.kind === 'video') {
      reply.header('Accept-Ranges', 'bytes');
      reply.header('Cache-Control', 'private, max-age=60');
      if (message.mediaPath) {
        const media = resolveSendableMedia(
          message.mediaPath,
          'video',
          [bridge.config.agentWorkspace, bridge.config.mediaDir],
          bridge.config.mediaMaxBytes,
        );
        reply.type('video/mp4');
        const range = parseByteRange(request.headers.range, media.size);
        if (range === 'invalid') {
          reply.code(416).header('Content-Range', `bytes */${media.size}`);
          return reply.send();
        }
        if (range) {
          reply.code(206);
          reply.header('Content-Range', `bytes ${range.start}-${range.end}/${media.size}`);
          reply.header('Content-Length', String(range.end - range.start + 1));
          return reply.send(fs.createReadStream(media.path, { start: range.start, end: range.end }));
        }
        reply.header('Content-Length', String(media.size));
        return reply.send(fs.createReadStream(media.path));
      }
      if (!message.externalId) throw notFound('message_media_not_found', '该消息没有可预览的媒体附件');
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
        bridge.mediaArchive.cacheDownloaded(message, downloaded);
        const contentType = downloaded.contentType && downloaded.contentType !== 'application/octet-stream'
          ? downloaded.contentType
          : 'video/mp4';
        reply.type(contentType);
        const size = downloaded.bytes.length;
        const range = parseByteRange(request.headers.range, size);
        if (range === 'invalid') {
          reply.code(416).header('Content-Range', `bytes */${size}`);
          return reply.send();
        }
        if (range) {
          reply.code(206);
          reply.header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
          reply.header('Content-Length', String(range.end - range.start + 1));
          return reply.send(downloaded.bytes.subarray(range.start, range.end + 1));
        }
        reply.header('Content-Length', String(size));
        return reply.send(downloaded.bytes);
      } catch (error) {
        if (error instanceof AdapterSendError) throw unprocessable('media_download_failed', error.message);
        throw error;
      }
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
      throw notFound('message_media_not_found', '该消息没有可预览的媒体附件');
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
      bridge.mediaArchive.cacheDownloaded(message, downloaded);
      reply.header('Cache-Control', 'private, max-age=60');
      reply.type(downloaded.contentType);
      return reply.send(downloaded.bytes);
    } catch (error) {
      if (error instanceof AdapterSendError) throw unprocessable('media_download_failed', error.message);
      throw error;
    }
  });

  /** 管理端真实头像：从 Native API 读取本账号/联系人/群头像，失败时前端回退到首字母头像。 */
  app.get('/api/avatars', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const accountId = String(query.accountId ?? '').trim();
    let account;
    if (accountId) {
      account = bridge.accounts.get(accountId);
    } else {
      const accounts = bridge.accounts.list();
      if (accounts.length === 0) throw notFound('account_not_found', '没有可用账号');
      if (accounts.length > 1) throw unprocessable('account_required', '存在多个账号，请指定 accountId');
      account = accounts[0];
    }
    const kind = query.kind === 'self' || query.kind === 'group' ? query.kind : 'contact';
    const target = String(query.target ?? '').trim();
    if (kind !== 'self' && !target) throw unprocessable('invalid_avatar_request', '缺少头像目标');
    const adapter = bridge.adapters.get(account.adapter);
    if (typeof adapter.fetchAvatar !== 'function') throw notFound('avatar_unsupported', '当前账号不支持真实头像');
    try {
      const avatar = await adapter.fetchAvatar(account, { kind, ...(kind === 'self' ? {} : { target }) });
      reply.header('Cache-Control', 'private, max-age=86400');
      reply.type(avatar.contentType.startsWith('image/') ? avatar.contentType : 'image/png');
      return reply.send(avatar.bytes);
    } catch (error) {
      if (error instanceof AdapterSendError) throw notFound('avatar_unavailable', error.message);
      throw error;
    }
  });
}
