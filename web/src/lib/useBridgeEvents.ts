import { useEffect, useRef } from 'react';

// social 事件驱动好友申请/联系人/群组/朋友圈自动失效刷新；此前遗漏会导致页面只能手动刷新。
export const EVENT_TYPES = ['message', 'account', 'rule', 'outbox', 'risk', 'webhook', 'social', 'agent'] as const;

/**
 * 订阅管理端 SSE 事件流：断线后 3 秒重连；通过回调通知调用方刷新查询与在线状态。
 * 事件内容由 React Query 重新拉取，SSE 只作为失效信号。
 */
export function useBridgeEvents(onEvent: (type: string, payload?: unknown) => void, onLiveChange?: (live: boolean) => void): void {
  const eventRef = useRef(onEvent);
  const liveRef = useRef(onLiveChange);
  eventRef.current = onEvent;
  liveRef.current = onLiveChange;

  useEffect(() => {
    let source: EventSource | null = null;
    let stopped = false;
    let retryTimer: number | undefined;

    const connect = () => {
      if (stopped) return;
      source = new EventSource('/api/events');
      source.onopen = () => liveRef.current?.(true);
      source.onerror = () => {
        liveRef.current?.(false);
        source?.close();
        source = null;
        if (!stopped) retryTimer = window.setTimeout(connect, 3000);
      };
      for (const type of EVENT_TYPES) {
        source.addEventListener(type, (event) => {
          const raw = (event as MessageEvent).data;
          let payload: unknown;
          try {
            payload = typeof raw === 'string' ? JSON.parse(raw) : undefined;
          } catch {
            payload = undefined;
          }
          eventRef.current(type, payload);
        });
      }
    };

    connect();
    return () => {
      stopped = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      source?.close();
      liveRef.current?.(false);
    };
  }, []);
}
