/**
 * 极简 JSON HTTP 客户端（Node 24 fetch）。错误保留 HTTP 状态与服务端 message。
 */
export async function httpJson(url, options = {}) {
  // 默认拒绝重定向：避免携带管理令牌的请求被 302 转发到其它地址；需要时由调用方显式覆盖。
  const { method = 'GET', token, body, headers = {}, timeoutMs = 8000, redirect = 'error' } = options;
  const requestHeaders = { accept: 'application/json', ...headers };
  if (token) requestHeaders.authorization = `Bearer ${token}`;
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const wrapped = new Error(`无法连接 ${url}：${error.message}`);
    wrapped.code = 'ECONNECT';
    throw wrapped;
  }
  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!response.ok) {
    const message = json?.error?.message || json?.message || text.slice(0, 200) || `HTTP ${response.status}`;
    const error = new Error(message);
    error.status = response.status;
    error.body = json;
    throw error;
  }
  return { status: response.status, json, text };
}
