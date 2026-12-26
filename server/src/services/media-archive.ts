import type { AdapterRegistry } from '../adapters/registry.js';
import type { AppConfig } from '../config.js';
import type { LoggerLike } from '../domain/logger.js';
import type { Account, Message } from '../domain/types.js';
import type { MessageService } from './messages.js';
import { storeInboundArchiveMedia } from './media.js';

const ARCHIVEABLE_KINDS = new Set(['image', 'file', 'voice', 'video', 'sticker', 'other']);

function isArchiveable(message: Message): boolean {
  if (message.mediaPath || !message.externalId) return false;
  if (!ARCHIVEABLE_KINDS.has(message.kind)) return false;
  // 历史 other 仅在正文为空时视为未知媒体；旧版链接等文本型 other 不触发下载。
  return message.kind !== 'other' || message.content.trim() === '';
}

/**
 * 入站媒体归档：消息一入库即把附件复制进项目媒体目录（dataDir/media/inbound），
 * 之后微信端撤回/过期不会影响本地时间线与媒体预览。尽力而为，不阻断消息入库/规则/Agent。
 */
export class MediaArchiveService {
  private readonly inFlight = new Map<string, Promise<Message | null>>();

  constructor(
    private readonly config: AppConfig,
    private readonly messages: MessageService,
    private readonly adapters: AdapterRegistry,
    private readonly logger: LoggerLike,
  ) {}

  /** 新入站消息触发的后台归档（按 message.id 去重并发请求）。 */
  schedule(account: Account, message: Message): void {
    if (!isArchiveable(message)) return;
    if (this.inFlight.has(message.id)) return;
    const task = this.archive(account, message)
      .catch((error) => {
        this.logger.debug({ err: error, messageId: message.id, kind: message.kind }, 'inbound media archive failed');
        return null;
      })
      .finally(() => {
        this.inFlight.delete(message.id);
      });
    this.inFlight.set(message.id, task);
  }

  /** 确保消息附件已归档；已存在本地文件时直接返回。 */
  async ensure(account: Account, message: Message): Promise<Message | null> {
    if (message.mediaPath) return message;
    if (!isArchiveable(message)) return message;
    const running = this.inFlight.get(message.id);
    if (running) return running;
    const task = this.archive(account, message).finally(() => {
      this.inFlight.delete(message.id);
    });
    this.inFlight.set(message.id, task);
    return task;
  }

  /** 把媒体路由/工具刚下载成功的字节同步归档；远端已不可用时不调用。 */
  cacheDownloaded(
    message: Message,
    downloaded: { bytes: Buffer; contentType?: string; filename?: string },
  ): Message | null {
    if (message.mediaPath) return message;
    try {
      return this.save(message, downloaded);
    } catch (error) {
      this.logger.debug({ err: error, messageId: message.id, kind: message.kind }, 'inbound media archive skipped');
      return null;
    }
  }

  private async archive(account: Account, message: Message): Promise<Message | null> {
    const adapter = this.adapters.get(account.adapter);
    if (typeof adapter.fetchMedia !== 'function' || !message.externalId) return null;
    const downloaded = await adapter.fetchMedia(account, {
      conversationId: message.conversationId,
      messageId: message.externalId,
      maxBytes: this.config.mediaMaxBytes,
    });
    return this.save(message, downloaded);
  }

  private save(
    message: Message,
    downloaded: { bytes: Buffer; contentType?: string; filename?: string },
  ): Message {
    const existingFile = message.meta.file && typeof message.meta.file === 'object'
      ? message.meta.file as Record<string, unknown>
      : {};
    const fallbackName = message.kind === 'file' && typeof existingFile.name === 'string'
      ? existingFile.name
      : '';
    const stored = storeInboundArchiveMedia(
      this.config,
      message.id,
      message.kind,
      downloaded,
      fallbackName,
    );
    const patch: Record<string, unknown> = {
      archive: {
        contentType: stored.contentType,
        size: stored.size,
        sha256: stored.sha256,
        savedAt: stored.savedAt,
      },
    };
    if (message.kind === 'file') {
      patch.file = {
        ...existingFile,
        name: typeof existingFile.name === 'string' && existingFile.name.trim() ? existingFile.name : stored.name,
        size: stored.size,
        contentType: stored.contentType,
      };
    }
    const updated = this.messages.attachMedia(message.id, stored.mediaPath, patch);
    if (!updated) throw new Error(`消息不存在：${message.id}`);
    return updated;
  }
}
