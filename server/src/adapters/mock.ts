import type { AppConfig } from '../config.js';
import { notFound } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import {
  AdapterSendError,
  type Account,
  type AdapterHandlers,
  type InboundMessage,
  type RiskSignal,
  type SendErrorCode,
  type SendResult,
} from '../domain/types.js';
import type { MessagingAdapter } from './types.js';

interface MockState {
  account: Account;
  handlers: AdapterHandlers;
  connected: boolean;
}

/**
 * 本地模拟适配器：不连接任何微信，用于开发、演示与自动化测试。
 * 生产环境默认禁用（WX_BRIDGE_ENABLE_MOCK / NODE_ENV=production）。
 */
export class MockAdapter implements MessagingAdapter {
  readonly type = 'mock' as const;
  private readonly states = new Map<string, MockState>();
  private readonly faults = new Map<string, SendErrorCode[]>();

  constructor(private readonly config: AppConfig) {}

  start(account: Account, handlers: AdapterHandlers): void {
    this.states.set(account.id, { account, handlers, connected: false });
    queueMicrotask(() => {
      const state = this.states.get(account.id);
      if (state && state.account === account) this.connect(account.id);
    });
  }

  stop(accountId: string): void {
    const state = this.states.get(accountId);
    if (!state) return;
    this.states.delete(accountId);
    state.connected = false;
    this.faults.delete(accountId);
    void Promise.resolve(state.handlers.onStatus(accountId, false)).catch(() => undefined);
  }

  async stopAll(): Promise<void> {
    for (const accountId of [...this.states.keys()]) this.stop(accountId);
  }

  isConnected(accountId: string): boolean {
    return this.states.get(accountId)?.connected === true;
  }

  async send(account: Account, _to: string, _content: string, _options?: { kind?: string; mediaPath?: string | null; requestId?: string }): Promise<SendResult> {
    const state = this.states.get(account.id);
    if (!state || !state.connected) throw new AdapterSendError('offline', '模拟适配器未连接');
    const fault = this.faults.get(account.id)?.shift();
    if (fault) throw new AdapterSendError(fault, `模拟发送故障：${fault}`);
    return { messageId: `mock_${newId('msg')}` };
  }

  // ---- 开发/测试辅助（经由 WX_BRIDGE_ENABLE_DEV_ROUTES 路由调用） ----

  setFaults(accountId: string, codes: SendErrorCode[]): void {
    this.faults.set(accountId, [...codes]);
  }

  async simulateInbound(accountId: string, message: InboundMessage): Promise<void> {
    const state = this.states.get(accountId);
    if (!state) throw notFound('account_not_found', '模拟账号不存在或未启动');
    await state.handlers.onInbound(accountId, message);
  }

  async simulateRisk(accountId: string, signal: RiskSignal): Promise<void> {
    const state = this.states.get(accountId);
    if (!state) throw notFound('account_not_found', '模拟账号不存在或未启动');
    await state.handlers.onRisk(accountId, signal);
  }

  disconnect(accountId: string): void {
    const state = this.states.get(accountId);
    if (!state || !state.connected) return;
    state.connected = false;
    void Promise.resolve(state.handlers.onStatus(accountId, false)).catch(() => undefined);
  }

  connect(accountId: string): void {
    const state = this.states.get(accountId);
    if (!state || state.connected) return;
    state.connected = true;
    const info = { wxid: `wxid_mock_${accountId.slice(-8)}`, nickname: state.account.nickname ?? state.account.name };
    void Promise.resolve(state.handlers.onStatus(accountId, true, info)).catch(() => undefined);
  }

  /** 当前是否允许创建 mock 账号（生产禁用）。 */
  isAvailable(): boolean {
    return !this.config.isProduction || this.config.enableMock;
  }
}
