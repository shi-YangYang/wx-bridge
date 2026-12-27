export type AccountStatus = 'online' | 'offline' | 'paused' | 'risk_paused';
export type GovernorProfile = 'cautious' | 'balanced' | 'custom';
export type AdapterType = 'mock' | 'sidecar';

export interface GovernorLimits {
  global: { perMinute: number; perHour: number; perDay: number; minGapMs: number; jitterMs: number };
  private: { perHour: number; perDay: number; minIntervalMs: number; replyMinIntervalMs: number };
  group: { perHour: number; perDay: number; minIntervalMs: number; replyMinIntervalMs: number; requireMention: boolean };
  proactive: { perDay: number };
  window: { replyWindowMs: number; replyTtlMs: number; quietStart: string; quietEnd: string; timezone: string };
  warmup: { days: number; curve: number[] };
  content: { maxChars: number; duplicateWindowMs: number; broadcastWindowMs: number; broadcastDistinctConversations: number };
  retry: { maxAttempts: number; backoffMs: number };
  pause: { baseMs: number; factor: number; maxMs: number; resetAfterMs: number };
  pacing: { typingBaseMs: number; typingPerCharMs: number; typingMinMs: number; typingMaxMs: number };
}

export interface WarmupInfo {
  active: boolean;
  day: number;
  days: number;
  factor: number;
}

export interface UsageSnapshot {
  minute: number;
  hour: number;
  day: number;
  proactiveDay: number;
  caps: { minute: number; hour: number; day: number; proactiveDay: number };
}

export interface ProtectionSettings {
  quietHours: { enabled: boolean; start: string; end: string };
  duplicateGuard: { enabled: boolean; windowMinutes: number };
  broadcastGuard: { enabled: boolean; conversations: number; windowMinutes: number };
  requireMention: boolean;
}

export interface ProtectionSettingsResponse {
  protections: ProtectionSettings;
  defaults: ProtectionSettings;
}

export interface Governor {
  profile: GovernorProfile;
  limits: GovernorLimits;
  warmup: WarmupInfo;
  usage: UsageSnapshot;
}

export interface Account {
  id: string;
  name: string;
  adapter: AdapterType;
  adapterConfig: { baseUrl?: string; apiKey?: string };
  enabled: boolean;
  status: AccountStatus;
  wxid: string | null;
  nickname: string | null;
  profile: GovernorProfile;
  limits: GovernorLimits | null;
  warmupStartedAt: number | null;
  riskStrikes: number;
  riskReason: string | null;
  riskUntil: number | null;
  lastRiskAt: number | null;
  paceUntil: number;
  createdAt: number;
  updatedAt: number;
}

export interface AccountView extends Account {
  connected: boolean;
}

export type MessageKind = 'text' | 'image' | 'file' | 'voice' | 'video' | 'sticker' | 'chat_history' | 'link' | 'system' | 'other';
export type MessageRole = 'user' | 'agent' | 'system';

export interface Message {
  id: string;
  accountId: string;
  conversationId: string;
  conversationName: string | null;
  conversationType: 'private' | 'group';
  senderId: string;
  senderName: string | null;
  direction: 'in' | 'out';
  kind: MessageKind;
  content: string;
  mediaPath: string | null;
  externalId: string | null;
  isSelf: boolean;
  role: MessageRole;
  meta: Record<string, unknown>;
  createdAt: number;
}

export interface ConversationSummary {
  conversationId: string;
  name: string;
  conversationType: 'private' | 'group';
  lastMessage: Message;
  lastAt: number;
  memberCount: number | null;
}

export type RuleMatchType = 'exact' | 'contains' | 'prefix' | 'regex' | 'any';
export type RuleScope = 'all' | 'private' | 'group';

export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  matchType: RuleMatchType;
  pattern: string;
  scope: RuleScope;
  scopeIds: string[];
  replyText: string;
  cooldownSec: number;
  maxPerDay: number;
  oncePerConversation: boolean;
  createdAt: number;
  updatedAt: number;
}

export type RuleInput = Omit<Rule, 'id' | 'createdAt' | 'updatedAt'>;

export type OutboxStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled' | 'expired' | 'blocked';
export type OutboxSource = 'rule' | 'api' | 'dashboard' | 'system';

export interface OutboxItem {
  id: string;
  accountId: string;
  conversationId: string;
  kind: 'text' | 'sticker' | 'image' | 'file' | 'voice' | 'video';
  content: string;
  mediaPath: string | null;
  source: OutboxSource;
  priority: number;
  status: OutboxStatus;
  decision: string | null;
  reason: string | null;
  notBefore: number;
  nextAttemptAt: number;
  attempts: number;
  lastError: string | null;
  messageId: string | null;
  idempotencyKey: string | null;
  meta: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
}

export interface AgentProviderInfo {
  name: string;
  model: string;
  baseUrl: string | null;
}

export interface AgentToolInfo {
  name: string;
  description: string;
  source: 'dsh-sdk' | 'wx-bridge';
  parameters: Record<string, unknown>;
}

export interface StickerInfo {
  id: string;
  caption?: string;
  pack?: string;
}

export interface AgentToolsResponse {
  enabled: boolean;
  configured: boolean;
  autoReply: boolean;
  provider: AgentProviderInfo;
  tools: AgentToolInfo[];
}

export interface AgentSettingsResponse {
  autoReply: boolean;
  systemPrompt: string;
  temperature: number;
  maxSteps: number;
  historyLimit: number;
  model: string;
  reasoningEffort: string;
  maxTokens: number;
  enabledTools: string[];
  available: boolean;
  configured: boolean;
  provider: AgentProviderInfo;
}

export interface AgentModelInfo {
  id: string;
  name: string;
  contextLength?: number;
  reasoning: boolean;
  reasoningEfforts: string[];
  defaultReasoningEffort: string;
}

export interface AgentApiProfile {
  id: string;
  name: string;
  baseUrl: string;
  keyPreview: string;
  isOpenRouter: boolean;
  presetId: string | null;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AgentApiKeysResponse {
  profiles: AgentApiProfile[];
  activeId: string | null;
  envFallback: {
    configured: boolean;
    provider: string;
    model: string;
    baseUrl: string | null;
    keyPreview: string;
  };
  cachedModels: AgentModelInfo[];
  modelsFetchedAt: number | null;
  savedProfileId?: string;
}

export interface ApiConnectionResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  message: string;
}

export type ConversationReplyMode = 'inherit' | 'on' | 'off';

export interface ConversationReplySetting {
  conversationId: string;
  name: string;
  conversationType: 'private' | 'group';
  lastAt: number;
  mode: ConversationReplyMode;
  effective: boolean;
}

export interface ConversationReplySettings {
  globalAutoReply: boolean;
  items: ConversationReplySetting[];
}

export interface AgentSession {
  id: string;
  accountId: string;
  conversationId: string;
  conversationType: 'private' | 'group';
  messageCount: number;
  lastMessageAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgentToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls: AgentToolCall[];
  toolCallId: string | null;
  name: string | null;
  createdAt: number;
}

export interface AgentChatResult {
  runId: string;
  sessionId: string;
  reply: string;
  steps: number;
  toolCalls: Array<{ name: string; ok: boolean; output: string }>;
  outboxId?: string;
  deliveryError?: string;
}

export interface AgentRun {
  id: string;
  sessionId: string;
  accountId: string;
  conversationId: string;
  conversationType: 'private' | 'group';
  senderId: string;
  senderName: string | null;
  input: string;
  deliver: boolean;
  messageId: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed';
  reply: string | null;
  error: string | null;
  outboxId: string | null;
  deliveryError: string | null;
  steps: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface Webhook {
  id: string;
  url: string;
  secret: string;
  events: string[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  event: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
  nextAttemptAt: number | null;
  payload: unknown;
}

export interface RiskEvent {
  id: string;
  accountId: string;
  type: string;
  level: 'info' | 'warning' | 'critical';
  message: string | null;
  meta: Record<string, unknown>;
  createdAt: number;
}

export interface SeriesPoint {
  bucket: number;
  start: number;
  label?: string;
  inbound: number;
  outbound: number;
}

export interface AccountOverview {
  account: Account;
  connected: boolean;
  governor: Governor;
  stats: {
    pending: number;
    todaySent: number;
    todayInbound: number;
    conversations: number;
    guardBlocked24h: number;
    expired24h: number;
    failed24h: number;
  };
  statusCounts: Record<OutboxStatus, number>;
  series: SeriesPoint[];
  recentMessages: Message[];
  recentRiskEvents: RiskEvent[];
}

export interface OverviewAccount {
  id: string;
  name: string;
  adapter: AdapterType;
  status: AccountStatus;
  enabled: boolean;
  profile: GovernorProfile;
  wxid: string | null;
  nickname: string | null;
  pending: number;
  riskStrikes: number;
  riskUntil: number | null;
  todaySent: number;
  todayInbound: number;
  connected: boolean;
}

export interface Overview {
  generatedAt: number;
  timezone: string;
  version: string;
  features: { mock: boolean; devRoutes: boolean };
  accounts: OverviewAccount[];
  totals: { accounts: number; online: number; paused: number; pending: number; todaySent: number; todayInbound: number };
}
