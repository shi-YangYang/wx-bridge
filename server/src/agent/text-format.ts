import { AppError } from '../domain/errors.js';
import type { Account, OutboxSource } from '../domain/types.js';
import type { OutboxService } from '../services/outbox.js';

/**
 * 把 Markdown 回复整理成微信可读的纯文本：
 * 去掉代码围栏/行内代码/加粗斜体/标题/引用标记，把链接变为 “文本（URL）”，列表转为项目符号。
 * 代码内容本身保留。
 */
export function formatWechatMarkdown(input: string): string {
  let text = String(input ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  text = text.replace(/^```[^\n]*\n([\s\S]*?)^```\s*$/gm, (_match, code: string) => code.replace(/\n+$/, '').trim());
  text = text.replace(/```/g, '');
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, alt: string, url: string) => `[图片${alt ? `：${alt}` : ''}] ${url}`);
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, label: string, url: string) => (label.trim() === url ? label : `${label}（${url}）`));
  text = text.replace(/^#{1,6}\s+/gm, '');
  text = text.replace(/^>\s?/gm, '');
  text = text.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1');
  text = text.replace(/~~([^~\n]+)~~/g, '$1');
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?;:，。！？；：])/g, '$1$2');
  text = text.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?;:，。！？；：])/g, '$1$2');
  text = text.replace(/^\s*[-*+]\s+/gm, '• ');
  // 简单去掉 Markdown 表格分隔行与首尾竖线
  text = text.replace(/^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/gm, '');
  text = text.replace(/^\|(.+)\|\s*$/gm, (_match, row: string) => row.split('|').map((cell) => cell.trim()).join('  '));
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 按 Unicode 码点切分文本，优先在段落/换行/句末/空格处断开，避免截断代理对。 */
export function splitWechatText(input: string, maxChars: number, maxParts = 4): string[] {
  const limit = Math.min(4000, Math.max(100, Math.floor(maxChars)));
  const chars = [...String(input ?? '').trim()];
  if (chars.length === 0) return [];
  if (chars.length <= limit) return [chars.join('')];
  const parts: string[] = [];
  let start = 0;
  while (start < chars.length && parts.length < Math.max(1, maxParts)) {
    let end = Math.min(chars.length, start + limit);
    if (end < chars.length) {
      const minEnd = start + Math.floor(limit * 0.45);
      let cut = -1;
      // 段落/换行优先
      for (let i = end; i > minEnd; i -= 1) {
        if (chars[i - 1] === '\n') {
          cut = i;
          if (i >= 2 && chars[i - 2] === '\n') break;
        }
      }
      if (cut < 0) {
        for (let i = end; i > minEnd; i -= 1) {
          if ('。！？；.!?;'.includes(chars[i - 1])) {
            cut = i;
            break;
          }
        }
      }
      if (cut < 0) {
        for (let i = end; i > start + Math.floor(limit * 0.6); i -= 1) {
          if (chars[i - 1] === ' ') {
            cut = i;
            break;
          }
        }
      }
      if (cut < 0) cut = end;
      end = cut;
    }
    const chunk = chars.slice(start, end).join('').trim();
    if (chunk) parts.push(chunk);
    start = end;
    while (start < chars.length && /\s/.test(chars[start])) start += 1;
  }
  if (start < chars.length && parts.length > 0) {
    const suffix = '…（内容较长，已截断）';
    const last = [...parts[parts.length - 1]];
    const keep = Math.max(1, limit - [...suffix].length);
    parts[parts.length - 1] = `${last.slice(0, keep).join('').trimEnd()}${suffix}`;
  }
  return parts;
}

export interface EnqueueWechatTextOptions {
  outbox: OutboxService;
  account: Account;
  conversationId: string;
  text: string;
  source: OutboxSource;
  maxChars: number;
  priority?: number;
  humanDelay?: boolean;
  maxParts?: number;
  meta?: Record<string, unknown>;
  sendOptions?: Record<string, unknown>;
  idempotencyKeyPrefix?: string;
}

export interface EnqueueWechatTextResult {
  formatted: string;
  outboxIds: string[];
  deliveryError?: string;
}

/** 格式化并分段入队文本；任一段被守卫/账号状态拒绝时停止后续分段并返回错误。 */
export function enqueueWechatText(options: EnqueueWechatTextOptions): EnqueueWechatTextResult {
  const formatted = formatWechatMarkdown(options.text);
  if (!formatted) return { formatted: '', outboxIds: [], deliveryError: 'empty_content' };
  const parts = splitWechatText(formatted, options.maxChars, options.maxParts ?? 4);
  const outboxIds: string[] = [];
  const basePriority = options.priority ?? 5;
  for (let index = 0; index < parts.length; index += 1) {
    try {
      const item = options.outbox.enqueue({
        accountId: options.account.id,
        conversationId: options.conversationId,
        kind: 'text',
        content: parts[index],
        source: options.source,
        priority: Math.max(1, basePriority - index),
        humanDelay: index === 0 ? Boolean(options.humanDelay) : false,
        ...(options.idempotencyKeyPrefix
          ? { idempotencyKey: index === 0 ? options.idempotencyKeyPrefix : `${options.idempotencyKeyPrefix}:${index + 1}` }
          : {}),
        meta: {
          ...(options.meta ?? {}),
          ...(index === 0 && options.sendOptions ? { sendOptions: options.sendOptions } : {}),
          format: { part: index + 1, parts: parts.length, source: 'agent-text' },
        },
      });
      outboxIds.push(item.id);
    } catch (error) {
      if (error instanceof AppError) return { formatted, outboxIds, deliveryError: error.message };
      throw error;
    }
  }
  return { formatted, outboxIds };
}
