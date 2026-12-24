import type { FastifyInstance } from 'fastify';
import type { Bridge } from '../bridge.js';

/** 管理控制台实时通道：SSE 推送 message / account / rule / outbox / risk / webhook 事件。 */
export function registerEventRoutes(app: FastifyInstance, bridge: Bridge): void {
  app.get('/api/events', (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
    const unsubscribe = bridge.events.subscribe((event) => {
      try {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        // 连接已关闭，等待 close 事件清理
      }
    });
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        // ignore
      }
    }, 15_000);
    ping.unref?.();
    request.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });
}
