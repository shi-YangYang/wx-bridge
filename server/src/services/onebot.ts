import WebSocket from 'ws';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { Clock } from '../domain/clock.js';
import { AppError } from '../domain/errors.js';
import type { LoggerLike } from '../domain/logger.js';
import type { Account, AdapterContact, Message } from '../domain/types.js';
import type { Db } from '../db/index.js';
import { VERSION } from '../version.js';
import type { AccountService } from './accounts.js';
import type { EventBus } from './events.js';
import { mapMessage, type Row } from './mappers.js';
import type { MessageService } from './messages.js';
import type { OutboxService } from './outbox.js';
import { constantTimeEqual } from './tokens.js';
import type { UserService } from './users.js';
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, VOICE_EXTENSIONS, storeUploadedMedia } from './media.js';
import { downloadRemoteMedia } from './remote-media.js';

export type JsonObject = Record<string, unknown>;

export interface OneBotResponse {
  status: 'ok' | 'failed';
  retcode: number;
  data: unknown;
  message: string;
  wording: string;
  echo?: unknown;
}

export interface OneBotServiceDeps {
  db: Db;
  clock: Clock;
  config: AppConfig;
  accounts: AccountService;
  messages: MessageService;
  users: UserService;
  outbox: OutboxService;
  events: EventBus;
  logger: LoggerLike;
}

class OneBotActionError extends Error {
  constructor(
    public readonly retcode: number,
    message: string,
    public readonly wording: string = '',
  ) {
    super(message);
  }
}

export const ONEBOT_ACTIONS = [
  'send_private_msg',
  'send_group_msg',
  'send_msg',
  'get_login_info',
  'get_status',
  'get_version_info',
  'get_friend_list',
  'get_group_list',
  'get_group_info',
  'get_group_member_list',
  'get_group_member_info',
  'get_stranger_info',
  'get_msg',
  'can_send_image',
  'can_send_record',
] as const;

type OneBotAction = (typeof ONEBOT_ACTIONS)[number];
type EntityType = 'user' | 'group';

const USER_ID_BASE = 100_000_000;
const GROUP_ID_BASE = 2_000_000_000;
const SUPPORTED_OUTGOING_SEGMENTS = new Set(['text', 'at', 'reply', 'image', 'file', 'record', 'video']);

type OutgoingSegment =
  | { type: 'text'; text: string }
  | { type: 'at'; qq: unknown }
  | { type: 'reply' }
  | { type: 'media'; kind: 'image' | 'file' | 'voice' | 'video'; data: JsonObject };

type OutgoingPayload =
  | { kind: 'text'; content: string }
  | { kind: 'image' | 'file' | 'voice' | 'video'; mediaPath: string };

function rawDataToString(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return String(data);
}

function unescapeCq(value: string): string {
  return value.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * OneBot v11 兼容层：
 * - 微信字符串 ID（wxid / 群 ID）与 OneBot 数字 QQ 号/群号双向映射，持久化在 onebot_entities；
 * - 入站消息转换为 OneBot v11 message 事件，广播到正向/反向 WebSocket；
 * - 动作调用统一经 OutboxService/Governor 发送，支持 HTTP API 与 WebSocket（正向/反向）。
 */
export class OneBotService {
  private readonly clients = new Set<WebSocket>();
  private readonly reverseStates = new Map<string, { socket?: WebSocket; timer?: NodeJS.Timeout; attempt: number }>();
  private heartbeatTimer?: NodeJS.Timeout;
  private readonly unsubscribe: () => void;
  private stopping = false;

  constructor(private readonly deps: OneBotServiceDeps) {
    this.unsubscribe = deps.events.subscribe((event) => {
      if (event.type !== 'message') return;
      const data = (event.data as { message?: Message; action?: unknown } | null) ?? null;
      const message = data?.message;
      if (!message || message.direction !== 'in' || message.isSelf) return;
      // 媒体归档、撤回、元数据更新等内部写入也会发出 message 事件；仅广播首次创建（旧事件缺省按 created）。
      if (data?.action !== undefined && data.action !== 'created') return;
      const account = this.deps.accounts.find(message.accountId);
      if (!account) return;
      try {
        this.broadcast(this.buildMessageEvent(account, message));
      } catch (error) {
        this.deps.logger.warn({ err: error, messageId: message.id }, 'failed to build OneBot event');
      }
    });
    if (deps.config.onebotEnabled) {
      this.startHeartbeat();
      this.startReverseConnections();
    }
  }

  isEnabled(): boolean {
    return this.deps.config.onebotEnabled;
  }

  verifyAccessToken(token: string | undefined | null): boolean {
    const expected = this.deps.config.onebotToken || this.deps.config.adminToken || '';
    if (!expected || !token) return false;
    return constantTimeEqual(token, expected);
  }

  accessTokenForReverse(): string {
    return this.deps.config.onebotToken || this.deps.config.adminToken || '';
  }

  /** 仅用于测试/诊断的自检：返回当前连接数。 */
  clientCount(): number {
    return this.clients.size;
  }

  // ---------- 数字 ID 映射 ----------

  private entityId(accountId: string, type: EntityType, entityId: string): number {
    const existing = this.deps.db.prepare(
      'SELECT onebot_id FROM onebot_entities WHERE account_id = ? AND entity_type = ? AND entity_id = ?',
    ).get(accountId, type, entityId) as { onebot_id: number } | undefined;
    if (existing) return Number(existing.onebot_id);
    const base = type === 'user' ? USER_ID_BASE : GROUP_ID_BASE;
    const maxRow = this.deps.db.prepare('SELECT MAX(onebot_id) AS max FROM onebot_entities WHERE entity_type = ?')
      .get(type) as { max: number | null } | undefined;
    const id = Math.max(Number(maxRow?.max ?? base), base) + 1;
    this.deps.db.prepare(
      'INSERT INTO onebot_entities (onebot_id, account_id, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(id, accountId, type, entityId, this.deps.clock.now());
    return id;
  }

  private lookupEntity(accountId: string, type: EntityType, onebotId: number): string | null {
    const row = this.deps.db.prepare(
      'SELECT entity_id FROM onebot_entities WHERE onebot_id = ? AND account_id = ? AND entity_type = ?',
    ).get(onebotId, accountId, type) as { entity_id: string } | undefined;
    return row?.entity_id ?? null;
  }

  private resolveEntity(accountId: string, type: EntityType, raw: unknown): string | null {
    if (raw === undefined || raw === null) return null;
    const value = String(raw).trim();
    if (!value) return null;
    // 标准 OneBot 使用数字 ID；为调试方便也兼容直接传 wxid / 群 ID。
    if (/^\d+$/.test(value)) {
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
      return this.lookupEntity(accountId, type, parsed);
    }
    return value;
  }

  private selfId(account: Account): number {
    return this.entityId(account.id, 'user', account.wxid ?? `account:${account.id}`);
  }

  /**
   * 分配/读取 OneBot message_id：messages 与 outbox 共用一个持久数字空间（onebot_messages，AUTOINCREMENT），
   * 不再把两张表的 rowid 直接当 message_id，避免数值碰巧相同时 get_msg 串消息。
   */
  private oneBotMessageId(accountId: string, sourceType: 'message' | 'outbox', sourceId: string): number {
    const find = () => this.deps.db.prepare(
      'SELECT onebot_id FROM onebot_messages WHERE source_type = ? AND source_id = ?',
    ).get(sourceType, sourceId) as { onebot_id: number } | undefined;
    const existing = find();
    if (existing) return Number(existing.onebot_id);
    this.deps.db.prepare(
      'INSERT OR IGNORE INTO onebot_messages (account_id, source_type, source_id, created_at) VALUES (?, ?, ?, ?)',
    ).run(accountId, sourceType, sourceId, this.deps.clock.now());
    const inserted = find();
    if (!inserted) throw new OneBotActionError(104, '消息不存在', 'message_not_found');
    return Number(inserted.onebot_id);
  }

  private messageOneBotId(accountId: string, messageId: string): number {
    return this.oneBotMessageId(accountId, 'message', messageId);
  }

  private outboxOneBotId(accountId: string, outboxId: string): number {
    return this.oneBotMessageId(accountId, 'outbox', outboxId);
  }

  private resolveAccount(required = true): Account | null {
    if (this.deps.config.onebotAccountId) return this.deps.accounts.get(this.deps.config.onebotAccountId);
    const accounts = this.deps.accounts.list();
    if (accounts.length === 1) return accounts[0];
    if (!required) return null;
    if (accounts.length === 0) throw new OneBotActionError(104, '没有可用账号', 'account_not_found');
    throw new OneBotActionError(102, '存在多个账号，请设置 WX_BRIDGE_ONEBOT_ACCOUNT_ID', 'account_required');
  }

  // ---------- 事件构建 ----------

  private nicknameFor(accountId: string, wxid: string, fallback: string | null): string {
    const user = this.deps.db.prepare('SELECT nickname FROM users WHERE account_id = ? AND wxid = ?').get(accountId, wxid) as
      | { nickname: string | null }
      | undefined;
    return user?.nickname || fallback || wxid;
  }

  private messageSegments(account: Account, message: Message): JsonObject[] {
    if (message.kind !== 'text') {
      return [{ type: 'text', data: { text: `[${message.kind}] ${message.content}`.trim() } }];
    }
    if (message.conversationType !== 'group') {
      return [{ type: 'text', data: { text: message.content } }];
    }
    const botName = account.nickname?.trim() || account.name;
    if (!botName) return [{ type: 'text', data: { text: message.content } }];
    const mention = new RegExp(`@${escapeRegExp(botName)}(?=$|[\\s\\u2005\\u00a0])`, 'gu');
    const segments: JsonObject[] = [];
    let lastIndex = 0;
    for (const match of message.content.matchAll(mention)) {
      const index = match.index ?? 0;
      if (index > lastIndex) {
        segments.push({ type: 'text', data: { text: message.content.slice(lastIndex, index) } });
      }
      segments.push({ type: 'at', data: { qq: String(this.selfId(account)) } });
      lastIndex = index + match[0].length;
    }
    if (lastIndex < message.content.length) {
      segments.push({ type: 'text', data: { text: message.content.slice(lastIndex) } });
    }
    return segments.length > 0 ? segments : [{ type: 'text', data: { text: message.content } }];
  }

  private buildMessageEvent(account: Account, message: Message, messageIdOverride?: number): JsonObject {
    const selfId = this.selfId(account);
    const userId = this.entityId(account.id, 'user', message.senderId || message.conversationId);
    const isGroup = message.conversationType === 'group';
    const event: JsonObject = {
      time: Math.floor(message.createdAt / 1000),
      self_id: selfId,
      post_type: 'message',
      message_type: isGroup ? 'group' : 'private',
      sub_type: isGroup ? 'normal' : 'friend',
      message_id: messageIdOverride ?? this.messageOneBotId(account.id, message.id),
      user_id: userId,
      message: this.messageSegments(account, message),
      raw_message: message.content,
      font: 0,
      sender: {
        user_id: userId,
        nickname: this.nicknameFor(account.id, message.senderId, message.senderName),
        card: '',
        sex: 'unknown',
        age: 0,
        area: '',
        level: '',
        role: 'member',
        title: '',
      },
    };
    if (isGroup) {
      event.group_id = this.entityId(account.id, 'group', message.conversationId);
    }
    return event;
  }

  // ---------- 传输：正向/反向 WebSocket ----------

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    const interval = this.deps.config.onebotHeartbeatMs;
    this.heartbeatTimer = setInterval(() => {
      const account = this.resolveAccount(false);
      const selfId = account ? this.selfId(account) : 0;
      this.broadcast({
        time: Math.floor(this.deps.clock.now() / 1000),
        self_id: selfId,
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        status: { online: account?.status === 'online' && Boolean(account?.enabled), good: true },
        interval,
      });
    }, interval);
    this.heartbeatTimer.unref?.();
  }

  private startReverseConnections(): void {
    for (const url of this.deps.config.onebotReverseWsUrls) this.connectReverse(url);
  }

  private connectReverse(url: string): void {
    if (this.stopping) return;
    const state = this.reverseStates.get(url) ?? { attempt: 0 };
    this.reverseStates.set(url, state);
    let account: Account | null = null;
    try {
      account = this.resolveAccount(false);
    } catch (error) {
      this.deps.logger.warn({ err: error, url }, 'OneBot reverse WebSocket cannot resolve account');
    }
    if (!account) {
      this.scheduleReverseRetry(url, 1000);
      return;
    }
    const headers: Record<string, string> = {
      'X-Self-ID': String(this.selfId(account)),
      'X-Client-Role': 'Universal',
    };
    const token = this.accessTokenForReverse();
    if (token) headers.authorization = `Bearer ${token}`;
    let socket: WebSocket;
    try {
      socket = new WebSocket(url, { headers });
    } catch (error) {
      this.deps.logger.warn({ err: error, url }, 'OneBot reverse WebSocket create failed');
      this.scheduleReverseRetry(url);
      return;
    }
    state.socket = socket;
    socket.on('open', () => {
      if (this.stopping) {
        socket.close();
        return;
      }
      state.attempt = 0;
      this.attachClient(socket);
    });
    socket.on('error', (error) => {
      this.deps.logger.warn({ err: error, url }, 'OneBot reverse WebSocket error');
    });
    socket.on('close', () => {
      this.clients.delete(socket);
      if (state.socket === socket) state.socket = undefined;
      if (!this.stopping) this.scheduleReverseRetry(url);
    });
  }

  private scheduleReverseRetry(url: string, fixedMs?: number): void {
    if (this.stopping) return;
    const state = this.reverseStates.get(url);
    if (!state) return;
    if (state.timer) return;
    const wait = fixedMs ?? Math.min(30_000, 1000 * 2 ** Math.min(state.attempt, 5));
    state.attempt += 1;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      this.connectReverse(url);
    }, wait);
    state.timer.unref?.();
  }

  attachClient(socket: WebSocket): void {
    if (this.stopping) return;
    this.clients.add(socket);
    socket.on('message', (data: unknown) => {
      void this.onSocketMessage(socket, data);
    });
    socket.on('close', () => {
      this.clients.delete(socket);
    });
    socket.on('error', () => {
      this.clients.delete(socket);
    });
    this.sendLifecycle(socket);
  }

  private sendLifecycle(socket: WebSocket): void {
    const account = this.resolveAccount(false);
    this.sendSocket(socket, {
      time: Math.floor(this.deps.clock.now() / 1000),
      self_id: account ? this.selfId(account) : 0,
      post_type: 'meta_event',
      meta_event_type: 'lifecycle',
      sub_type: 'connect',
    });
  }

  private sendSocket(socket: WebSocket, payload: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch (error) {
      this.deps.logger.warn({ err: error }, 'failed to send OneBot WebSocket frame');
    }
  }

  broadcast(event: JsonObject): void {
    for (const socket of this.clients) this.sendSocket(socket, event);
  }

  private async onSocketMessage(socket: WebSocket, data: unknown): Promise<void> {
    let payload: unknown;
    try {
      payload = JSON.parse(rawDataToString(data));
    } catch {
      this.sendSocket(socket, this.fail(100, '请求不是合法 JSON', 'invalid_json'));
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      this.sendSocket(socket, this.fail(100, '请求必须是 JSON 对象', 'invalid_request'));
      return;
    }
    const request = payload as JsonObject;
    const action = typeof request.action === 'string' ? request.action : '';
    if (!action) {
      this.sendSocket(socket, this.fail(100, '缺少 action', 'missing_action'));
      return;
    }
    const params = request.params && typeof request.params === 'object' && !Array.isArray(request.params)
      ? request.params as JsonObject
      : {};
    const response = await this.handleAction(action, params);
    if ('echo' in request) response.echo = request.echo;
    this.sendSocket(socket, response);
  }

  // ---------- 动作分发 ----------

  private ok(data: unknown): OneBotResponse {
    return { status: 'ok', retcode: 0, data, message: '', wording: '' };
  }

  private fail(retcode: number, message: string, wording: string): OneBotResponse {
    return { status: 'failed', retcode, data: null, message, wording };
  }

  async handleAction(action: string, params: JsonObject = {}): Promise<OneBotResponse> {
    try {
      if (!ONEBOT_ACTIONS.includes(action as OneBotAction)) {
        throw new OneBotActionError(1404, `不支持的 OneBot 动作：${action}`, 'unsupported_action');
      }
      const data = await this.dispatch(action as OneBotAction, params);
      return this.ok(data);
    } catch (error) {
      if (error instanceof OneBotActionError) return this.fail(error.retcode, error.message, error.wording);
      if (error instanceof AppError) {
        const retcode = error.statusCode === 404 ? 104 : error.statusCode === 403 || error.statusCode === 409 ? 103 : 102;
        return this.fail(retcode, error.message, error.code);
      }
      this.deps.logger.error({ err: error, action }, 'OneBot action failed');
      return this.fail(500, '内部错误', 'internal_error');
    }
  }

  private async dispatch(action: OneBotAction, params: JsonObject): Promise<unknown> {
    switch (action) {
      case 'get_version_info':
        return { app_name: 'wx-bridge', app_version: VERSION, protocol_version: 'v11' };
      case 'can_send_image':
        return { yes: true };
      case 'can_send_record':
        return { yes: true };
      case 'get_login_info':
        return this.getLoginInfo();
      case 'get_status':
        return this.getStatus();
      case 'get_friend_list':
        return this.getFriendList();
      case 'get_group_list':
        return this.getGroupList();
      case 'get_group_info':
        return this.getGroupInfo(params);
      case 'get_group_member_list':
        return this.getGroupMemberList(params);
      case 'get_group_member_info':
        return this.getGroupMemberInfo(params);
      case 'get_stranger_info':
        return this.getStrangerInfo(params);
      case 'get_msg':
        return this.getMsg(params);
      case 'send_private_msg':
        return this.sendPrivateMsg(params);
      case 'send_group_msg':
        return this.sendGroupMsg(params);
      case 'send_msg':
        return this.sendMsg(params);
      default:
        throw new OneBotActionError(1404, `不支持的 OneBot 动作：${action}`, 'unsupported_action');
    }
  }

  private getLoginInfo(): unknown {
    const account = this.resolveAccount()!;
    return { user_id: this.selfId(account), nickname: account.nickname || account.name };
  }

  private getStatus(): unknown {
    const account = this.resolveAccount()!;
    return { online: Boolean(account.enabled) && account.status === 'online', good: true };
  }

  private getFriendList(): unknown {
    const account = this.resolveAccount()!;
    return this.deps.messages.listUsers({ accountId: account.id, includeSelf: false, limit: 500 }).map((user) => ({
      user_id: this.entityId(account.id, 'user', user.wxid),
      nickname: user.nickname || user.wxid,
      remark: user.nickname || '',
    }));
  }

  private getGroupList(): unknown {
    const account = this.resolveAccount()!;
    return this.deps.accounts.contacts(account.id)
      .filter((contact) => contact.kind === 'group')
      .map((contact) => this.groupInfo(account, contact));
  }

  private groupInfo(account: Account, contact: AdapterContact): JsonObject {
    return {
      group_id: this.entityId(account.id, 'group', contact.id),
      group_name: contact.remark || contact.name || contact.id,
      member_count: contact.memberCount ?? 0,
      max_member_count: 0,
    };
  }

  private requireGroup(account: Account, params: JsonObject): { conversationId: string; groupId: number; contact: AdapterContact | null } {
    if (params.group_id === undefined || params.group_id === null) {
      throw new OneBotActionError(100, '缺少 group_id', 'missing_group_id');
    }
    const conversationId = this.resolveEntity(account.id, 'group', params.group_id);
    if (!conversationId) throw new OneBotActionError(104, '群不存在', 'group_not_found');
    const contact = this.deps.accounts.contacts(account.id).find((item) => item.id === conversationId && item.kind === 'group') ?? null;
    const groupId = this.entityId(account.id, 'group', conversationId);
    return { conversationId, groupId, contact };
  }

  private getGroupInfo(params: JsonObject): unknown {
    const account = this.resolveAccount()!;
    const group = this.requireGroup(account, params);
    return {
      group_id: group.groupId,
      group_name: group.contact?.remark || group.contact?.name || group.conversationId,
      member_count: group.contact?.memberCount ?? this.groupMembers(account, group.conversationId).length,
      max_member_count: 0,
    };
  }

  private groupMembers(account: Account, conversationId: string): Array<{ wxid: string; nickname: string; lastAt: number | null }> {
    const rows = this.deps.db.prepare(`
      SELECT m.sender_id AS wxid,
        COALESCE(
          (SELECT u.nickname FROM users u WHERE u.account_id = m.account_id AND u.wxid = m.sender_id),
          (SELECT m2.sender_name FROM messages m2
            WHERE m2.account_id = m.account_id AND m2.sender_id = m.sender_id AND m2.sender_name IS NOT NULL
            ORDER BY m2.created_at DESC, m2.id DESC LIMIT 1),
          m.sender_id
        ) AS nickname,
        MAX(m.created_at) AS last_at
      FROM messages m
      WHERE m.account_id = ? AND m.conversation_id = ? AND m.is_self = 0
      GROUP BY m.sender_id
      ORDER BY last_at DESC
    `).all(account.id, conversationId) as Array<{ wxid: string; nickname: string; last_at: number | null }>;
    const members = rows.map((row) => ({ wxid: row.wxid, nickname: row.nickname, lastAt: row.last_at ?? null }));
    if (account.wxid && !members.some((member) => member.wxid === account.wxid)) {
      members.unshift({ wxid: account.wxid, nickname: account.nickname || account.name, lastAt: null });
    }
    return members;
  }

  private memberInfo(account: Account, groupId: number, member: { wxid: string; nickname: string; lastAt: number | null }): JsonObject {
    const isSelf = Boolean(account.wxid && member.wxid === account.wxid);
    return {
      group_id: groupId,
      user_id: this.entityId(account.id, 'user', member.wxid),
      nickname: member.nickname,
      card: '',
      sex: 'unknown',
      age: 0,
      area: '',
      join_time: 0,
      last_sent_time: member.lastAt ? Math.floor(member.lastAt / 1000) : 0,
      level: '',
      role: isSelf ? 'owner' : 'member',
      unfriendly: false,
      title: '',
      title_expire_time: 0,
      card_changeable: false,
    };
  }

  private getGroupMemberList(params: JsonObject): unknown {
    const account = this.resolveAccount()!;
    const group = this.requireGroup(account, params);
    return this.groupMembers(account, group.conversationId).map((member) => this.memberInfo(account, group.groupId, member));
  }

  private getGroupMemberInfo(params: JsonObject): unknown {
    const account = this.resolveAccount()!;
    const group = this.requireGroup(account, params);
    if (params.user_id === undefined || params.user_id === null) {
      throw new OneBotActionError(100, '缺少 user_id', 'missing_user_id');
    }
    const wxid = this.resolveEntity(account.id, 'user', params.user_id);
    if (!wxid) throw new OneBotActionError(104, '群成员不存在', 'member_not_found');
    const member = this.groupMembers(account, group.conversationId).find((item) => item.wxid === wxid);
    if (!member) throw new OneBotActionError(104, '群成员不存在', 'member_not_found');
    return this.memberInfo(account, group.groupId, member);
  }

  private getStrangerInfo(params: JsonObject): unknown {
    const account = this.resolveAccount()!;
    if (params.user_id === undefined || params.user_id === null) {
      throw new OneBotActionError(100, '缺少 user_id', 'missing_user_id');
    }
    const wxid = this.resolveEntity(account.id, 'user', params.user_id);
    if (!wxid) throw new OneBotActionError(104, '用户不存在', 'user_not_found');
    let nickname = wxid;
    try {
      nickname = this.deps.users.getProfile(account.id, wxid).nickname || wxid;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
    return { user_id: this.entityId(account.id, 'user', wxid), nickname, sex: 'unknown', age: 0 };
  }

  private getMsg(params: JsonObject): unknown {
    const rawId = params.message_id;
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new OneBotActionError(100, 'message_id 不合法', 'invalid_message_id');
    const mapping = this.deps.db.prepare(
      'SELECT source_type, source_id FROM onebot_messages WHERE onebot_id = ?',
    ).get(id) as { source_type: string; source_id: string } | undefined;
    if (!mapping) throw new OneBotActionError(104, '消息不存在', 'message_not_found');
    let messageRow: Row | undefined;
    if (mapping.source_type === 'outbox') {
      const outboxRow = this.deps.db.prepare('SELECT status, message_id FROM outbox WHERE id = ?').get(mapping.source_id) as
        | { status: string; message_id: string | null }
        | undefined;
      if (!outboxRow) throw new OneBotActionError(104, '消息不存在', 'message_not_found');
      if (outboxRow.status !== 'sent' || !outboxRow.message_id) {
        throw new OneBotActionError(104, '消息尚未发送完成', 'message_not_sent');
      }
      messageRow = this.deps.db.prepare('SELECT * FROM messages WHERE id = ?').get(outboxRow.message_id) as Row | undefined;
    } else if (mapping.source_type === 'message') {
      messageRow = this.deps.db.prepare('SELECT * FROM messages WHERE id = ?').get(mapping.source_id) as Row | undefined;
    } else {
      throw new OneBotActionError(104, '消息不存在', 'message_not_found');
    }
    if (!messageRow) throw new OneBotActionError(104, '消息不存在', 'message_not_found');
    const message = mapMessage(messageRow);
    const account = this.deps.accounts.find(message.accountId);
    if (!account) throw new OneBotActionError(104, '账号不存在', 'account_not_found');
    // get_msg 的返回体沿用请求时使用的映射 id（outbox 映射也统一在同一数字空间）。
    const event = this.buildMessageEvent(account, message, id);
    delete event.post_type;
    delete event.self_id;
    return event;
  }

  private async messageParts(account: Account, params: JsonObject): Promise<OutgoingPayload[]> {
    const raw = params.message;
    const segments: OutgoingSegment[] = [];
    if (typeof raw === 'string') {
      if (params.auto_escape === true) {
        segments.push({ type: 'text', text: raw });
      } else {
        const regex = /\[CQ:([A-Za-z0-9_-]+)((?:,[^\]]*)?)\]/g;
        let lastIndex = 0;
        for (const match of raw.matchAll(regex)) {
          const index = match.index ?? 0;
          if (index > lastIndex) segments.push({ type: 'text', text: unescapeCq(raw.slice(lastIndex, index)) });
          const type = match[1];
          if (!SUPPORTED_OUTGOING_SEGMENTS.has(type)) {
            throw new OneBotActionError(102, `暂不支持发送消息段：${type}（当前支持 text / at / reply / image / file / record / video）`, 'unsupported_segment');
          }
          const cqParams: Record<string, string> = {};
          for (const piece of (match[2] ?? '').split(',').slice(1)) {
            const at = piece.indexOf('=');
            if (at > 0) cqParams[piece.slice(0, at)] = unescapeCq(piece.slice(at + 1));
          }
          if (type === 'text') segments.push({ type: 'text', text: cqParams.text ?? '' });
          else if (type === 'at') segments.push({ type: 'at', qq: cqParams.qq });
          else if (type === 'image' || type === 'file' || type === 'record' || type === 'video') {
            segments.push({ type: 'media', kind: type === 'record' ? 'voice' : type, data: cqParams });
          } else segments.push({ type: 'reply' });
          lastIndex = index + match[0].length;
        }
        segments.push({ type: 'text', text: unescapeCq(raw.slice(lastIndex)) });
      }
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new OneBotActionError(100, 'message 数组元素必须是对象', 'invalid_message');
        }
        const segment = item as JsonObject;
        const type = typeof segment.type === 'string' ? segment.type : '';
        const data = segment.data && typeof segment.data === 'object' && !Array.isArray(segment.data)
          ? segment.data as JsonObject
          : {};
        if (!SUPPORTED_OUTGOING_SEGMENTS.has(type)) {
          throw new OneBotActionError(102, `暂不支持发送消息段：${type || 'unknown'}（当前支持 text / at / reply / image / file / record / video）`, 'unsupported_segment');
        }
        if (type === 'text') segments.push({ type: 'text', text: String(data.text ?? '') });
        else if (type === 'at') segments.push({ type: 'at', qq: data.qq });
        else if (type === 'image' || type === 'file' || type === 'record' || type === 'video') {
          segments.push({ type: 'media', kind: type === 'record' ? 'voice' : type, data });
        } else segments.push({ type: 'reply' });
      }
    } else {
      throw new OneBotActionError(100, '缺少 message（字符串或消息段数组）', 'missing_message');
    }

    const parts: OutgoingPayload[] = [];
    let textBuffer = '';
    const flushText = () => {
      if (textBuffer.trim()) parts.push({ kind: 'text', content: this.requireContent(textBuffer) });
      textBuffer = '';
    };
    for (const segment of segments) {
      if (segment.type === 'text') textBuffer += segment.text;
      else if (segment.type === 'at') textBuffer += this.atText(account, segment.qq);
      else if (segment.type === 'media') {
        flushText();
        parts.push({ kind: segment.kind, mediaPath: await this.resolveOneBotMedia(segment.kind, segment.data) });
      }
    }
    flushText();
    if (parts.length === 0) throw new OneBotActionError(102, '消息内容不能为空', 'empty_content');
    return parts;
  }

  /** OneBot 媒体段的 file：支持 base64://、data:...;base64、允许目录内本地路径/file:// 与公网 http(s) URL。 */
  private async resolveOneBotMedia(kind: 'image' | 'file' | 'voice' | 'video', data: JsonObject): Promise<string> {
    const file = String(data.file ?? '').trim();
    if (!file) throw new OneBotActionError(102, `${kind} 消息段缺少 file`, 'invalid_media_segment');
    const explicitName = String(data.name || data.filename || '').trim();
    if (file.startsWith('base64://') || file.startsWith('data:')) {
      const contentBase64 = file.startsWith('base64://') ? file.slice('base64://'.length) : file;
      let fileName = explicitName;
      if (!explicitName) {
        if (kind === 'image') {
          fileName = 'onebot-image.png';
          const mime = /^data:image\/(png|jpe?g|gif|webp)[;,]/i.exec(file)?.[1];
          if (mime) fileName = `onebot-image.${mime.toLowerCase().replace('jpeg', 'jpg')}`;
          else {
            const head = Buffer.from(contentBase64.slice(0, 64), 'base64');
            if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) fileName = 'onebot-image.jpg';
            else if (head.subarray(0, 4).toString('ascii') === 'GIF8') fileName = 'onebot-image.gif';
            else if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') fileName = 'onebot-image.webp';
          }
        } else if (kind === 'voice') {
          const mime = /^data:audio\/(x-wav|mpeg|mp3|amr|wav|mp4|m4a|ogg|silk)[;,]/i.exec(file)?.[1]?.toLowerCase();
          const ext = mime === 'mpeg' || mime === 'mp3' ? '.mp3' : mime === 'x-wav' ? '.wav' : mime ? `.${mime}` : '.silk';
          fileName = `onebot-voice${ext}`;
        } else if (kind === 'video') {
          fileName = 'onebot-video.mp4';
        } else {
          const mime = /^data:([^;,]+)[;,]/i.exec(file)?.[1]?.toLowerCase();
          const extMap: Record<string, string> = {
            'application/pdf': '.pdf',
            'text/plain': '.txt',
            'application/zip': '.zip',
            'application/json': '.json',
            'text/csv': '.csv',
          };
          fileName = `onebot-file${extMap[mime ?? ''] ?? '.bin'}`;
        }
      }
      const stored = storeUploadedMedia(this.deps.config, { fileName, kind, contentBase64 });
      return stored.mediaPath;
    }
    if (/^https?:\/\//i.test(file)) {
      let downloaded;
      try {
        downloaded = await downloadRemoteMedia(file, { maxBytes: this.deps.config.mediaMaxBytes, timeoutMs: 15_000 });
      } catch (error) {
        throw new OneBotActionError(102, `OneBot 远程媒体下载失败：${(error as Error).message}`, 'remote_media_failed');
      }
      const fileName = explicitName || this.inferRemoteFileName(kind, downloaded.finalUrl, downloaded.contentType);
      const stored = storeUploadedMedia(this.deps.config, {
        fileName,
        kind,
        contentBase64: downloaded.bytes.toString('base64'),
      });
      return stored.mediaPath;
    }
    if (file.startsWith('file://') || file.startsWith('file:/')) {
      try {
        const url = new URL(file);
        if (url.hostname && url.hostname !== 'localhost') {
          throw new OneBotActionError(102, 'file:// 媒体只允许指向本机路径', 'invalid_media_segment');
        }
        const local = decodeURIComponent(url.pathname);
        if (path.isAbsolute(local)) return local;
      } catch (error) {
        if (error instanceof OneBotActionError) throw error;
      }
      throw new OneBotActionError(102, 'file:// 媒体路径不合法', 'invalid_media_segment');
    }
    if (!path.isAbsolute(file)) {
      throw new OneBotActionError(102, 'OneBot 媒体本地路径必须是绝对路径或 file:// URI；也可使用 base64://', 'invalid_media_segment');
    }
    return file;
  }

  private inferRemoteFileName(kind: 'image' | 'file' | 'voice' | 'video', finalUrl: string, contentType: string): string {
    const mimeExt: Record<string, string> = {
      'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
      'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/amr': '.amr',
      'audio/mp4': '.m4a', 'audio/m4a': '.m4a', 'audio/ogg': '.ogg', 'audio/silk': '.silk',
      'video/mp4': '.mp4',
      'application/pdf': '.pdf', 'text/plain': '.txt', 'application/zip': '.zip', 'application/json': '.json', 'text/csv': '.csv',
    };
    const extByMime = mimeExt[contentType] || '';
    let urlBase = '';
    try {
      urlBase = path.posix.basename(decodeURIComponent(new URL(finalUrl).pathname));
    } catch {
      urlBase = '';
    }
    const urlExt = path.extname(urlBase).toLowerCase();
    if (kind === 'image') {
      if (urlBase && IMAGE_EXTENSIONS.has(urlExt)) return urlBase.slice(0, 100);
      return `onebot-image${IMAGE_EXTENSIONS.has(extByMime) ? extByMime : '.png'}`;
    }
    if (kind === 'voice') {
      if (urlBase && VOICE_EXTENSIONS.has(urlExt)) return urlBase.slice(0, 100);
      return `onebot-voice${VOICE_EXTENSIONS.has(extByMime) ? extByMime : '.silk'}`;
    }
    if (kind === 'video') {
      if (urlBase && VIDEO_EXTENSIONS.has(urlExt)) return urlBase.slice(0, 100);
      return 'onebot-video.mp4';
    }
    if (urlBase && urlExt && urlBase.length <= 120) return urlBase;
    return `onebot-file${extByMime || '.bin'}`;
  }

  private atText(account: Account, target: unknown): string {
    const qq = String(target ?? '').trim();
    if (!qq) throw new OneBotActionError(102, 'at 消息段缺少 qq', 'invalid_at_segment');
    if (qq === 'all') return '@所有人 ';
    const wxid = this.resolveEntity(account.id, 'user', qq);
    let nickname = qq;
    if (wxid) {
      try {
        nickname = this.deps.users.getProfile(account.id, wxid).nickname || qq;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
      }
    }
    return `@${nickname} `;
  }

  private requireContent(content: string): string {
    const trimmed = content.replace(/\r\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
    if (!trimmed) throw new OneBotActionError(102, '消息内容不能为空', 'empty_content');
    return trimmed;
  }

  private sendToConversation(account: Account, conversationId: string, parts: OutgoingPayload[], action: string): { message_id: number } {
    const ids: string[] = [];
    try {
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const item = this.deps.outbox.enqueue({
          accountId: account.id,
          conversationId,
          kind: part.kind,
          content: part.kind === 'text' ? part.content : '',
          ...(part.kind !== 'text' ? { mediaPath: part.mediaPath } : {}),
          source: 'api',
          priority: Math.max(1, 100 - index),
          meta: { onebot: { action, part: index + 1, parts: parts.length } },
        });
        ids.push(item.id);
      }
    } catch (error) {
      // 多段消息任一段被守卫/校验拒绝时撤销本批次已入队的 pending 段，避免只发出半条消息。
      for (const id of ids.reverse()) {
        try {
          if (this.deps.outbox.get(id).status === 'pending') this.deps.outbox.cancel(id);
        } catch {
          // 保留原始错误
        }
      }
      throw error;
    }
    return { message_id: this.outboxOneBotId(account.id, ids[0]) };
  }

  private async sendPrivateMsg(params: JsonObject): Promise<{ message_id: number }> {
    const account = this.resolveAccount()!;
    if (params.user_id === undefined || params.user_id === null) {
      throw new OneBotActionError(100, '缺少 user_id', 'missing_user_id');
    }
    const wxid = this.resolveEntity(account.id, 'user', params.user_id);
    if (!wxid) throw new OneBotActionError(104, '用户不存在', 'user_not_found');
    return this.sendToConversation(account, wxid, await this.messageParts(account, params), 'send_private_msg');
  }

  private async sendGroupMsg(params: JsonObject): Promise<{ message_id: number }> {
    const account = this.resolveAccount()!;
    const group = this.requireGroup(account, params);
    return this.sendToConversation(account, group.conversationId, await this.messageParts(account, params), 'send_group_msg');
  }

  private async sendMsg(params: JsonObject): Promise<{ message_id: number }> {
    if (params.message_type === 'group' || params.group_id !== undefined) return this.sendGroupMsg(params);
    if (params.message_type === 'private' || params.user_id !== undefined) return this.sendPrivateMsg(params);
    throw new OneBotActionError(100, 'send_msg 需要 user_id 或 group_id', 'missing_target');
  }

  close(): void {
    this.stopping = true;
    this.unsubscribe();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const state of this.reverseStates.values()) {
      if (state.timer) clearTimeout(state.timer);
      if (state.socket) {
        try {
          state.socket.close(1001, 'server closing');
        } catch {
          // 已关闭
        }
      }
    }
    this.reverseStates.clear();
    for (const socket of [...this.clients]) {
      try {
        socket.close(1001, 'server closing');
      } catch {
        // 已关闭
      }
    }
    this.clients.clear();
  }
}
