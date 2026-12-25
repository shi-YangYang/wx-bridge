import type { Account, ConversationType } from '../domain/types.js';

export type JsonObject = Record<string, unknown>;

export interface AgentToolContext {
  account: Account;
  accountId: string;
  conversationId: string;
  conversationType: ConversationType;
  senderId: string;
  senderName?: string | null;
  runId: string;
  sessionId: string;
  messageId?: string | null;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: JsonObject;
  source: 'dsh-sdk' | 'wx-bridge';
  execute(args: JsonObject, context: AgentToolContext): Promise<string>;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | LlmContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface LlmCompletion {
  content: string | null;
  toolCalls: ToolCall[];
}

export interface ProviderToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: JsonObject;
  };
}

export function toolArgString(args: JsonObject, key: string, required = true): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) throw new Error(`缺少参数 ${key}`);
    return undefined;
  }
  if (typeof value !== 'string') throw new Error(`参数 ${key} 必须是字符串`);
  return value;
}

export function toolArgNumber(args: JsonObject, key: string, fallback?: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`参数 ${key} 必须是数字`);
  return value;
}

export function toolArgBoolean(args: JsonObject, key: string, fallback = false): boolean {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`参数 ${key} 必须是布尔值`);
  return value;
}

export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[已截断，共 ${text.length} 字符]`;
}
