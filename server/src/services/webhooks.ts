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

/** Webhook 订阅与异步投递：HMAC 签名、退避重试、投递记录持久化。 */
export class WebhookService {
  private readonly timers = new Set<NodeJS.Timeout>();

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
    if (hooks.length === 0) return;
    const now = this.clock.now();
    const payload = JSON.stringify({ event, at: now, data });
    for (const hook of hooks) {
      const deliveryId = newId('whd');
      this.db.prepare(`
        INSERT INTO webhook_deliveries (id, webhook_id, event, status, attempts, payload_json, created_at)
        VALUES (?, ?, ?, 'pending', 0, ?, ?)
      `).run(deliveryId, hook.id, event, payload, now);
      this.emitDelivery();
      this.attempt(deliveryId, hook.id, 0);
    }
  }

  private emitDelivery(): void {
    this.events.emit('webhook', { action: 'delivery' });
  }

  private schedule(delayMs: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, delayMs);
    this.timers.add(timer);
  }

  private attempt(deliveryId: string, webhookId: string, retryIndex: number): void {
    const delivery = this.db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(deliveryId) as Row | undefined;
    if (!delivery) return;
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
    const attempts = Number(delivery.attempts) + 1;

    void (async () => {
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
          this.finishSuccess(deliveryId, attempts, response.status);
          return;
        }
        errorMessage = `HTTP ${response.status}`;
      } catch (error) {
        errorMessage = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
      const retryDelay = this.config.webhookRetryDelaysMs[retryIndex];
      if (retryDelay !== undefined) {
        this.db.prepare(`
          UPDATE webhook_deliveries SET attempts = ?, last_status_code = ?, last_error = ? WHERE id = ?
        `).run(attempts, statusCode, errorMessage, deliveryId);
        this.emitDelivery();
        this.schedule(retryDelay, () => this.attempt(deliveryId, webhookId, retryIndex + 1));
      } else {
        this.finishFailure(deliveryId, attempts, statusCode, errorMessage ?? 'delivery failed', true);
      }
    })();
  }

  private finishSuccess(deliveryId: string, attempts: number, statusCode: number): void {
    this.db.prepare(`
      UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, last_status_code = ?, last_error = NULL, delivered_at = ?
      WHERE id = ?
    `).run(attempts, statusCode, this.clock.now(), deliveryId);
    this.emitDelivery();
  }

  private finishFailure(deliveryId: string, attempts: number, statusCode: number | null, error: string, countAttempt: boolean): void {
    this.db.prepare(`
      UPDATE webhook_deliveries SET status = 'failed', attempts = ?, last_status_code = ?, last_error = ? WHERE id = ?
    `).run(attempts, statusCode, error, deliveryId);
    if (countAttempt) {
      this.logger.warn({ deliveryId, error }, 'webhook delivery failed');
    }
    this.emitDelivery();
  }

  close(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
