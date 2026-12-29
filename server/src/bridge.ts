import type { AppConfig } from './config.js';
import type { Clock } from './domain/clock.js';
import { systemClock } from './domain/clock.js';
import type { LoggerLike } from './domain/logger.js';
import type { Db } from './db/index.js';
import { AdapterRegistry } from './adapters/registry.js';
import { MockAdapter } from './adapters/mock.js';
import { NativeApiAdapter } from './adapters/native-api.js';
import { SendScheduler } from './governor/scheduler.js';
import { AccountService } from './services/accounts.js';
import { AgentService } from './services/agent.js';
import { CommandService } from './services/commands.js';
import { EventBus } from './services/events.js';
import { InsightsService } from './services/insights.js';
import { MessageService } from './services/messages.js';
import { SocialService } from './services/social.js';
import { MediaArchiveService } from './services/media-archive.js';
import { OutboxService } from './services/outbox.js';
import { AccountRuntime } from './services/runtime.js';
import { RuleService } from './services/rules.js';
import { TokenService } from './services/tokens.js';
import { UserService } from './services/users.js';
import { WebhookService } from './services/webhooks.js';
import { silentLogger } from './domain/logger.js';

export interface BridgeOptions {
  config: AppConfig;
  db: Db;
  clock?: Clock;
  rng?: () => number;
  logger?: LoggerLike;
}

/** 组合根：构造并连接所有服务、适配器与调度器。 */
export class Bridge {
  readonly config: AppConfig;
  readonly db: Db;
  readonly clock: Clock;
  readonly rng: () => number;
  readonly logger: LoggerLike;
  readonly events: EventBus;
  readonly accounts: AccountService;
  readonly messages: MessageService;
  readonly mediaArchive: MediaArchiveService;
  readonly social: SocialService;
  readonly outbox: OutboxService;
  readonly rules: RuleService;
  readonly users: UserService;
  readonly commands: CommandService;
  readonly agent: AgentService;
  readonly tokens: TokenService;
  readonly webhooks: WebhookService;
  readonly mock: MockAdapter;
  readonly nativeApi: NativeApiAdapter;
  readonly adapters: AdapterRegistry;
  readonly runtime: AccountRuntime;
  readonly scheduler: SendScheduler;
  readonly insights: InsightsService;

  constructor(options: BridgeOptions) {
    this.config = options.config;
    this.db = options.db;
    this.clock = options.clock ?? systemClock;
    this.rng = options.rng ?? Math.random;
    this.logger = options.logger ?? silentLogger;
    this.events = new EventBus();
    this.accounts = new AccountService(this.db, this.clock, this.config, this.events);
    this.messages = new MessageService(this.db, this.clock, this.events);
    this.outbox = new OutboxService(this.db, this.clock, this.events, this.accounts, this.config, this.rng);
    this.rules = new RuleService(this.db, this.clock, this.events, this.accounts, this.outbox, this.config);
    this.users = new UserService(this.db, this.clock, this.events);
    this.commands = new CommandService(this.accounts, this.users, this.outbox, this.clock, this.config, this.events);
    this.mock = new MockAdapter(this.config);
    // Worker stdout 单行上限至少容纳 mediaMaxBytes 的 base64 响应（再加 JSON 信封余量）。
    const workerMaxLineBytes = Math.max(64 * 1024 * 1024, Math.ceil((this.config.mediaMaxBytes * 4) / 3) + 2 * 1024 * 1024);
    this.nativeApi = new NativeApiAdapter(this.config, this.logger, { worker: { maxLineBytes: workerMaxLineBytes } });
    this.adapters = new AdapterRegistry();
    this.adapters.register(this.mock);
    this.adapters.register(this.nativeApi);
    this.mediaArchive = new MediaArchiveService(this.config, this.messages, this.adapters, this.logger);
    this.social = new SocialService(this.db, this.accounts, this.adapters, this.events, this.clock, this.logger, this.messages);
    this.agent = new AgentService({
      db: this.db,
      clock: this.clock,
      config: this.config,
      accounts: this.accounts,
      messages: this.messages,
      users: this.users,
      social: this.social,
      outbox: this.outbox,
      adapters: this.adapters,
      events: this.events,
      logger: this.logger,
    });
    this.tokens = new TokenService(this.db, this.clock);
    this.webhooks = new WebhookService(this.db, this.clock, this.config, this.events, this.logger);
    this.runtime = new AccountRuntime(
      this.accounts,
      this.adapters,
      this.outbox,
      this.messages,
      this.mediaArchive,
      this.rules,
      this.commands,
      this.agent,
      this.webhooks,
      this.events,
      this.clock,
      this.config,
      this.logger,
    );
    this.scheduler = new SendScheduler(
      this.outbox,
      this.accounts,
      this.messages,
      this.adapters,
      this.events,
      this.clock,
      this.config,
      this.rng,
      this.logger,
    );
    this.scheduler.setHooks({ autoResumeDue: () => this.runtime.autoResumeDue() });
    this.insights = new InsightsService(this.db, this.clock, this.config, this.accounts, this.outbox, this.messages, this.adapters);

    // 风控触发 → 对外 Webhook（risk.triggered）
    this.events.subscribe((event) => {
      if (event.type !== 'risk') return;
      const data = event.data as { action?: string } | null;
      if (data?.action === 'triggered') this.webhooks.publish('risk.triggered', data);
    });
  }

  /** 启动前复位上次进程遗留的 sending 状态并连接所有启用账号。 */
  async init(): Promise<void> {
    this.accounts.resetAdapterPresence();
    this.outbox.resetStuckSending(this.clock.now());
    this.agent.recoverInterruptedRuns();
    // 恢复崩溃/重启前未终态的 Webhook 投递（按库中 next_attempt_at 调度重试）
    this.webhooks.recoverPending();
    await this.runtime.startAll();
  }

  startScheduler(): void {
    this.scheduler.start();
  }

  async close(): Promise<void> {
    this.scheduler.stop();
    await this.runtime.stopAll();
    this.webhooks.close();
  }
}
