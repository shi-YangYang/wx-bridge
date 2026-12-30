import type { Account, AdapterType, AdapterHandlers, OutboxKind, SendResult } from '../domain/types.js';

/** 传输适配器接口：只负责连接、收消息与发送一条文本；不做限流与业务状态判断。 */
export interface MessagingAdapter {
  readonly type: AdapterType;
  start(account: Account, handlers: AdapterHandlers): Promise<void> | void;
  stop(accountId: string): Promise<void> | void;
  send(
    account: Account,
    to: string,
    content: string,
    options?: { kind?: OutboxKind; mediaPath?: string | null; requestId?: string; meta?: Record<string, unknown> },
  ): Promise<SendResult>;
  isConnected(accountId: string): boolean;
  /** 可选：下载会话中某条消息的附件（目前仅 Native API 支持）。 */
  fetchMedia?(
    account: Account,
    request: { conversationId: string; messageId: string; maxBytes?: number },
  ): Promise<DownloadedMedia>;
  fetchAvatar?(
    account: Account,
    request: { kind: 'self' | 'contact' | 'group'; target?: string },
  ): Promise<DownloadedAvatar>;
  /** 可选协议能力：已保存表情包列表、预览、会话状态、群成员、撤回。 */
  listStickers?(account: Account): Promise<{ items: StickerSummary[] }>;
  previewSticker?(
    account: Account,
    stickerId: string,
    options?: { preparedId?: string; contactSheet?: boolean },
  ): Promise<DownloadedAvatar>;
  chatAction?(
    account: Account,
    request: { conversationId: string; action: ChatAction },
  ): Promise<{ action: string; chat?: Record<string, unknown>; result?: Record<string, unknown> }>;
  groupMembers?(
    account: Account,
    request: { conversationId: string; limit?: number },
  ): Promise<{ items: GroupMemberSummary[] }>;
  recallMessage?(
    account: Account,
    request: { conversationId: string; messageId: string },
  ): Promise<{ recalled: boolean; messageId: string; state?: string }>;
  /** 可选：社交扩展域（联系人/好友申请/朋友圈/群组），仅 Native API 支持。 */
  socialRequest?(
    account: Account,
    request: { path: string; body: Record<string, unknown>; timeoutMs?: number },
  ): Promise<Record<string, unknown>>;
  /** 可选：适配器运行时能力声明。 */
  capabilities?(account: Account): Record<string, unknown>;
  /** 可选：立即打断退避并重新连接（外部依赖刚就绪时使用）。 */
  reconnect?(accountId: string): void;
  stopAll(): Promise<void> | void;
}

export interface StickerSummary {
  id: string;
  caption?: string;
  pack?: string;
}

export type ChatAction = 'get' | 'read' | 'unread' | 'mute' | 'unmute' | 'pin' | 'unpin';

export interface GroupMemberSummary {
  id: string;
  displayName?: string;
  nickname?: string;
  roomDisplayName?: string;
  mentionName?: string;
  alias?: string;
}

export interface DownloadedMedia {
  bytes: Buffer;
  contentType: string;
  filename: string;
  size: number;
  sha256: string;
}

export interface DownloadedAvatar {
  bytes: Buffer;
  contentType: string;
  size: number;
}
