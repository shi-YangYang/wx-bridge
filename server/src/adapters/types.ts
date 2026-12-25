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
    options?: { kind?: OutboxKind; mediaPath?: string | null; requestId?: string },
  ): Promise<SendResult>;
  isConnected(accountId: string): boolean;
  /** 可选：下载会话中某条消息的附件（目前仅 sidecar 支持）。 */
  fetchMedia?(
    account: Account,
    request: { conversationId: string; messageId: string; maxBytes?: number },
  ): Promise<DownloadedMedia>;
  fetchAvatar?(
    account: Account,
    request: { kind: 'self' | 'contact' | 'group'; target?: string },
  ): Promise<DownloadedAvatar>;
  stopAll(): Promise<void> | void;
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
