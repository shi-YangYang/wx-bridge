/**
 * 提取文本中的链接并做稳定归一化（协议/主机大小写、尾部标点、根路径斜杠不影响比较）。
 * 用于「同一链接换文案群发」的静态守卫，避免通过改写文案绕过相同内容群发限制。
 */
export function extractNormalizedUrls(text: string): string[] {
  const matches = String(text ?? '').match(/(?:https?:\/\/|www\.)[^\s<>"'，。！？；、）】》]+/gi) ?? [];
  const result = new Set<string>();
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,;:!?)\]}]+$/g, '');
    if (!trimmed) continue;
    try {
      const url = new URL(/^www\./i.test(trimmed) ? `https://${trimmed}` : trimmed);
      const pathname = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/g, '');
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      result.add(`${host}${pathname}${url.search}`);
    } catch {
      // 无法解析的链接按原文去掉尾标点比较
      result.add(trimmed.toLowerCase());
    }
  }
  return [...result];
}
