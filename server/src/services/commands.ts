import type { AppConfig } from '../config.js';
import type { Clock } from '../domain/clock.js';
import { AppError } from '../domain/errors.js';
import type { Account, Message } from '../domain/types.js';
import { effectiveLimits } from '../governor/profiles.js';
import type { AccountService } from './accounts.js';
import type { EventBus } from './events.js';
import type { OutboxService } from './outbox.js';
import { extractTextForMatching } from './rules.js';
import type { UserService } from './users.js';

export const COMMAND_PREFIX = '/';

export interface ParsedCommand {
  name: string;
  args: string;
}

export interface CommandInfo {
  name: string;
  usage: string;
  description: string;
  privateOnly: boolean;
}

export const COMMANDS: readonly CommandInfo[] = [
  { name: 'help', usage: '/help', description: '查看可用命令', privateOnly: false },
  { name: 'whoami', usage: '/whoami', description: '查看自己的 wxid 与昵称', privateOnly: false },
  { name: 'profile', usage: '/profile', description: '查看自己的用户画像与记忆数量', privateOnly: true },
  { name: 'bio', usage: '/bio <备注>', description: '设置自己的个人备注（画像 note）', privateOnly: true },
  { name: 'remember', usage: '/remember [key=]内容', description: '保存一条用户级记忆', privateOnly: true },
  { name: 'memories', usage: '/memories', description: '查看自己的最近记忆', privateOnly: true },
  { name: 'forget', usage: '/forget <记忆ID或key>', description: '删除一条自己的记忆', privateOnly: true },
];

/** 解析 `/命令 参数...`；不是斜杠命令或命令名非法时返回 null。 */
export function parseCommand(text: string): ParsedCommand | null {
  if (!text.startsWith(COMMAND_PREFIX)) return null;
  const match = /^\/([A-Za-z][A-Za-z0-9_-]{0,31})(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  return { name: match[1].toLowerCase(), args: (match[2] ?? '').trim() };
}

function preview(text: string, max = 120): string {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

interface CommandContext {
  account: Account;
  message: Message;
  args: string;
}

type CommandHandler = (context: CommandContext) => string;

/**
 * 内置命令系统：命令优先于自动回复规则，但回复仍统一经 Outbox/Governor 发出。
 * 每个用户只能读写自己的（accountId, senderId=wxid）画像/记忆；跨用户管理走 CLI/管理 API。
 */
export class CommandService {
  private readonly commandMap: Map<string, CommandInfo>;
  private readonly handlers: Record<string, CommandHandler>;

  constructor(
    private readonly accounts: AccountService,
    private readonly users: UserService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly events: EventBus,
  ) {
    this.commandMap = new Map(COMMANDS.map((command) => [command.name, command]));
    this.handlers = {
      help: () => this.helpText(),
      whoami: (ctx) => this.whoami(ctx),
      profile: (ctx) => this.profile(ctx),
      bio: (ctx) => this.bio(ctx),
      remember: (ctx) => this.remember(ctx),
      memories: (ctx) => this.memories(ctx),
      forget: (ctx) => this.forget(ctx),
    };
  }

  listCommands(): readonly CommandInfo[] {
    return COMMANDS;
  }

  /**
   * 返回 true 表示已识别并处理为命令（即便回复被 Governor/守卫拦截），此时不再走规则引擎。
   * 未识别的斜杠文本返回 false，继续交给普通规则处理。
   */
  onInbound(account: Account, message: Message): boolean {
    if (!account.enabled || account.status !== 'online') return false;
    if (message.isSelf || message.kind !== 'text') return false;
    const limits = effectiveLimits(account, this.config.timezone);
    const botName = account.nickname?.trim() || account.name;
    const extracted = extractTextForMatching(message.content, message.conversationType, limits.group.requireMention, botName);
    if (!extracted) return false;
    const parsed = parseCommand(extracted.text);
    if (!parsed) return false;
    const info = this.commandMap.get(parsed.name);
    if (!info) return false;

    let reply: string;
    if (info.privateOnly && message.conversationType !== 'private') {
      reply = `/${info.name} 仅支持在私聊中使用。`;
    } else {
      try {
        reply = this.handlers[info.name]({ account, message, args: parsed.args });
      } catch (error) {
        const messageText = error instanceof AppError ? error.message : '请稍后重试';
        this.events.emit('command', {
          action: 'failed',
          accountId: account.id,
          wxid: message.senderId,
          command: info.name,
          code: error instanceof AppError ? error.code : 'internal_error',
        });
        reply = `/${info.name} 执行失败：${messageText}`;
      }
    }
    if (reply && reply.trim()) this.enqueueReply(account, message, info.name, reply.trim());
    this.events.emit('command', {
      action: 'handled',
      accountId: account.id,
      wxid: message.senderId,
      command: info.name,
      conversationType: message.conversationType,
    });
    return true;
  }

  private enqueueReply(account: Account, message: Message, command: string, content: string): void {
    try {
      this.outbox.enqueue({
        accountId: account.id,
        conversationId: message.conversationId,
        content,
        source: 'rule',
        priority: 10,
        notBefore: this.clock.now(),
        humanDelay: true,
        meta: { command, replyToMessageId: message.id },
      });
    } catch (error) {
      if (error instanceof AppError) {
        this.events.emit('command', {
          action: 'enqueue_failed',
          accountId: account.id,
          wxid: message.senderId,
          command,
          code: error.code,
          message: error.message,
        });
        return;
      }
      throw error;
    }
  }

  private formatTime(ms: number | null): string {
    if (ms == null) return '（无）';
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone: this.config.timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(ms));
    } catch {
      return new Date(ms).toISOString();
    }
  }

  private helpText(): string {
    return [
      '可用命令（前缀 /）：',
      ...COMMANDS.map((command) => `${command.usage} — ${command.description}${command.privateOnly ? '（仅私聊）' : ''}`),
      '群聊中请先 @机器人 再输入命令；画像/记忆类命令仅支持私聊。',
    ].join('\n');
  }

  private whoami(ctx: CommandContext): string {
    const { account, message } = ctx;
    let nickname = message.senderName;
    try {
      nickname = this.users.getProfile(account.id, message.senderId).nickname || nickname;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
    return `wxid：${message.senderId}\n昵称：${nickname || '（未设置）'}`;
  }

  private profile(ctx: CommandContext): string {
    const { account, message } = ctx;
    const profile = this.users.getProfile(account.id, message.senderId);
    const attrs = Object.entries(profile.profile);
    const attrText = attrs.length
      ? attrs.slice(0, 8).map(([key, value]) => `${key}=${preview(typeof value === 'string' ? value : JSON.stringify(value), 60)}`).join('；')
      : '（未设置）';
    return [
      '你的用户画像',
      `wxid：${profile.wxid}`,
      `昵称：${profile.nickname || message.senderName || '（未设置）'}`,
      `消息数：${profile.messageCount}`,
      `首次出现：${this.formatTime(profile.firstSeenAt)}`,
      `最近消息：${this.formatTime(profile.lastMessageAt ?? profile.lastSeenAt)}`,
      `备注：${profile.note || '（未设置）'}`,
      `标签：${profile.tags.length ? profile.tags.join('、') : '（无）'}`,
      `画像属性：${attrText}`,
      `记忆：${profile.memories.length} 条（用 /memories 查看）`,
    ].join('\n');
  }

  private bio(ctx: CommandContext): string {
    if (!ctx.args) return '用法：/bio <备注内容>';
    this.users.updateProfile(ctx.account.id, ctx.message.senderId, { note: ctx.args });
    return '已更新你的个人备注。';
  }

  private remember(ctx: CommandContext): string {
    if (!ctx.args) return '用法：/remember [key=]内容';
    const kv = /^([A-Za-z0-9_.-]{1,64})\s*=\s*([\s\S]+)$/.exec(ctx.args);
    const key = kv ? kv[1].toLowerCase() : undefined;
    const content = (kv ? kv[2] : ctx.args).trim();
    if (!content) return '用法：/remember [key=]内容';
    const memory = this.users.addMemory(ctx.account.id, ctx.message.senderId, { key, content, source: 'command' });
    return `${memory.key ? `已记住（${memory.key}）` : '已记住'}：${preview(memory.content, 100)}`;
  }

  private memories(ctx: CommandContext): string {
    const memories = this.users.listMemories(ctx.account.id, ctx.message.senderId, { limit: 10 });
    if (memories.length === 0) return '你还没有保存任何记忆。用 /remember 内容 记录第一条（仅私聊）。';
    return [
      '你的记忆（最近 10 条）：',
      ...memories.map((memory) => `- ${memory.id}${memory.key ? ` [${memory.key}]` : ''}：${preview(memory.content, 100)}`),
      '用 /forget <记忆ID或key> 删除一条。',
    ].join('\n');
  }

  private forget(ctx: CommandContext): string {
    if (!ctx.args) return '用法：/forget <记忆ID或key>';
    const deleted = this.users.deleteMemory(ctx.account.id, ctx.message.senderId, ctx.args);
    return deleted ? `已忘记：${ctx.args}` : `没有找到对应的记忆：${ctx.args}`;
  }
}
