import type { AccountStatus, Message, OutboxSource, OutboxStatus, RuleMatchType, RuleScope } from './types';

/** 消息是否为本账号发出：规范方向或发送者身份任一命中（兼容旧缓存）。 */
export function isOutgoingMessage(message: Pick<Message, 'direction' | 'isSelf'>): boolean {
  return message.direction === 'out' || message.isSelf;
}

export const ADAPTER_LABEL: Record<string, string> = {
  'native-api': 'Native Worker（核心内嵌）',
  mock: '本地模拟',
};

export const STATUS_META: Record<AccountStatus, { label: string; badge: 'success' | 'neutral' | 'warning' | 'danger' | 'loading' | 'info' }> = {
  online: { label: '在线', badge: 'success' },
  offline: { label: '离线', badge: 'neutral' },
  paused: { label: '已暂停', badge: 'warning' },
  risk_paused: { label: '风控暂停', badge: 'danger' },
};

export type OutboxDisplayStatus = 'pending' | 'sent' | 'failed';

/** 对外只展示微信式三态：发送中、已发送、发送失败；内部调度细分状态仍保留在数据库。 */
export const OUTBOX_DISPLAY_META: Record<OutboxDisplayStatus, { label: string; color: string }> = {
  pending: { label: '发送中', color: 'processing' },
  sent: { label: '已发送', color: 'success' },
  failed: { label: '发送失败', color: 'error' },
};

export function outboxDisplayStatus(status: OutboxStatus): OutboxDisplayStatus {
  if (status === 'pending' || status === 'sending') return 'pending';
  if (status === 'sent') return 'sent';
  return 'failed';
}

export function outboxStatusMeta(status: OutboxStatus): { label: string; color: string } {
  return OUTBOX_DISPLAY_META[outboxDisplayStatus(status)];
}

export type FriendRequestStatus = 'pending' | 'added' | 'rejected';

/** 好友申请对外只保留三态：申请中、已添加、已拒绝；原生细分状态在这里收敛。 */
export const FRIEND_REQUEST_STATUS_META: Record<FriendRequestStatus, { label: string; color: string }> = {
  pending: { label: '申请中', color: 'orange' },
  added: { label: '已添加', color: 'green' },
  rejected: { label: '已拒绝', color: 'default' },
};

export function friendRequestStatus(item: { state?: unknown; isContact?: unknown; actionable?: unknown }): FriendRequestStatus {
  const state = String(item.state ?? '').trim().toLowerCase();
  if (['accepted', 'added', 'contact', 'friend'].includes(state)) return 'added';
  if (['rejected', 'refused', 'ignored', 'canceled', 'cancelled', 'expired', 'deleted', 'failed'].includes(state)) return 'rejected';
  if (['pending', 'waiting', 'sent', 'requested', 'applying'].includes(state)) return 'pending';
  if (item.isContact === true) return 'added';
  if (item.actionable === true) return 'pending';
  return 'rejected';
}

export function friendRequestStatusMeta(item: { state?: unknown; isContact?: unknown; actionable?: unknown }): { label: string; color: string } {
  return FRIEND_REQUEST_STATUS_META[friendRequestStatus(item)];
}

export const SOURCE_LABEL: Record<OutboxSource, string> = {
  rule: '规则',
  api: 'API',
  dashboard: '控制台',
  system: '系统',
};

export const MATCH_TYPE_LABEL: Record<RuleMatchType, string> = {
  exact: '完全匹配',
  contains: '包含关键词',
  prefix: '前缀匹配',
  regex: '正则表达式',
  any: '任意消息',
};

export const SCOPE_LABEL: Record<RuleScope, string> = {
  all: '全部会话',
  private: '仅私聊',
  group: '仅群聊',
};

/** 队列决策与原因码的中文说明（与 server 端 reason 码一一对应）。 */
export const REASON_LABEL: Record<string, string> = {
  reply: '自动回复',
  proactive: '主动消息',
  quiet_hours: '免打扰时段，延迟发送',
  global_pace: '等待全局发送节奏',
  global_minute_limit: '分钟节奏保护中',
  global_hour_limit: '小时节奏保护中',
  global_day_limit: '24 小时节奏保护中',
  conversation_hour_limit: '会话冷却中',
  conversation_day_limit: '会话今日节奏保护中',
  conversation_min_interval: '等待会话发送间隔',
  proactive_day_limit: '主动消息达到今日节奏上限',
  adapter_offline: '适配器离线，等待重连',
  account_paused: '账号已暂停',
  risk_paused: '风控暂停中，等待恢复',
  reply_ttl_expired: '回复已过期，不再补发',
  quiet_hours_reply_expired: '免打扰时段内回复已过期',
  duplicate_content: '短时间重复内容',
  broadcast_pattern: '疑似跨会话群发',
  link_broadcast_pattern: '疑似同链接跨会话群发',
  proactive_disabled: '主动消息已禁用',
  account_disabled: '账号已停用',
  account_missing: '账号不存在',
  send_retry_transient: '发送失败，等待重试',
  send_retry_offline: '适配器离线，等待重试',
  send_risk_paused: '触发风控，暂停后重试',
  send_error: '发送失败',
  cancelled_by_user: '已手动取消',
  account_logged_out: '账号已登出，未发送',
  agent_run_cancelled: '任务已取消，未发送',
};

export const RISK_TYPE_LABEL: Record<string, string> = {
  risk_signal: '风控信号',
  risk_triggered: '风控熔断',
  auto_resumed: '自动恢复',
  manual_resumed: '手动恢复',
  manual_paused: '手动暂停',
  session_expired: '会话失效',
  guard_blocked: '守卫拦截',
  rate_limited: '频率限制',
  verification_required: '需要验证',
  environment_abnormal: '环境异常',
};

export function reasonLabel(reason: string | null | undefined): string {
  if (!reason) return '';
  return REASON_LABEL[reason] ?? reason;
}

export function reasonText(item: { status: OutboxStatus; reason: string | null; lastError: string | null }): string {
  if (item.status === 'failed' && item.lastError) return item.lastError;
  return reasonLabel(item.reason);
}

const pad = (n: number): string => String(n).padStart(2, '0');

export function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDateTime(ts: number, withSeconds = false): string {
  const d = new Date(ts);
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return withSeconds ? `${base}:${pad(d.getSeconds())}` : base;
}

export function formatShort(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const date = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return sameYear ? date : `${d.getFullYear()}-${date}`;
}

export function formatRelative(ts: number, now = Date.now()): string {
  const diff = now - ts;
  if (diff < 0) return formatShort(ts);
  if (diff < 45_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return formatShort(ts);
}

export function formatInterval(ms: number): string {
  if (ms <= 0) return '无间隔';
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${Number.isInteger(sec) ? sec : sec.toFixed(1)} 秒`;
  const min = sec / 60;
  if (min < 60) return `${Number.isInteger(min) ? min : min.toFixed(1)} 分钟`;
  const hrs = min / 60;
  return `${Number.isInteger(hrs) ? hrs : hrs.toFixed(1)} 小时`;
}

export function formatCountdown(ms: number): string {
  if (ms <= 0) return '即将恢复';
  const totalMin = Math.ceil(ms / 60_000);
  if (totalMin < 60) return `${totalMin} 分钟`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
}

/** 稳定地把会话标识映射到一组柔和的头像底色。 */
const AVATAR_COLORS = ['#4F46E5', '#2563EB', '#0EA5E9', '#8B5CF6', '#EC4899', '#0D9488', '#64748B', '#F97316'];

export function avatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

export function initialOf(name: string): string {
  const trimmed = name.trim();
  return trimmed ? [...trimmed][0].toUpperCase() : '?';
}

export function truncate(text: string, max = 80): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text;
}

/** 只允许 http(s) 外链进入新标签页，拒绝 javascript:/data: 等危险协议。 */
export function safeHttpUrl(raw: unknown): string | null {
  const value = String(raw ?? '').trim();
  if (!value || value.length > 4096) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function linkHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}
