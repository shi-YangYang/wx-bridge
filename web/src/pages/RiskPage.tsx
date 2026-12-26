import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Drawer, Input, InputNumber, Popconfirm, Spin, Switch, Tooltip } from 'antd';
import { InfoCircleOutlined, SettingOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatCountdown, formatShort, RISK_TYPE_LABEL } from '@/lib/format';
import type {
  AccountOverview,
  ConversationSummary,
  OutboxItem,
  ProtectionSettings,
  ProtectionSettingsResponse,
  RiskEvent,
} from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { ActivityChart, ActivityLegend, AnimatedCount, ErrorState, LoadingBlock, NoAccountState, RiskEventList, StatusBadge } from '@/components/ui';
import { PageActions } from '@/components/PageChrome';

const BUILTIN_RULES = ['逐条串行发送', '会话独立冷却', '回复优先不补发', '风控暂停保留队列'];
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function cloneProtection(value: ProtectionSettings): ProtectionSettings {
  return {
    quietHours: { ...value.quietHours },
    duplicateGuard: { ...value.duplicateGuard },
    broadcastGuard: { ...value.broadcastGuard },
    requireMention: value.requireMention,
  };
}

export function RiskPage() {
  const { selectedId } = useAppState();
  if (!selectedId) return <NoAccountState />;
  return <RiskContent key={selectedId} accountId={selectedId} />;
}

function RiskContent({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [drawerOpen, setDrawerOpen] = useState(false);

  const overviewQuery = useQuery({
    queryKey: ['account-overview', accountId],
    queryFn: () => api<AccountOverview>(`/api/accounts/${accountId}/overview`),
    refetchInterval: 15_000,
  });
  const protectionsQuery = useQuery({
    queryKey: ['account-protections', accountId],
    queryFn: () => api<ProtectionSettingsResponse>(`/api/accounts/${accountId}/protections`),
  });
  const eventsQuery = useQuery({
    queryKey: ['risk-events', accountId],
    queryFn: () => api<{ events: RiskEvent[] }>(`/api/accounts/${accountId}/risk-events?limit=30`),
  });
  const sentQuery = useQuery({
    queryKey: ['outbox', 'sent-recent', accountId],
    queryFn: () => api<{ items: OutboxItem[] }>(`/api/outbox?accountId=${accountId}&status=sent&limit=300`),
  });
  const conversationsQuery = useQuery({
    queryKey: ['conversations', accountId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${accountId}&limit=200`),
  });

  const pauseMutation = useMutation({
    mutationFn: () => api(`/api/accounts/${accountId}/pause`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('已暂停发送，队列任务保留');
      void queryClient.invalidateQueries();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const resumeMutation = useMutation({
    mutationFn: () => api(`/api/accounts/${accountId}/resume`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('已恢复发送');
      void queryClient.invalidateQueries();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const ranking = useMemo(() => {
    const now = Date.now();
    const counts = new Map<string, { count: number; lastAt: number }>();
    for (const item of sentQuery.data?.items ?? []) {
      if (!item.sentAt || item.sentAt < now - 86_400_000) continue;
      const entry = counts.get(item.conversationId) ?? { count: 0, lastAt: 0 };
      entry.count += 1;
      entry.lastAt = Math.max(entry.lastAt, item.sentAt);
      counts.set(item.conversationId, entry);
    }
    const names = new Map((conversationsQuery.data?.conversations ?? []).map((c) => [c.conversationId, c.name]));
    return [...counts.entries()]
      .map(([conversationId, value]) => ({ conversationId, name: names.get(conversationId) ?? conversationId, ...value }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);
  }, [sentQuery.data, conversationsQuery.data]);

  if (overviewQuery.isLoading) return <LoadingBlock rows={8} />;
  if (overviewQuery.error || !overviewQuery.data) return <ErrorState error={overviewQuery.error} onRetry={() => void overviewQuery.refetch()} />;

  const { account, governor, stats, statusCounts, series } = overviewQuery.data;
  const events = eventsQuery.data?.events ?? [];
  const paused = account.status === 'paused' || account.status === 'risk_paused';
  const now = Date.now();
  const riskReasonLabel = RISK_TYPE_LABEL[account.riskReason ?? ''] ?? account.riskReason ?? '风控信号';
  const waiting = Math.max(0, Number(stats.pending ?? 0) + Number(statusCounts.sending ?? 0));
  const cooldownUntil = account.status === 'risk_paused' ? account.riskUntil : account.paceUntil;
  const cooldownText = account.status === 'risk_paused'
    ? cooldownUntil && cooldownUntil > now ? formatCountdown(cooldownUntil - now) : '等待恢复'
    : account.status === 'paused'
      ? '已暂停'
      : cooldownUntil && cooldownUntil > now ? formatCountdown(cooldownUntil - now) : '就绪';
  const maxRank = ranking.length > 0 ? ranking[0].count : 1;
  const warmup = governor.warmup;
  const protections = protectionsQuery.data?.protections;
  const configurableRows = [
    {
      key: 'quiet',
      label: '夜间免打扰',
      on: protections?.quietHours.enabled,
      value: protections ? (protections.quietHours.enabled ? `${protections.quietHours.start}–${protections.quietHours.end}` : '已关闭') : '—',
    },
    {
      key: 'duplicate',
      label: '重复内容拦截',
      on: protections?.duplicateGuard.enabled,
      value: protections ? (protections.duplicateGuard.enabled ? `${protections.duplicateGuard.windowMinutes} 分钟` : '已关闭') : '—',
    },
    {
      key: 'broadcast',
      label: '群发与链接拦截',
      on: protections?.broadcastGuard.enabled,
      value: protections ? (protections.broadcastGuard.enabled ? `${protections.broadcastGuard.conversations} 个会话 / ${protections.broadcastGuard.windowMinutes} 分钟` : '已关闭') : '—',
    },
    {
      key: 'mention',
      label: '群聊回复需 @',
      on: protections?.requireMention,
      value: protections ? (protections.requireMention ? '开启' : '关闭') : '—',
    },
  ];

  return (
    <>
      <PageActions>
        <Button icon={<SettingOutlined />} onClick={() => setDrawerOpen(true)}>保护设置</Button>
        {paused ? (
          account.status === 'risk_paused' ? (
            <Popconfirm
              title="提前恢复发送？"
              description="提前恢复不会重置连续风控次数，保留当前安全冷却等级。"
              okText="提前恢复"
              cancelText="等待自动恢复"
              onConfirm={() => resumeMutation.mutate()}
            >
              <Button type="primary" loading={resumeMutation.isPending}>恢复发送</Button>
            </Popconfirm>
          ) : (
            <Button type="primary" loading={resumeMutation.isPending} onClick={() => resumeMutation.mutate()}>恢复发送</Button>
          )
        ) : (
          <Button danger loading={pauseMutation.isPending} onClick={() => pauseMutation.mutate()}>暂停发送</Button>
        )}
      </PageActions>

      <section className="wb-ov-surface wb-risk-surface">
        <div className="wb-ov-metrics wb-risk-metrics">
          <div className="wb-ov-metric wb-risk-metric">
            <div className="wb-ov-metric-label">当前状态</div>
            <div className="wb-ov-metric-status">
              <StatusBadge status={account.status} size="md" />
            </div>
            {account.status === 'risk_paused' ? <div className="wb-risk-status-reason">{riskReasonLabel}{account.riskUntil ? ` · ${formatShort(account.riskUntil)}` : ''}</div> : null}
          </div>
          <div className="wb-ov-metric wb-risk-metric">
            <div className="wb-ov-metric-label">队列等待</div>
            <AnimatedCount value={waiting} suffix="条" />
          </div>
          <div className="wb-ov-metric wb-risk-metric">
            <div className="wb-ov-metric-label">{account.status === 'risk_paused' ? '风控恢复倒计时' : '下一发送窗口'}</div>
            <div className="wb-stat-value" style={{ fontSize: 27 }}>{cooldownText}</div>
          </div>
          <div className="wb-ov-metric wb-risk-metric">
            <div className="wb-ov-metric-label">连续风控</div>
            <AnimatedCount value={account.riskStrikes} suffix="次" />
          </div>
        </div>

        <div className="wb-ov-row wb-ov-row-top">
          <div className="wb-ov-panel">
            <div className="wb-ov-panel-head">
              <h3>24 小时发送节奏</h3>
              <ActivityLegend />
            </div>
            <div className="wb-risk-chart"><ActivityChart series={series} /></div>
            <div className="wb-risk-queue-foot">
              <span className="wb-risk-pace-chip">{warmup.active ? `新号适应期 ${warmup.day}/${warmup.days} 天` : '新号适应期已结束'}</span>
              <span>拦截 {stats.guardBlocked24h}</span>
              <span>过期 {stats.expired24h}</span>
              <span>失败 {stats.failed24h}</span>
            </div>
          </div>

          <div className="wb-ov-panel">
            <div className="wb-ov-panel-head">
              <h3>自动保护</h3>
            </div>
            <div className="wb-risk-rules">
              {configurableRows.map((rule) => (
                <div className="wb-risk-rule-row" key={rule.key}>
                  <span className={`wb-risk-dot ${rule.on ? 'on' : ''}`} aria-hidden="true" />
                  <span className="wb-risk-rule-label">{rule.label}</span>
                  <span className={`wb-risk-rule-value ${rule.on === false ? 'off' : ''}`}>{rule.value}</span>
                </div>
              ))}
              <div className="wb-risk-rules-split" />
              {BUILTIN_RULES.map((label) => (
                <div className="wb-risk-rule-row" key={label}>
                  <span className="wb-risk-dot builtin" aria-hidden="true" />
                  <span className="wb-risk-rule-label">{label}</span>
                  <span className="wb-risk-rule-builtin">内置</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="wb-ov-row wb-ov-row-bottom">
          <div className="wb-ov-panel">
            <div className="wb-ov-panel-head">
              <h3>风控事件</h3>
            </div>
            {eventsQuery.isLoading ? (
              <div className="wb-muted" style={{ fontSize: 13.5 }}>加载中…</div>
            ) : eventsQuery.error ? (
              <div className="wb-muted" style={{ fontSize: 13.5 }}>加载失败：{errorMessage(eventsQuery.error)}</div>
            ) : (
              <RiskEventList events={events} />
            )}
          </div>

          <div className="wb-ov-panel">
            <div className="wb-ov-panel-head">
              <h3>会话发送节奏</h3>
            </div>
            {ranking.length === 0 ? (
              <div className="wb-muted" style={{ fontSize: 13.5, padding: '14px 0 6px' }}>暂无发送记录</div>
            ) : (
              ranking.map((row, index) => (
                <div className="wb-risk-row" key={row.conversationId}>
                  <span className="wb-rank">{index + 1}</span>
                  <span style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={row.conversationId}>
                    {row.name}
                  </span>
                  <span className="wb-rank-bar">
                    <i style={{ width: `${Math.max(6, Math.round((row.count / maxRank) * 100))}%` }} />
                  </span>
                  <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600, minWidth: 34, textAlign: 'right' }}>{row.count}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      <ProtectionDrawer
        open={drawerOpen}
        accountId={accountId}
        data={protectionsQuery.data}
        loading={protectionsQuery.isLoading}
        error={protectionsQuery.error}
        onRetry={() => void protectionsQuery.refetch()}
        onClose={() => setDrawerOpen(false)}
      />
    </>
  );
}

function ProtectionDrawer({
  open,
  accountId,
  data,
  loading,
  error,
  onRetry,
  onClose,
}: {
  open: boolean;
  accountId: string;
  data?: ProtectionSettingsResponse;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  onClose: () => void;
}) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<ProtectionSettings | null>(null);
  const initializedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      initializedRef.current = false;
      return;
    }
    if (data && !initializedRef.current) {
      initializedRef.current = true;
      setDraft(cloneProtection(data.protections));
    }
  }, [open, data]);

  const saveMutation = useMutation({
    mutationFn: (settings: ProtectionSettings) => api<ProtectionSettingsResponse>(`/api/accounts/${accountId}/protections`, {
      method: 'PUT',
      body: settings,
    }),
    onSuccess: (next) => {
      queryClient.setQueryData<ProtectionSettingsResponse>(['account-protections', accountId], next);
      void queryClient.invalidateQueries({ queryKey: ['account-overview', accountId] });
      toast.success('保护设置已保存');
      onClose();
    },
    onError: (saveError) => toast.error(errorMessage(saveError)),
  });

  const update = (patch: (current: ProtectionSettings) => void) => {
    setDraft((current) => {
      if (!current) return current;
      const next = cloneProtection(current);
      patch(next);
      return next;
    });
  };

  const quietInvalid = Boolean(draft?.quietHours.enabled && (!TIME_RE.test(draft.quietHours.start) || !TIME_RE.test(draft.quietHours.end) || draft.quietHours.start === draft.quietHours.end));
  const disabled = saveMutation.isPending;

  return (
    <Drawer
      open={open}
      title="保护设置"
      width="min(480px, 100vw)"
      onClose={onClose}
      maskClosable={!disabled}
      destroyOnHidden={false}
      footer={
        <div className="wb-protect-footer">
          <Button type="text" disabled={!data || disabled} onClick={() => data && setDraft(cloneProtection(data.defaults))}>恢复默认</Button>
          <div className="wb-protect-footer-actions">
            <Button onClick={onClose} disabled={disabled}>取消</Button>
            <Button type="primary" loading={disabled} disabled={!draft || quietInvalid} onClick={() => draft && saveMutation.mutate(draft)}>保存</Button>
          </div>
        </div>
      }
    >
      {loading && !data ? (
        <div className="wb-protect-state"><Spin /></div>
      ) : error && !data ? (
        <div className="wb-protect-state"><ErrorState error={error} onRetry={onRetry} /></div>
      ) : draft ? (
        <div className="wb-protect-form">
          <div className="wb-protect-row">
            <div className="wb-protect-row-head">
              <div className="wb-protect-label">
                <strong>夜间免打扰</strong>
                <Tooltip title="时段内只排队，不发送消息"><InfoCircleOutlined /></Tooltip>
              </div>
              <Switch checked={draft.quietHours.enabled} disabled={disabled} aria-label="夜间免打扰" onChange={(checked) => update((next) => { next.quietHours.enabled = checked; })} />
            </div>
            {draft.quietHours.enabled ? (
              <div className="wb-protect-inline-fields">
                <Input type="time" value={draft.quietHours.start} disabled={disabled} aria-label="免打扰开始时间" onChange={(event) => update((next) => { next.quietHours.start = event.target.value; })} />
                <span>至</span>
                <Input type="time" value={draft.quietHours.end} disabled={disabled} aria-label="免打扰结束时间" onChange={(event) => update((next) => { next.quietHours.end = event.target.value; })} />
              </div>
            ) : null}
            {quietInvalid ? <div className="wb-protect-error">开始时间与结束时间不能相同</div> : null}
          </div>

          <div className="wb-protect-row">
            <div className="wb-protect-row-head">
              <div className="wb-protect-label">
                <strong>重复内容拦截</strong>
                <Tooltip title="同一会话在时间窗内不重复发送相同内容"><InfoCircleOutlined /></Tooltip>
              </div>
              <Switch checked={draft.duplicateGuard.enabled} disabled={disabled} aria-label="重复内容拦截" onChange={(checked) => update((next) => { next.duplicateGuard.enabled = checked; })} />
            </div>
            {draft.duplicateGuard.enabled ? (
              <div className="wb-protect-inline-fields">
                <span>窗口</span>
                <InputNumber value={draft.duplicateGuard.windowMinutes} min={1} max={1440} precision={0} disabled={disabled} aria-label="重复内容拦截窗口" onChange={(value) => update((next) => { if (typeof value === 'number') next.duplicateGuard.windowMinutes = Math.round(value); })} />
                <span>分钟</span>
              </div>
            ) : null}
          </div>

          <div className="wb-protect-row">
            <div className="wb-protect-row-head">
              <div className="wb-protect-label">
                <strong>群发与链接拦截</strong>
                <Tooltip title="相同内容或链接在时间窗内发往过多会话时拦截"><InfoCircleOutlined /></Tooltip>
              </div>
              <Switch checked={draft.broadcastGuard.enabled} disabled={disabled} aria-label="群发与链接拦截" onChange={(checked) => update((next) => { next.broadcastGuard.enabled = checked; })} />
            </div>
            {draft.broadcastGuard.enabled ? (
              <div className="wb-protect-inline-fields">
                <span>达到</span>
                <InputNumber value={draft.broadcastGuard.conversations} min={2} max={50} precision={0} disabled={disabled} aria-label="群发会话数阈值" onChange={(value) => update((next) => { if (typeof value === 'number') next.broadcastGuard.conversations = Math.round(value); })} />
                <span>个会话</span>
                <span className="wb-protect-sep">/</span>
                <span>窗口</span>
                <InputNumber value={draft.broadcastGuard.windowMinutes} min={1} max={1440} precision={0} disabled={disabled} aria-label="群发拦截窗口" onChange={(value) => update((next) => { if (typeof value === 'number') next.broadcastGuard.windowMinutes = Math.round(value); })} />
                <span>分钟</span>
              </div>
            ) : null}
          </div>

          <div className="wb-protect-row wb-protect-row-toggle">
            <div className="wb-protect-label">
              <strong>群聊回复需 @</strong>
              <Tooltip title="群聊中只有 @ 当前账号的消息才触发自动回复"><InfoCircleOutlined /></Tooltip>
            </div>
            <Switch checked={draft.requireMention} disabled={disabled} aria-label="群聊回复需 @" onChange={(checked) => update((next) => { next.requireMention = checked; })} />
          </div>
        </div>
      ) : null}
    </Drawer>
  );
}
