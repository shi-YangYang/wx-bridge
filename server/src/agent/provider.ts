import type { AppConfig } from '../config.js';
import type { LlmCompletion, LlmContentPart, LlmMessage, ProviderToolSchema, ToolCall } from './types.js';

export interface LlmProvider {
  readonly name: string;
  complete(input: { messages: LlmMessage[]; tools: ProviderToolSchema[]; sessionId?: string; temperature?: number }): Promise<LlmCompletion>;
}

function contentToText(content: LlmMessage['content'] | undefined): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is Extract<LlmContentPart, { type: 'text' }> => part.type === 'text')
      .map((part) => part.text)
      .join('\n');
  }
  return '';
}

/** LLM 请求错误；retryable 标记可由 AgentService 做有限重试。 */
export class LlmProviderError extends Error {
  constructor(message: string, public readonly retryable: boolean) {
    super(message);
  }
}

function normalizeToolCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: ToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const call = item as Record<string, unknown>;
    const fn = call.function && typeof call.function === 'object' ? (call.function as Record<string, unknown>) : null;
    if (!fn || typeof fn.name !== 'string') continue;
    const args = typeof fn.arguments === 'string'
      ? fn.arguments
      : fn.arguments && typeof fn.arguments === 'object'
        ? JSON.stringify(fn.arguments)
        : '{}';
    calls.push({
      id: typeof call.id === 'string' && call.id ? call.id : `call_${calls.length + 1}`,
      type: 'function',
      function: { name: fn.name, arguments: args },
    });
  }
  return calls;
}

/** OpenAI-compatible Chat Completions provider（默认 DeepSeek API）。 */
export class OpenAiProvider implements LlmProvider {
  readonly name = 'openai';

  constructor(private readonly options: {
    baseUrl: string;
    apiKey: string;
    model: string;
    timeoutMs: number;
    headers?: Record<string, string>;
    reasoningEffort?: string;
    maxTokens?: number;
    openRouterCompatible?: boolean;
  }) {}

  async complete(input: { messages: LlmMessage[]; tools: ProviderToolSchema[]; sessionId?: string; temperature?: number }): Promise<LlmCompletion> {
    const url = this.options.baseUrl.endsWith('/chat/completions')
      ? this.options.baseUrl
      : `${this.options.baseUrl}/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      const body: Record<string, unknown> = {
        model: this.options.model,
        messages: input.messages,
        stream: false,
      };
      if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) body.temperature = input.temperature;
      if (this.options.maxTokens && this.options.maxTokens > 0) body.max_tokens = this.options.maxTokens;
      if (this.options.openRouterCompatible && this.options.reasoningEffort) {
        body.reasoning = { effort: this.options.reasoningEffort };
      }
      if (input.tools.length > 0) {
        body.tools = input.tools;
        body.tool_choice = 'auto';
      }
      const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      const extraHeaders: Record<string, string> = {};
      for (const [name, value] of Object.entries(this.options.headers ?? {})) {
        extraHeaders[name] = value
          .replaceAll('{sessionId}', input.sessionId || 'session')
          .replaceAll('{requestId}', requestId);
      }
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          'content-type': 'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const raw = await response.text();
      if (!response.ok) {
        throw new LlmProviderError(
          `LLM API HTTP ${response.status}: ${raw.slice(0, 500) || response.statusText}`,
          response.status === 429 || response.status >= 500,
        );
      }
      let data: any;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new LlmProviderError('LLM API 返回了非 JSON 响应', false);
      }
      const message = data?.choices?.[0]?.message;
      if (!message || typeof message !== 'object') throw new LlmProviderError('LLM API 响应缺少 choices[0].message', false);
      const content = typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((part: unknown) => (
              part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
                ? (part as { text: string }).text
                : ''
            )).join('')
          : null;
      return { content, toolCalls: normalizeToolCalls(message.tool_calls) };
    } catch (error) {
      if (error instanceof LlmProviderError) throw error;
      if ((error as Error).name === 'AbortError') throw new LlmProviderError(`LLM 请求超时（${this.options.timeoutMs}ms）`, true);
      // fetch 网络错误（DNS/连接重置/ECONNREFUSED 等）可以重试
      throw new LlmProviderError(`LLM 请求失败：${(error as Error).message}`, true);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * 本地确定性 provider，用于自动化测试与无密钥演示：
 * - 普通文本回显 "收到：<text>"；
 * - `CALL <tool> <json>` 触发一次工具调用；
 * - 工具结果回传后返回 "工具结果：<content>"。
 */
export class MockProvider implements LlmProvider {
  readonly name = 'mock';

  async complete(input: { messages: LlmMessage[]; tools: ProviderToolSchema[]; sessionId?: string; temperature?: number }): Promise<LlmCompletion> {
    const last = input.messages[input.messages.length - 1];
    if (last?.role === 'tool') {
      return { content: `工具结果：${contentToText(last.content).slice(0, 600)}`, toolCalls: [] };
    }
    const lastUser = [...input.messages].reverse().find((message) => message.role === 'user');
    // Mock 的 CALL 指令只看当前用户消息的第一个 text 块；历史图片上下文附加在后面的文本块中。
    const text = (Array.isArray(lastUser?.content)
      ? lastUser.content.find((part): part is Extract<LlmContentPart, { type: 'text' }> => part.type === 'text')?.text ?? ''
      : contentToText(lastUser?.content)).trim();
    const hasImage = Array.isArray(lastUser?.content) && lastUser.content.some((part) => part.type === 'image_url');
    const match = /^CALL\s+([A-Za-z0-9_]+)(?:\s+([\s\S]+))?$/.exec(text);
    if (match) {
      const name = match[1];
      let args = (match[2] ?? '{}').trim();
      if (!args.startsWith('{')) args = '{}';
      // 只在工具存在时模拟调用；否则交给 AgentService 给出工具错误结果
      return {
        content: null,
        toolCalls: [{
          id: `mock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          type: 'function',
          function: { name, arguments: args },
        }],
      };
    }
    return { content: `收到：${hasImage ? '[图片] ' : ''}${text}`, toolCalls: [] };
  }
}

export function createProvider(config: AppConfig, options: { model?: string; reasoningEffort?: string; maxTokens?: number } = {}): LlmProvider {
  if (config.agentProvider === 'mock') return new MockProvider();
  if (!config.agentApiKey) {
    // 未配置 key 时构造一个会明确报错的 provider；是否接受入站由 AgentService.isAvailable() 决定
    return {
      name: 'openai',
      async complete(): Promise<LlmCompletion> {
        throw new Error('未配置 WX_BRIDGE_AGENT_API_KEY');
      },
    };
  }
  return new OpenAiProvider({
    baseUrl: config.agentBaseUrl,
    apiKey: config.agentApiKey,
    model: options.model || config.agentModel,
    timeoutMs: config.agentTimeoutMs,
    headers: config.agentHeaders,
    reasoningEffort: options.reasoningEffort,
    maxTokens: options.maxTokens,
    openRouterCompatible: /openrouter\.ai/i.test(config.agentBaseUrl),
  });
}
