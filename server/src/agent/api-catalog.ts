import { AppError, unprocessable } from '../domain/errors.js';

/** 内置订阅预设的服务端请求头；占位符在真实模型调用时由 provider 按会话替换。 */
export const API_PRESET_HEADERS: Record<string, Record<string, string>> = {
  'opencode-go': {
    'User-Agent': 'opencode/1.18.29',
    'x-opencode-client': 'dsh',
    'x-opencode-session': '{sessionId}',
    'x-opencode-request': '{requestId}',
  },
};

export function normalizePresetId(raw: string | undefined | null): string | undefined {
  const value = String(raw ?? '').trim();
  if (!value) return undefined;
  return /^[a-z0-9][a-z0-9-]{0,59}$/.test(value) ? value : undefined;
}

/** 返回未替换占位符的模板，供真实对话在每次请求时填入当前 sessionId/requestId。 */
export function presetHeaderTemplates(presetId: string | undefined | null): Record<string, string> | undefined {
  const preset = normalizePresetId(presetId);
  const source = preset ? API_PRESET_HEADERS[preset] : undefined;
  if (!source) return undefined;
  return { ...source };
}

export function presetHeaders(presetId: string | undefined | null, sessionId = 'api-catalog', requestId = 'api-catalog'): Record<string, string> | undefined {
  const source = presetHeaderTemplates(presetId);
  if (!source) return undefined;
  return Object.fromEntries(Object.entries(source).map(([name, value]) => [
    name,
    value.replaceAll('{sessionId}', sessionId).replaceAll('{requestId}', requestId),
  ]));
}

export interface AgentModelInfo {
  id: string;
  name: string;
  contextLength?: number;
  reasoning: boolean;
  reasoningEfforts: string[];
  defaultReasoningEffort: string;
}

export interface ApiConnectionResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  message: string;
  modelCount?: number;
}

export function normalizeApiBaseUrl(raw: string): string {
  const value = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!value) throw unprocessable('invalid', '请填写 API 地址');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw unprocessable('invalid', 'API 地址必须是合法的 http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw unprocessable('invalid', 'API 地址仅支持 http/https');
  if (url.username || url.password) throw unprocessable('invalid', 'API 地址不能包含账号密码');
  return value;
}

export function isOpenRouterBase(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase().includes('openrouter.ai');
  } catch {
    return false;
  }
}

export function maskApiKey(key: string): string {
  const value = String(key ?? '');
  if (!value) return '';
  if (value.length <= 8) return '••••••••';
  return `${value.slice(0, 3)}••••••${value.slice(-4)}`;
}

function upstreamMessage(data: unknown, text: string, status: number): string {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    const err = record.error;
    if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
      return (err as { message: string }).message.slice(0, 300);
    }
    if (typeof record.message === 'string') return record.message.slice(0, 300);
  }
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (trimmed && !/^<\s*(!doctype|html)/i.test(trimmed)) return trimmed.slice(0, 300);
  return `上游返回 HTTP ${status}`;
}

async function requestUpstream(url: string, apiKey: string, presetId?: string | null, timeoutMs = 15_000): Promise<{ status: number; data: unknown; text: string; latencyMs: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        ...(presetHeaders(presetId) ?? {}),
        accept: 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: controller.signal,
    });
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: response.status, data, text, latencyMs: Date.now() - started };
  } catch (error) {
    const aborted = (error as Error).name === 'AbortError';
    throw unprocessable('upstream_unreachable', aborted ? '连接超时，请检查 API 地址或网络' : `连接失败：${(error as Error).message.slice(0, 160)}`);
  } finally {
    clearTimeout(timer);
  }
}

function extractModelList(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && Array.isArray((data as { data?: unknown }).data)) return (data as { data: unknown[] }).data;
  if (data && typeof data === 'object' && Array.isArray((data as { models?: unknown }).models)) return (data as { models: unknown[] }).models;
  return [];
}

/** 解析 OpenAI-compatible /models；OpenRouter 的 reasoning.supported_efforts 会随模型隐式返回。 */
export function parseModelsPayload(data: unknown): AgentModelInfo[] {
  const result: AgentModelInfo[] = [];
  const seen = new Set<string>();
  for (const raw of extractModelList(data)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const params = Array.isArray(item.supported_parameters) ? item.supported_parameters.map(String) : [];
    const reasoningRaw = item.reasoning && typeof item.reasoning === 'object' ? item.reasoning as Record<string, unknown> : null;
    // OpenCode Go/Zen：capabilities.reasoning = { supported, effort: ['low','high','max'] }
    const capabilities = item.capabilities && typeof item.capabilities === 'object' ? item.capabilities as Record<string, unknown> : null;
    const capabilityReasoning = capabilities?.reasoning && typeof capabilities.reasoning === 'object'
      ? capabilities.reasoning as Record<string, unknown>
      : null;
    const capabilityEfforts = capabilityReasoning && Array.isArray(capabilityReasoning.effort)
      ? capabilityReasoning.effort.map((value) => String(value).trim()).filter(Boolean)
      : [];
    const rawEfforts = reasoningRaw && Array.isArray(reasoningRaw.supported_efforts)
      ? reasoningRaw.supported_efforts.map((value) => String(value).trim()).filter(Boolean)
      : reasoningRaw && Array.isArray(reasoningRaw.efforts)
        ? reasoningRaw.efforts.map((value) => String(value).trim()).filter(Boolean)
        : capabilityEfforts;
    const reasoning = Boolean(reasoningRaw)
      || capabilityReasoning?.supported === true
      || rawEfforts.length > 0
      || params.includes('reasoning')
      || params.includes('reasoning_effort')
      || params.includes('include_reasoning')
      || item.supports_reasoning === true;
    const reasoningEfforts = rawEfforts.length > 0 ? rawEfforts : (reasoning ? ['low', 'medium', 'high'] : []);
    const rawDefaultEffort = (reasoningRaw && typeof reasoningRaw.default_effort === 'string' ? reasoningRaw.default_effort.trim() : '')
      || (capabilityReasoning && typeof capabilityReasoning.default_effort === 'string' ? capabilityReasoning.default_effort.trim() : '');
    const defaultEffort = rawDefaultEffort
      || (reasoningEfforts.includes('medium') ? 'medium' : reasoningEfforts.includes('high') ? 'high' : reasoningEfforts[0] || '');
    const limit = item.limit && typeof item.limit === 'object' ? item.limit as Record<string, unknown> : null;
    const contextLengthRaw = Number(item.context_length ?? item.contextLength ?? limit?.context);
    result.push({
      id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id,
      ...(Number.isFinite(contextLengthRaw) && contextLengthRaw > 0 ? { contextLength: Math.round(contextLengthRaw) } : {}),
      reasoning,
      reasoningEfforts,
      defaultReasoningEffort: defaultEffort,
    });
  }
  return result;
}

export async function testApiConnection(baseUrlRaw: string, apiKey: string, presetId?: string | null): Promise<ApiConnectionResult> {
  const baseUrl = normalizeApiBaseUrl(baseUrlRaw);
  if (!apiKey.trim()) return { ok: false, status: 0, latencyMs: 0, message: '请填写 API Key' };
  const openrouter = isOpenRouterBase(baseUrl);
  let keyLatencyMs = 0;
  try {
    if (openrouter) {
      const keyResult = await requestUpstream(`${baseUrl}/key`, apiKey, presetId);
      if (keyResult.status < 200 || keyResult.status >= 300) {
        return { ok: false, status: keyResult.status, latencyMs: keyResult.latencyMs, message: upstreamMessage(keyResult.data, keyResult.text, keyResult.status) };
      }
      keyLatencyMs = keyResult.latencyMs;
    }
    const result = await requestUpstream(`${baseUrl}/models`, apiKey, presetId);
    const latencyMs = keyLatencyMs + result.latencyMs;
    if (result.status < 200 || result.status >= 300) {
      return { ok: false, status: result.status, latencyMs, message: upstreamMessage(result.data, result.text, result.status) };
    }
    const models = parseModelsPayload(result.data);
    if (models.length === 0) {
      return { ok: false, status: result.status, latencyMs, message: '接口可访问，但没有返回可用的模型列表' };
    }
    return {
      ok: true,
      status: result.status,
      latencyMs,
      message: openrouter ? `连接成功，API Key 有效，可用模型 ${models.length} 个` : `连接成功，可用模型 ${models.length} 个`,
      modelCount: models.length,
    };
  } catch (error) {
    if (error instanceof AppError) return { ok: false, status: 0, latencyMs: 0, message: error.message };
    return { ok: false, status: 0, latencyMs: 0, message: '连接失败，请检查 API 地址或网络' };
  }
}

export async function fetchProviderModels(baseUrlRaw: string, apiKey: string, presetId?: string | null): Promise<AgentModelInfo[]> {
  const baseUrl = normalizeApiBaseUrl(baseUrlRaw);
  const result = await requestUpstream(`${baseUrl}/models`, apiKey, presetId);
  if (result.status < 200 || result.status >= 300) {
    throw unprocessable('upstream_error', upstreamMessage(result.data, result.text, result.status));
  }
  const models = parseModelsPayload(result.data);
  if (models.length === 0) throw unprocessable('empty_models', '上游没有返回可用模型');
  return models;
}
