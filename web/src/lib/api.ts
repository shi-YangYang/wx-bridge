export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, status: number, code: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
}

interface RawErrorFields {
  code: string;
  message: string;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** 递归拆开嵌套 JSON/daemon 前缀，避免把整段错误对象直接显示在界面上。 */
function normalizeErrorFields(rawMessage: unknown, rawCode: unknown): RawErrorFields {
  let code = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : 'http_error';
  let message = typeof rawMessage === 'string'
    ? rawMessage
    : rawMessage && typeof rawMessage === 'object'
      ? JSON.stringify(rawMessage)
      : '';
  for (let depth = 0; depth < 4; depth += 1) {
    const trimmed = message.trim();
    const prefixed = /^daemon request failed \([^)]*\):\s*/i.exec(trimmed);
    if (prefixed) {
      message = trimmed.slice(prefixed[0].length);
      continue;
    }
    if (!trimmed.startsWith('{')) break;
    const parsed = parseObject(trimmed);
    const inner = parsed?.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
      ? parsed.error as Record<string, unknown>
      : null;
    if (!inner) break;
    const innerCode = typeof inner.code === 'string' && inner.code.trim() ? inner.code.trim() : '';
    if ((code === 'http_error' || code === 'unknown') && innerCode) code = innerCode;
    const next = typeof inner.message === 'string' && inner.message.trim() ? inner.message.trim() : '';
    if (!next || next === trimmed) {
      // 错误对象只有 code、没有 message 时不能把原始 JSON 留在 message 里。
      message = innerCode || code;
      break;
    }
    message = next;
  }
  const cleaned = message.trim();
  const prefix = /^daemon request failed \([^)]*\):\s*(.+)$/s.exec(cleaned);
  const normalized = prefix && prefix[1].trim() ? prefix[1].trim() : cleaned;
  const browserNetworkError = /^(failed to fetch|load failed|fetch failed|networkerror when attempting to fetch resource\.?|network request failed|the network connection was lost\.?)$/i.test(normalized);
  return { code, message: browserNetworkError ? '无法连接 wx-bridge 服务，请确认服务已启动' : normalized };
}

const FRIENDLY_ERROR_BY_CODE: Record<string, string> = {
  article_link_required: '这条分享不含可读取的公众号文章，请直接打开原链接',
  network_error: '无法连接 wx-bridge 服务，请确认服务已启动',
  rate_limited: '操作过于频繁，请稍后再试',
  risk: '触发安全保护，请稍后再试',
  offline: '当前连接已离线，请稍后重试',
  timeout: '操作超时，请稍后重试',
  not_authenticated: '登录状态已失效，请重新登录',
  not_found: '请求的对象不存在或已被移除',
  unsupported: '当前操作暂不支持',
  invalid: '请求参数不正确',
  unknown: '服务暂时无法完成该操作，请稍后重试',
};

/** 将后端/daemon 错误统一成可读中文；未知错误保留经过清洗的消息。 */
export function cleanErrorMessage(rawMessage: unknown, rawCode?: unknown, status?: number): string {
  const fields = normalizeErrorFields(rawMessage, rawCode);
  const mapped = FRIENDLY_ERROR_BY_CODE[fields.code];
  if (mapped && (fields.code === 'article_link_required' || !fields.message || fields.message === fields.code || /^(unknown|invalid|error)$/i.test(fields.message))) {
    return mapped;
  }
  if (!fields.message || /^[a-z0-9_:-]+$/i.test(fields.message)) {
    return status ? `请求失败（HTTP ${status}）` : '操作失败，请稍后重试';
  }
  return fields.message;
}

/** 统一的 JSON API 客户端：同源 Cookie 会话；401 时通知应用回到登录页。 */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET',
      credentials: 'same-origin',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiError('无法连接 wx-bridge 服务，请确认服务已启动', 0, 'network_error');
  }
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const errorBody = (data as { error?: { message?: unknown; code?: unknown; details?: unknown }; message?: unknown } | null);
    const nestedError = errorBody?.error;
    const rawMessage = nestedError?.message ?? errorBody?.message ?? `请求失败（HTTP ${response.status}）`;
    const rawCode = nestedError?.code ?? 'http_error';
    const normalized = normalizeErrorFields(rawMessage, rawCode);
    const error = new ApiError(
      cleanErrorMessage(normalized.message, normalized.code, response.status),
      response.status,
      normalized.code,
      nestedError?.details,
    );
    if (response.status === 401 && !path.startsWith('/api/auth/')) {
      window.dispatchEvent(new CustomEvent('wxbridge:unauthorized'));
    }
    throw error;
  }
  return data as T;
}

/** 处理非 api() 的二进制/文件响应失败：同样读取 JSON 错误并归一化。 */
export async function responseErrorMessage(response: Response): Promise<string> {
  let data: unknown = null;
  try {
    const text = await response.text();
    if (text) data = parseObject(text) ?? null;
  } catch {
    data = null;
  }
  const body = data as { error?: { message?: unknown; code?: unknown }; message?: unknown } | null;
  const rawMessage = body?.error?.message ?? body?.message ?? `请求失败（HTTP ${response.status}）`;
  const rawCode = body?.error?.code ?? 'http_error';
  return cleanErrorMessage(rawMessage, rawCode, response.status);
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return cleanErrorMessage(error.message);
  if (typeof error === 'string') return cleanErrorMessage(error);
  if (error && typeof error === 'object') return cleanErrorMessage(error);
  return '操作失败，请稍后重试';
}
