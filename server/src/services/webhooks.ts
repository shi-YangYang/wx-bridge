import { createHmac } from 'node:crypto';
import type { AppConfig } from '../config.js';
import type { Clock } from '../domain/clock.js';
import { notFound } from '../domain/errors.js';
import { newId, randomToken } from '../domain/ids.js';
import type { Webhook, WebhookDelivery } from '../domain/types.js';
import type { Db } from '../db/index.js';
import type { EventBus } from './events.js';
import type { LoggerLike } from '../domain/logger.js';
import { mapDelivery, mapWebhook, type Row } from './mappers.js';

export const WEBHOOK_EVENTS = ['message.inbound', 'risk.triggered'] as const;

export function signWebhook(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

export interface WebhookInput {
  url: string;
  events: string[];
  secret?: string;
  enabled: boolean;
}

export interface WebhookUpdateInput {
  url?: string;
  events?: string[];
  secret?: string;
  enabled?: boolean;
}

/**
 * Webhook 订阅与异步投递：HMAC 签名、退避重试、投递记录持久化。
 *
 * 重试索引与下次尝试时间落在 webhook_deliveries（attempts / next_attempt_at），
 * 进程重启后由 recoverPending() 恢复 pending 投递。语义为 at-least-once。
 */
export class WebhookService {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly events: EventBus,
    private readonly logger: LoggerLike,
  ) {}

  private map(row: Row): Webhook {
    return mapWebhook(row);
  }

  list(): Webhook[] {
    return (this.db.prepare('SELECT * FROM webhooks ORDER BY created_at DESC').all() as Row[]).map((r) => this.map(r));
  }

  get(id: string): Webhook {
    const row = this.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw notFound('webhook_not_found', 'Webhook 不存在');
    return this.map(row);
  }

  create(input: WebhookInput): Webhook {
    const id = newId('wh');
    const now = this.clock.now();
    const secret = input.secret?.trim() || `whsec_${randomToken(24)}`;
    const eventsList = [...new Set(input.events)];
    this.db.prepare(`
      INSERT INTO webhooks (id, url, secret, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.url, secret, JSON.stringify(eventsList), input.enabled ? 1 : 0, now, now);
    this.events.emit('webhook', { action: 'created', webhookId: id });
    return this.get(id);
  }

  update(id: string, patch: WebhookUpdateInput): Webhook {
    const existing = this.get(id);
    const url = patch.url ?? existing.url;
    const eventsList = patch.events !== undefined ? [...new Set(patch.events)] : existing.events;
    const secret = patch.secret?.trim() || existing.secret;
    const enabled = patch.enabled ?? existing.enabled;
    this.db.prepare('UPDATE webhooks SET url = ?, events_json = ?, secret = ?, enabled = ?, updated_at = ? WHERE id = ?')
      .run(url, JSON.stringify(eventsList), secret, enabled ? 1 : 0, this.clock.now(), id);
    this.events.emit('webhook', { action: 'updated', webhookId: id });
    return this.get(id);
  }

  remove(id: string): void {
    this.get(id);
    this.db.prepare('DELETE FROM webhooks WHERE id = ?').run(id);
    this.events.emit('webhook', { action: 'removed', webhookId: id });
  }

  listDeliveries(webhookId: string, limit = 20): (WebhookDelivery & { payload: unknown })[] {
    this.get(webhookId);
    const rows = this.db.prepare('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(webhookId, limit) as Row[];
    return rows.map((row) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(row.payload_json as string);
      } catch {
        payload = null;
      }
      return { ...mapDelivery(row), payload };
    });
  }

  /** 在消息/风控事件提交后调用：为每个订阅的启用 Webhook 建一条投递并开始异步尝试。 */
  publish(event: string, data: unknown): void {
    const hooks = this.list().filter((hook) => hook.enabled && hook.events.includes(event));
    if (hooks.length === 0 || this.closed) return;
    const now = this.clock.now();
    const payload = JSON.stringify({ event, at: now, data });
    for (const hook of hooks) {
      const deliveryId = newId('whd');
      this.db.prepare(`
        INSERT INTO webhook_deliveries (id, webhook_id, event, status, attempts, payload_json, created_at, next_attempt_at)
        VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)
      `).run(deliveryId, hook.id, event, payload, now, now);
      this.emitDelivery();
      this.scheduleAttempt(deliveryId, 0);
    }
  }

  /**
   * 启动恢复：进程退出前未终态的 pending 投递按持久化的 next_attempt_at 重新调度。
   * 已过期的 next_attempt_at 立即尝试；投递语义为 at-least-once（进程在请求已到达但结果未落库时退出会再投一次）。
   */
  recoverPending(): void {
    if (this.closed) return;
    const rows = this.db.prepare("SELECT id, next_attempt_at FROM webhook_deliveries WHERE status = 'pending' ORDER BY next_attempt_at ASC").all() as Row[];
    if (rows.length === 0) return;
    const now = this.clock.now();
    for (const row of rows) {
      const nextAt = row.next_attempt_at === null || row.next_attempt_at === undefined ? now : Number(row.next_attempt_at);
      this.scheduleAttempt(row.id as string, Math.max(0, nextAt - now));
    }
    this.logger.info({ count: rows.length }, 'recovered pending webhook deliveries');
  }

  private emitDelivery(): void {
    this.events.emit('webhook', { action: 'delivery' });
  }

  private scheduleAttempt(deliveryId: string, delayMs: number): void {
    if (this.closed || this.timers.has(deliveryId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(deliveryId);
      if (!this.closed) void this.attempt(deliveryId);
    }, Math.max(0, delayMs));
    this.timers.set(deliveryId, timer);
  }

  private async attempt(deliveryId: string): Promise<void> {
    if (this.closed) return;
    const delivery = this.db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(deliveryId) as Row | undefined;
    if (!delivery || delivery.status !== 'pending') return;
    const attempts = Number(delivery.attempts) + 1;
    const webhookId = delivery.webhook_id as string;
    const hookRow = this.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as Row | undefined;
    if (!hookRow) {
      this.finishFailure(deliveryId, Number(delivery.attempts), null, 'webhook_deleted', false);
      return;
    }
    const hook = this.map(hookRow);
    if (!hook.enabled) {
      this.finishFailure(deliveryId, Number(delivery.attempts), null, 'webhook_disabled', false);
      return;
    }
    const payloadJson = delivery.payload_json as string;
    const event = delivery.event as string;
    const timestamp = String(Math.floor(this.clock.now() / 1000));
    const signature = signWebhook(hook.secret, timestamp, payloadJson);

    let statusCode: number | null = null;
    let errorMessage: string | null = null;
    try {
      const response = await fetch(hook.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'wx-bridge/0.1',
          'x-wxbridge-event': event,
          'x-wxbridge-delivery': deliveryId,
          'x-wxbridge-timestamp': timestamp,
          'x-wxbridge-signature': signature,
        },
        body: payloadJson,
        signal: AbortSignal.timeout(this.config.webhookTimeoutMs),
        redirect: 'manual',
      });
      statusCode = response.status;
      // 消费响应体，释放连接
      await response.arrayBuffer().catch(() => undefined);
      if (response.status >= 200 && response.status < 300) {
        if (this.closed) return; // 关闭中：保持 pending，重启后按 at-least-once 恢复
        this.finishSuccess(deliveryId, attempts, response.status);
        return;
      }
      errorMessage = `HTTP ${response.status}`;
    } catch (error) {
      errorMessage = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    if (this.closed) return; // 关闭中：保持 pending，不写库，重启后恢复重试
    // 第 n 次失败后使用 webhookRetryDelaysMs[n-1]；用尽延迟后不再重试（总尝试 = 1 + 重试次数）
    const retryDelay = this.config.webhookRetryDelaysMs[attempts - 1];
    if (retryDelay !== undefined) {
      const nextAttemptAt = this.clock.now() + retryDelay;
      this.db.prepare(`
        UPDATE webhook_deliveries SET attempts = ?, last_status_code = ?, last_error = ?, next_attempt_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(attempts, statusCode, errorMessage, nextAttemptAt, deliveryId);
      this.emitDelivery();
      this.scheduleAttempt(deliveryId, retryDelay);
    } else {
      this.finishFailure(deliveryId, attempts, statusCode, errorMessage ?? 'delivery failed', true);
    }
  }

  private finishSuccess(deliveryId: string, attempts: number, statusCode: number): void {
    this.db.prepare(`
      UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, last_status_code = ?, last_error = NULL,
             delivered_at = ?, next_attempt_at = NULL
      WHERE id = ?
    `).run(attempts, statusCode, this.clock.now(), deliveryId);
    this.emitDelivery();
  }

  private finishFailure(deliveryId: string, attempts: number, statusCode: number | null, error: string, countAttempt: boolean): void {
    this.db.prepare(`
      UPDATE webhook_deliveries SET status = 'failed', attempts = ?, last_status_code = ?, last_error = ?, next_attempt_at = NULL
      WHERE id = ?
    `).run(attempts, statusCode, error, deliveryId);
    if (countAttempt) {
      this.logger.warn({ deliveryId, error }, 'webhook delivery failed');
    }
    this.emitDelivery();
  }

  /** 关闭服务：只清理内存定时器；pending 投递与 next_attempt_at 保留在库中，等待下次启动恢复。 */
  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
