import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Bridge } from '../bridge.js';
import { badRequest, notFound } from '../domain/errors.js';
import { resolveSendableMedia } from '../services/media.js';
import { NATIVE_EXTENSION_DOMAINS, type SocialDomain } from '../services/social.js';
import { accountIdFromQuery, parseBody, queryInt, queryString } from './helpers.js';

const accountIdSchema = z.object({ accountId: z.string().trim().min(1).max(128) });
const privacy = {
  chatsOnly: z.boolean().optional(),
  hideMyPosts: z.boolean().optional(),
  hideTheirPosts: z.boolean().optional(),
};
const idempotency = { idempotencyKey: z.string().trim().min(1).max(200).optional() };
const versioned = { expectedVersion: z.union([z.string(), z.number()]).transform((v) => String(v)) };

function queryAccount(bridge: Bridge, request: FastifyRequest): string {
  const accounts = bridge.accounts.list();
  const id = accountIdFromQuery(accounts, (request.query as Record<string, unknown>).accountId, true);
  if (!id) throw badRequest('account_required', '请指定 accountId');
  return id;
}

function mediaFromResult(raw: Record<string, unknown>): { bytes: Buffer; contentType: string; filename: string } {
  const media = raw.media && typeof raw.media === 'object' ? raw.media as Record<string, unknown> : null;
  if (!media || typeof media.contentBase64 !== 'string' || !media.contentBase64) {
    throw notFound('media_not_found', '原生内核没有返回媒体内容');
  }
  return {
    bytes: Buffer.from(media.contentBase64, 'base64'),
    contentType: typeof media.contentType === 'string' && media.contentType ? media.contentType : 'application/octet-stream',
    filename: typeof media.filename === 'string' && media.filename ? media.filename : 'media.bin',
  };
}

export function registerSocialRoutes(app: FastifyInstance, bridge: Bridge): void {
  const call = (
    accountId: string,
    domain: SocialDomain,
    action: string,
    payload: Record<string, unknown> = {},
  ) => bridge.social.perform(accountId, domain, action, payload);

  // ---------- 能力与动作审计 ----------
  app.get('/api/social/capabilities', async (request) => ({
    capabilities: bridge.social.capabilities(queryAccount(bridge, request)),
  }));
  app.get('/api/social/actions', async (request) => {
    const query = request.query as Record<string, unknown>;
    const accountId = queryAccount(bridge, request);
    return { actions: bridge.social.listActions(accountId, queryInt(query.limit, 50, 1, 200)) };
  });
  app.get('/api/social/actions/:id', async (request) => {
    const { id } = request.params as { id: string };
    return { action: bridge.social.getAction(queryAccount(bridge, request), id) };
  });


  // ---------- 自有原生内核扩展协议域（个人资料/收藏/转账/小程序/账户操作） ----------
  app.get('/api/native/capabilities', async (request) => {
    const caps = bridge.social.capabilities(queryAccount(bridge, request));
    return {
      capabilities: caps,
      domains: NATIVE_EXTENSION_DOMAINS,
      describe: {
        me: 'get / set / qr / qr-reset / avatar-get / avatar-set / cover-get / cover-set',
        favorites: 'list / get / tags / article / media / download / add-text / add-message / add-note / edit-note / remove / star / set-tags / tags-rename / tags-remove',
        transfers: 'list（只读；不开放自动收款/拒收）',
        miniprogram: 'info / fetch',
        messages: 'transcribe / translate / article / reminders / reminder-add / reminder-remove / download / download-detach / downloads-get / downloads-save / downloads-cancel / sync / sends-get / send-status / sends-lookup / sends-cancel / voice-get / voice-cancel / voice-retry / red-packet-show / red-packet-open / transfer-accept / transfer-refuse',
        chats: 'list / find / typing / fold / unfold',
        stickers: 'list / show / prepare / add / remove / move / sync / download / packs-list / packs-browse / packs-show / packs-items / packs-add / packs-remove / packs-download',
        calls: 'status / devices（只读；实时通话会话不作为一次性动作开放）',
        'media-jobs': 'get / cancel / retry / repair-writeback',
        'account-operations': 'get / cancel',
      },
    };
  });
  app.post('/api/native/:domain/:action', async (request) => {
    const params = request.params as { domain: string; action: string };
    if (!(NATIVE_EXTENSION_DOMAINS as readonly string[]).includes(params.domain)) {
      throw notFound('native_domain_not_found', '未知的原生扩展协议域');
    }
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(params.action)) {
      throw badRequest('invalid_native_action', '动作名不合法');
    }
    const body = (request.body && typeof request.body === 'object' && !Array.isArray(request.body))
      ? request.body as Record<string, unknown>
      : {};
    const rawPayload = body.payload;
    if (rawPayload !== undefined && (rawPayload === null || typeof rawPayload !== 'object' || Array.isArray(rawPayload))) {
      throw badRequest('invalid_native_payload', 'payload 必须是对象');
    }
    const payload: Record<string, unknown> = rawPayload ? { ...(rawPayload as Record<string, unknown>) } : {};
    // 允许直接平铺字段（不含控制字段）作为便捷调用方式。
    for (const [key, value] of Object.entries(body)) {
      if (!['accountId', 'payload', 'idempotencyKey'].includes(key) && !(key in payload)) payload[key] = value;
    }
    if (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) payload.idempotencyKey = body.idempotencyKey;
    return call(queryAccount(bridge, request), `native/${params.domain}` as SocialDomain, params.action, payload);
  });

  // ---------- 联系人 ----------
  app.get('/api/contacts', async (request) => {
    const query = request.query as Record<string, unknown>;
    const accountId = queryAccount(bridge, request);
    return call(accountId, 'contacts', 'list', {
      limit: queryInt(query.limit, 50, 1, 200),
      ...(queryString(query.cursor) ? { cursor: queryString(query.cursor) } : {}),
      ...(queryString(query.search) ? { search: queryString(query.search) } : {}),
    });
  });
  app.get('/api/contacts/find', async (request) => {
    const query = request.query as Record<string, unknown>;
    return call(queryAccount(bridge, request), 'contacts', 'find', { query: queryString(query.query) ?? '' });
  });
  app.get('/api/contacts/:id', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'contacts', 'get', { id });
  });
  app.post('/api/contacts/refresh', async (request) => {
    const body = parseBody(accountIdSchema.extend({ id: z.string().trim().min(1) }), request.body);
    return call(body.accountId, 'contacts', 'refresh', { id: body.id });
  });
  app.post('/api/contacts/sync', async (request) => {
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'contacts', 'sync');
  });
  app.post('/api/contacts/search', async (request) => {
    const body = parseBody(accountIdSchema.extend({
      query: z.string().trim().min(1),
      group: z.string().trim().optional(),
    }), request.body);
    return call(body.accountId, 'contacts', 'search', { query: body.query, ...(body.group ? { group: body.group } : {}) });
  });
  app.post('/api/contacts/lookup', async (request) => {
    const body = parseBody(accountIdSchema.extend({ ids: z.array(z.string().trim().min(1)).min(1).max(2) }), request.body);
    return call(body.accountId, 'contacts', 'lookup', { ids: body.ids });
  });
  app.patch('/api/contacts/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({
      ...privacy,
      remark: z.string().max(4096).nullable().optional(),
      clearRemark: z.boolean().optional(),
      description: z.string().max(4096).nullable().optional(),
      clearDescription: z.boolean().optional(),
      remarkImageMediaPath: z.string().trim().min(1).optional(),
      clearRemarkImage: z.boolean().optional(),
      labels: z.array(z.union([z.string(), z.number()])).max(200).optional(),
      clearLabels: z.boolean().optional(),
      starred: z.boolean().optional(),
      blocked: z.boolean().optional(),
    }), request.body);
    const payload: Record<string, unknown> = { id };
    for (const key of ['remark', 'clearRemark', 'description', 'clearDescription', 'clearRemarkImage', 'labels', 'clearLabels', 'starred', 'blocked'] as const) {
      if (body[key] !== undefined) payload[key] = body[key];
    }
    if (body.remarkImageMediaPath) {
      const media = resolveSendableMedia(body.remarkImageMediaPath, 'image', [bridge.config.mediaDir, bridge.config.agentWorkspace], bridge.config.mediaMaxBytes);
      payload.remarkImage = media.path;
      payload.remarkImageMediaPath = media.path;
    }
    const result = await call(body.accountId, 'contacts', 'set', payload);
    return result;
  });
  app.delete('/api/contacts/:id', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'contacts', 'remove', { id });
  });

  // ---------- 联系人标签 ----------
  app.get('/api/contact-labels', async (request) => call(queryAccount(bridge, request), 'contact-labels', 'list'));
  app.post('/api/contact-labels/refresh', async (request) => {
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'contact-labels', 'refresh');
  });
  app.post('/api/contact-labels', async (request) => {
    const body = parseBody(accountIdSchema.extend({ name: z.string().trim().min(1).max(36) }), request.body);
    return call(body.accountId, 'contact-labels', 'create', { name: body.name });
  });
  app.patch('/api/contact-labels/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({ name: z.string().trim().min(1).max(36) }), request.body);
    return call(body.accountId, 'contact-labels', 'rename', { id, name: body.name });
  });
  app.delete('/api/contact-labels/:id', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'contact-labels', 'delete', { id });
  });

  // ---------- 好友申请 ----------
  app.get('/api/friend-requests', async (request) => {
    const query = request.query as Record<string, unknown>;
    const accountId = queryAccount(bridge, request);
    const direction = queryString(query.direction);
    return call(accountId, 'friend-requests', 'list', {
      ...(direction ? { direction } : {}),
      actionable: query.actionable === '1' || query.actionable === 'true',
      ...(queryString(query.search) ? { search: queryString(query.search) } : {}),
      limit: queryInt(query.limit, 50, 1, 200),
      ...(queryString(query.cursor) ? { cursor: queryString(query.cursor) } : {}),
    });
  });
  app.post('/api/friend-requests/send', async (request) => {
    const body = parseBody(accountIdSchema.extend({
      recipientRef: z.string().trim().min(1),
      message: z.string().trim().min(1).max(4000),
      ...privacy,
      ...idempotency,
    }), request.body);
    return call(body.accountId, 'friend-requests', 'send', body);
  });
  app.get('/api/friend-requests/:id', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'friend-requests', 'get', { id });
  });
  app.post('/api/friend-requests/:id/accept', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({ ...versioned, ...privacy, ...idempotency }), request.body);
    return call(body.accountId, 'friend-requests', 'accept', { ...body, id });
  });
  for (const action of ['reject', 'cancel', 'ignore'] as const) {
    app.post(`/api/friend-requests/:id/${action}`, async (request) => {
      const { id } = request.params as { id: string };
      const body = parseBody(accountIdSchema.extend({ ...versioned, ...idempotency }), request.body);
      const remoteAction = action === 'ignore' ? 'ignore' : action;
      return call(body.accountId, 'friend-requests', remoteAction, { ...body, id });
    });
  }

  // ---------- 朋友圈 ----------
  const publishBody = accountIdSchema.extend({
    text: z.string().max(12000).optional(),
    link: z.string().url().optional(),
    article: z.string().url().optional(),
    title: z.string().max(500).optional(),
    brandType: z.number().int().optional(),
    photoCount: z.number().int().min(0).optional(),
    photoCover: z.string().optional(),
    cover: z.string().optional(),
    card: z.record(z.string(), z.unknown()).optional(),
    images: z.array(z.string().trim().min(1)).max(9).optional(),
    video: z.string().trim().min(1).optional(),
    onlyMe: z.boolean().optional(),
    visibleTo: z.array(z.string().trim().min(1)).max(200).optional(),
    visibleToLabels: z.array(z.union([z.string(), z.number()])).max(100).optional(),
    hiddenFrom: z.array(z.string().trim().min(1)).max(200).optional(),
    hiddenFromLabels: z.array(z.union([z.string(), z.number()])).max(100).optional(),
    mentions: z.array(z.string().trim().min(1)).max(10).optional(),
    ...idempotency,
  });
  app.get('/api/moments', async (request) => {
    const query = request.query as Record<string, unknown>;
    const accountId = queryAccount(bridge, request);
    return call(accountId, 'moments', 'list', {
      limit: queryInt(query.limit, 20, 1, 100),
      ...(queryString(query.author) ? { author: queryString(query.author) } : {}),
      ...(queryString(query.before) ? { before: queryString(query.before) } : {}),
      refresh: query.refresh === '1' || query.refresh === 'true',
      pinned: query.pinned === '1' || query.pinned === 'true',
    });
  });
  app.get('/api/moments/status', async (request) => call(queryAccount(bridge, request), 'moments', 'status'));
  app.post('/api/moments/read', async (request) => {
    const body = parseBody(accountIdSchema.extend({ upTo: z.number().int().positive().optional() }), request.body);
    return call(body.accountId, 'moments', 'read', body.upTo ? { upTo: body.upTo } : {});
  });
  app.get('/api/moments/notices', async (request) => {
    const query = request.query as Record<string, unknown>;
    const accountId = queryAccount(bridge, request);
    return call(accountId, 'moments', 'notices', {
      limit: queryInt(query.limit, 20, 1, 100),
      ...(queryString(query.before) ? { before: queryString(query.before) } : {}),
      unread: query.unread === '1' || query.unread === 'true',
    });
  });
  app.post('/api/moments/notices/read', async (request) => {
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'moments', 'notices-read');
  });
  app.post('/api/moments/download', async (request, reply) => {
    const body = parseBody(accountIdSchema.extend({
      ids: z.array(z.string().trim().min(1)).min(1).max(50),
      thumb: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      format: z.enum(['zip', 'dir']).optional(),
    }), request.body);
    const result = await call(body.accountId, 'moments', 'download', body);
    if (!body.dryRun && body.format !== 'dir') {
      const file = mediaFromResult(result);
      reply.header('Cache-Control', 'private, no-store');
      reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
      reply.type(file.contentType);
      return reply.send(file.bytes);
    }
    return result;
  });
  app.post('/api/moments', async (request) => {
    const body = parseBody(publishBody, request.body);
    const payload: Record<string, unknown> = { ...body };
    delete payload.accountId;
    if (body.images?.length) {
      payload.images = body.images.map((item) => resolveSendableMedia(
        item, 'image', [bridge.config.mediaDir, bridge.config.agentWorkspace], bridge.config.mediaMaxBytes,
      ).path);
    }
    if (body.video) {
      payload.video = resolveSendableMedia(
        body.video, 'video', [bridge.config.mediaDir, bridge.config.agentWorkspace], bridge.config.mediaMaxBytes,
      ).path;
    }
    for (const key of ['cover', 'photoCover'] as const) {
      const value = body[key];
      if (value && !/^https?:\/\//i.test(value)) {
        payload[key] = resolveSendableMedia(
          value, 'image', [bridge.config.mediaDir, bridge.config.agentWorkspace], bridge.config.mediaMaxBytes,
        ).path;
      }
    }
    return call(body.accountId, 'moments', 'post', payload);
  });
  app.post('/api/moments/:id/like', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'moments', 'like', { id });
  });
  app.post('/api/moments/:id/unlike', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'moments', 'unlike', { id });
  });
  app.post('/api/moments/:id/comments', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({
      text: z.string().trim().min(1).max(4000),
      replyTo: z.string().trim().min(1).optional(),
      ...idempotency,
    }), request.body);
    return call(body.accountId, 'moments', 'comment', { ...body, id });
  });
  app.delete('/api/moments/:id/comments/:commentId', async (request) => {
    const { id, commentId } = request.params as { id: string; commentId: string };
    return call(queryAccount(bridge, request), 'moments', 'uncomment', { id, commentId });
  });
  app.post('/api/moments/:id/pin', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'moments', 'pin', { id });
  });
  app.post('/api/moments/:id/unpin', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'moments', 'unpin', { id });
  });
  app.delete('/api/moments/:id', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'moments', 'delete', { id });
  });
  app.get('/api/moments/:id/article', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'moments', 'article', { id });
  });
  app.get('/api/moments/:id/media/:index', async (request, reply) => {
    const { id, index } = request.params as { id: string; index: string };
    const query = request.query as Record<string, unknown>;
    const result = await call(queryAccount(bridge, request), 'moments', 'media', {
      id, index: Number(index), thumb: query.thumb === '1' || query.thumb === 'true',
    });
    const file = mediaFromResult(result);
    reply.header('Cache-Control', 'private, max-age=300');
    reply.type(file.contentType);
    return reply.send(file.bytes);
  });
  app.get('/api/moments/:id', async (request) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    return call(queryAccount(bridge, request), 'moments', 'get', {
      id, refresh: query.refresh === '1' || query.refresh === 'true',
    });
  });

  // ---------- 群组 ----------
  app.get('/api/groups', async (request) => {
    const query = request.query as Record<string, unknown>;
    const accountId = queryAccount(bridge, request);
    return call(accountId, 'groups', 'list', {
      limit: queryInt(query.limit, 50, 1, 200),
      ...(queryString(query.cursor) ? { cursor: queryString(query.cursor) } : {}),
      ...(queryString(query.search) ? { search: queryString(query.search) } : {}),
    });
  });
  app.get('/api/groups/find', async (request) => {
    const query = request.query as Record<string, unknown>;
    return call(queryAccount(bridge, request), 'groups', 'find', { query: queryString(query.query) ?? '' });
  });
  app.get('/api/groups/lookup', async (request) => {
    const query = request.query as Record<string, unknown>;
    return call(queryAccount(bridge, request), 'groups', 'lookup', { id: queryString(query.id) ?? '' });
  });
  app.post('/api/groups', async (request) => {
    const body = parseBody(accountIdSchema.extend({
      members: z.array(z.string().trim().min(1)).min(2).max(40),
      name: z.string().trim().min(1).max(200).optional(),
      ...idempotency,
    }), request.body);
    return call(body.accountId, 'groups', 'create', body);
  });
  app.post('/api/groups/sync', async (request) => {
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'groups', 'sync');
  });
  app.get('/api/groups/:id', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'groups', 'get', { id });
  });
  app.post('/api/groups/:id/refresh', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'groups', 'refresh', { id });
  });
  app.post('/api/groups/:id/rename', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({ name: z.string().trim().min(1).max(200), ...idempotency }), request.body);
    return call(body.accountId, 'groups', 'rename', { ...body, id });
  });
  app.put('/api/groups/:id/remark', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({ remark: z.string().max(200).nullable().optional(), clear: z.boolean().optional() }), request.body);
    return call(body.accountId, 'groups', 'remark', { ...body, id });
  });
  app.put('/api/groups/:id/my-name', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({ displayName: z.string().trim().min(1).max(100) }), request.body);
    return call(body.accountId, 'groups', 'my-name', { id, displayName: body.displayName });
  });
  app.put('/api/groups/:id/join-approval', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({ approval: z.enum(['on', 'off']) }), request.body);
    return call(body.accountId, 'groups', 'join-approval', { id, approval: body.approval });
  });
  app.post('/api/groups/:id/leave', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend(idempotency), request.body);
    return call(body.accountId, 'groups', 'leave', { ...body, id });
  });
  app.post('/api/groups/:id/announcement', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({ text: z.string().trim().min(1).max(2000), ...idempotency }), request.body);
    return call(body.accountId, 'groups', 'announce', { ...body, id });
  });
  app.delete('/api/groups/:id/announcement', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'groups', 'clear-announcement', { id });
  });
  app.post('/api/groups/:id/admins', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({ member: z.string().trim().min(1) }), request.body);
    return call(body.accountId, 'groups', 'admins-add', { id, member: body.member });
  });
  app.delete('/api/groups/:id/admins/:member', async (request) => {
    const { id, member } = request.params as { id: string; member: string };
    return call(queryAccount(bridge, request), 'groups', 'admins-remove', { id, member });
  });
  app.get('/api/groups/:id/members', async (request) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    return call(queryAccount(bridge, request), 'groups', 'members-list', {
      id, limit: queryInt(query.limit, 100, 1, 500),
      ...(queryString(query.search) ? { search: queryString(query.search) } : {}),
      ...(queryString(query.cursor) ? { cursor: queryString(query.cursor) } : {}),
    });
  });
  app.post('/api/groups/:id/members', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({
      members: z.array(z.string().trim().min(1)).min(1).max(40), ...idempotency,
    }), request.body);
    return call(body.accountId, 'groups', 'members-add', { ...body, id });
  });
  app.delete('/api/groups/:id/members/:member', async (request) => {
    const { id, member } = request.params as { id: string; member: string };
    const query = request.query as Record<string, unknown>;
    return call(queryAccount(bridge, request), 'groups', 'members-remove', { id, members: [member], ...(queryString(query.idempotencyKey) ? { idempotencyKey: queryString(query.idempotencyKey) } : {}) });
  });
  app.get('/api/groups/:id/members/:username', async (request) => {
    const { id, username } = request.params as { id: string; username: string };
    return call(queryAccount(bridge, request), 'groups', 'members-get', { id, username });
  });
  app.get('/api/groups/:id/pins', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'groups', 'pins-list', { id });
  });
  app.post('/api/groups/:id/pins', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema.extend({ messageId: z.string().trim().min(1), replaceEarliest: z.boolean().optional() }), request.body);
    return call(body.accountId, 'groups', 'pins-add', { ...body, id });
  });
  app.delete('/api/groups/:id/pins/:pinId', async (request) => {
    const { id, pinId } = request.params as { id: string; pinId: string };
    return call(queryAccount(bridge, request), 'groups', 'pins-remove', { id, pinId });
  });
  app.get('/api/groups/:id/qr-code', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await call(queryAccount(bridge, request), 'groups', 'qr-code', { id });
    const file = mediaFromResult(result);
    reply.header('Cache-Control', 'private, max-age=300');
    reply.type(file.contentType);
    return reply.send(file.bytes);
  });
  app.post('/api/groups/:id/save-to-contacts', async (request) => {
    const { id } = request.params as { id: string };
    const body = parseBody(accountIdSchema, request.body);
    return call(body.accountId, 'groups', 'save-to-contacts', { id });
  });
  app.delete('/api/groups/:id/save-to-contacts', async (request) => {
    const { id } = request.params as { id: string };
    return call(queryAccount(bridge, request), 'groups', 'remove-from-contacts', { id });
  });

}
