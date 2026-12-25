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
  stopAll(): Promise<void> | void;
}
