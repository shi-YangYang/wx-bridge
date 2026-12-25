import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Drawer, Form, Input, InputNumber, Popconfirm, Select, Switch } from 'antd';
import { SettingOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatCountdown, formatInterval, formatShort, PROFILE_LABEL, RISK_TYPE_LABEL } from '@/lib/format';
import type { AccountOverview, ConversationSummary, GovernorLimits, OutboxItem, RiskEvent } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { AnimatedCount, ErrorState, LoadingBlock, Meter, NoAccountState, PageHeader, RiskEventList, StatusBadge } from '@/components/ui';

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

interface LimitFormValues {
  profile: 'cautious' | 'balanced' | 'custom';
  globalPerMinute: number;
  globalPerHour: number;
  globalPerDay: number;
  minGapSec: number;
  jitterSec: number;
  privatePerHour: number;
  privatePerDay: number;
  privateMinIntervalSec: number;
  privateReplyMinSec: number;
  groupPerHour: number;
  groupPerDay: number;
  groupMinIntervalSec: number;
  groupReplyMinSec: number;
  requireMention: boolean;
  proactivePerDay: number;
  quietStart: string;
  quietEnd: string;
  replyWindowSec: number;
  replyTtlSec: number;
  maxChars: number;
  duplicateWindowSec: number;
  broadcastWindowSec: number;
  broadcastDistinct: number;
  warmupDays: number;
  warmupCurve: string;
  maxAttempts: number;
  backoffSec: number;
  pauseBaseMin: number;
  pauseFactor: number;
  pauseMaxMin: number;
  pauseResetHours: number;
  typingBaseSec: number;
  typingPerCharMs: number;
  typingMinSec: number;
  typingMaxSec: number;
}

function limitsToForm(limits: GovernorLimits, profile: LimitFormValues['profile']): LimitFormValues {
  return {
    profile,
    globalPerMinute: limits.global.perMinute,
    globalPerHour: limits.global.perHour,
    globalPerDay: limits.global.perDay,
    minGapSec: limits.global.minGapMs / 1000,
    jitterSec: limits.global.jitterMs / 1000,
    privatePerHour: limits.private.perHour,
    privatePerDay: limits.private.perDay,
    privateMinIntervalSec: limits.private.minIntervalMs / 1000,
    privateReplyMinSec: limits.private.replyMinIntervalMs / 1000,
    groupPerHour: limits.group.perHour,
    groupPerDay: limits.group.perDay,
    groupMinIntervalSec: limits.group.minIntervalMs / 1000,
    groupReplyMinSec: limits.group.replyMinIntervalMs / 1000,
    requireMention: limits.group.requireMention,
    proactivePerDay: limits.proactive.perDay,
    quietStart: limits.window.quietStart,
    quietEnd: limits.window.quietEnd,
    replyWindowSec: limits.window.replyWindowMs / 1000,
    replyTtlSec: limits.window.replyTtlMs / 1000,
    maxChars: limits.content.maxChars,
    duplicateWindowSec: limits.content.duplicateWindowMs / 1000,
    broadcastWindowSec: limits.content.broadcastWindowMs / 1000,
    broadcastDistinct: limits.content.broadcastDistinctConversations,
    warmupDays: limits.warmup.days,
    warmupCurve: limits.warmup.curve.join(', '),
    maxAttempts: limits.retry.maxAttempts,
    backoffSec: limits.retry.backoffMs / 1000,
    pauseBaseMin: limits.pause.baseMs / 60_000,
    pauseFactor: limits.pause.factor,
    pauseMaxMin: limits.pause.maxMs / 60_000,
    pauseResetHours: limits.pause.resetAfterMs / 3_600_000,
    typingBaseSec: limits.pacing.typingBaseMs / 1000,
    typingPerCharMs: limits.pacing.typingPerCharMs,
    typingMinSec: limits.pacing.typingMinMs / 1000,
    typingMaxSec: limits.pacing.typingMaxMs / 1000,
  };
}

function formToLimits(values: LimitFormValues, base: GovernorLimits): GovernorLimits {
  return {
    global: {
      perMinute: Math.round(values.globalPerMinute),
      perHour: Math.round(values.globalPerHour),
      perDay: Math.round(values.globalPerDay),
      minGapMs: Math.round(values.minGapSec * 1000),
      jitterMs: Math.round(values.jitterSec * 1000),
    },
    private: {
      perHour: Math.round(values.privatePerHour),
      perDay: Math.round(values.privatePerDay),
      minIntervalMs: Math.round(values.privateMinIntervalSec * 1000),
      replyMinIntervalMs: Math.round(values.privateReplyMinSec * 1000),
    },
    group: {
      perHour: Math.round(values.groupPerHour),
      perDay: Math.round(values.groupPerDay),
      minIntervalMs: Math.round(values.groupMinIntervalSec * 1000),
      replyMinIntervalMs: Math.round(values.groupReplyMinSec * 1000),
      requireMention: values.requireMention,
    },
    proactive: { perDay: Math.round(values.proactivePerDay) },
    window: {
      replyWindowMs: Math.round(values.replyWindowSec * 1000),
      replyTtlMs: Math.round(values.replyTtlSec * 1000),
      quietStart: values.quietStart.trim(),
      quietEnd: values.quietEnd.trim(),
      timezone: base.window.timezone,
    },
    warmup: {
      days: Math.round(values.warmupDays),
      curve: values.warmupCurve
        .split(/[,，\s]+/)
        .filter(Boolean)
        .map((part) => Number(part)),
    },
    content: {
      maxChars: Math.round(values.maxChars),
      duplicateWindowMs: Math.round(values.duplicateWindowSec * 1000),
      broadcastWindowMs: Math.round(values.broadcastWindowSec * 1000),
      broadcastDistinctConversations: Math.round(values.broadcastDistinct),
    },
    retry: { maxAttempts: Math.round(values.maxAttempts), backoffMs: Math.round(values.backoffSec * 1000) },
    pause: {
      baseMs: Math.round(values.pauseBaseMin * 60_000),
      factor: values.pauseFactor,
      maxMs: Math.round(values.pauseMaxMin * 60_000),
      resetAfterMs: Math.round(values.pauseResetHours * 3_600_000),
    },
    pacing: {
      typingBaseMs: Math.round(values.typingBaseSec * 1000),
      typingPerCharMs: Math.round(values.typingPerCharMs),
      typingMinMs: Math.round(values.typingMinSec * 1000),
      typingMaxMs: Math.round(values.typingMaxSec * 1000),
    },
  };
}

export function RiskPage() {
  const { selectedId } = useAppState();
  if (!selectedId) {
    return (
      <>
        <PageHeader title="风控中心" description="查看发送额度、风控熔断状态与策略设置。" />
        <NoAccountState />
      </>
    );
  }
  return <RiskContent key={selectedId} accountId={selectedId} />;
}

function RiskContent({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [drawerOpen, setDrawerOpen] = useState(false);

  const overviewQuery = useQuery({
    queryKey: ['account-overview', accountId],
    queryFn: () => api<AccountOverview>(`/api/accounts/${accountId}/overview`),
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
  const defaultsQuery = useQuery({
    queryKey: ['governor-defaults'],
    queryFn: () => api<{ profiles: { cautious: GovernorLimits; balanced: GovernorLimits } }>('/api/governor/defaults'),
  });

  const pauseMutation = useMutation({
    mutationFn: () => api(`/api/accounts/${accountId}/pause`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('已暂停发送');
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
  }, [sentQuery.data, conversationsQuery.data, overviewQuery.data]);

  if (overviewQuery.isLoading) return <LoadingBlock rows={8} />;
  if (overviewQuery.error || !overviewQuery.data) return <ErrorState error={overviewQuery.error} onRetry={() => void overviewQuery.refetch()} />;

  const { account, governor } = overviewQuery.data;
  const { limits, usage, warmup } = governor;
  const events = eventsQuery.data?.events ?? [];
  const paused = account.status === 'paused' || account.status === 'risk_paused';
  const riskReasonLabel = RISK_TYPE_LABEL[account.riskReason ?? ''] ?? account.riskReason ?? '风控信号';
  const statusSub = account.status === 'risk_paused'
    ? account.riskUntil ? `预计 ${formatShort(account.riskUntil)} 恢复（${formatCountdown(account.riskUntil - Date.now())}后）` : '等待人工处理'
    : account.status === 'paused'
      ? '手动暂停中，队列保留'
      : account.status === 'online'
        ? '正常发送中'
        : account.riskReason === 'session_expired'
          ? '会话失效，等待重新登录 sidecar'
          : '适配器未连接';
  const quietText = limits.window.quietStart === limits.window.quietEnd ? '未启用' : `${limits.window.quietStart} – ${limits.window.quietEnd}`;
  const maxRank = ranking.length > 0 ? ranking[0].count : 1;

  const policyItems: [string, string][] = [
    ['免打扰时段', quietText],
    ['回复窗口', `${limits.window.replyWindowMs / 1000} 秒`],
    ['回复有效期', `${limits.window.replyTtlMs / 1000} 秒`],
    ['全局最小间隔', `${formatInterval(limits.global.minGapMs)}（抖动 ≤ ${limits.global.jitterMs / 1000} 秒）`],
    ['私聊间隔 / 回复', `${formatInterval(limits.private.minIntervalMs)} / ${formatInterval(limits.private.replyMinIntervalMs)}`],
    ['群聊间隔 / 回复', `${formatInterval(limits.group.minIntervalMs)} / ${formatInterval(limits.group.replyMinIntervalMs)}`],
    ['群聊需要 @', limits.group.requireMention ? '是' : '否'],
    ['重复内容窗口', `${limits.content.duplicateWindowMs / 60_000} 分钟`],
    ['群发拦截', `${limits.content.broadcastDistinctConversations} 个会话 / ${limits.content.broadcastWindowMs / 60_000} 分钟`],
    ['单条长度上限', `${limits.content.maxChars} 字`],
  ];

  return (
    <>
      <PageHeader
        title="风控中心"
        description="从频率、行为节奏与会话维度控制外发。触发风控信号时会自动熔断，冷却期按 1 小时 → 4 小时 → 16 小时 → 24 小时逐级升级。"
        actions={
          <>
            <Button icon={<SettingOutlined />} onClick={() => setDrawerOpen(true)}>
              调整限额
            </Button>
            {paused ? (
              account.status === 'risk_paused' ? (
                <Popconfirm
                  title="提前恢复发送？"
                  description="提前恢复不会重置连续风控次数，保留当前风控等级。"
                  okText="提前恢复"
                  cancelText="等待自动恢复"
                  onConfirm={() => resumeMutation.mutate()}
                >
                  <Button type="primary" loading={resumeMutation.isPending}>
                    恢复发送
                  </Button>
                </Popconfirm>
              ) : (
                <Button type="primary" loading={resumeMutation.isPending} onClick={() => resumeMutation.mutate()}>
                  恢复发送
                </Button>
              )
            ) : (
              <Button danger onClick={() => pauseMutation.mutate()} loading={pauseMutation.isPending}>
                暂停发送
              </Button>
            )}
          </>
        }
      />

      <div className="wb-stack">
        <div className="wb-stat-grid">
          <div className="wb-card wb-stat">
            <div className="wb-stat-label">当前状态</div>
            <div className="wb-stat-status" style={{ marginTop: 12 }}>
              <StatusBadge status={account.status} size="md" />
            </div>
            <div className="wb-stat-sub">
              {account.status === 'risk_paused' ? `原因：${riskReasonLabel} · ` : ''}
              {statusSub}
            </div>
          </div>
          <div className="wb-card wb-stat">
            <div className="wb-stat-label">连续风控次数</div>
            <AnimatedCount value={account.riskStrikes} suffix="次" />
            <div className="wb-stat-sub">7 天无风控自动重置等级</div>
          </div>
          <div className="wb-card wb-stat">
            <div className="wb-stat-label">当前策略</div>
            <div className="wb-stat-value" style={{ fontSize: 26 }}>
              {PROFILE_LABEL[governor.profile]}
            </div>
            <div className="wb-stat-sub">
              {warmup.active ? `养号期第 ${warmup.day} / ${warmup.days} 天 · 额度系数 ${Math.round(warmup.factor * 100)}%` : '养号期已结束 · 额度全量开放'}
            </div>
          </div>
          <div className="wb-card wb-stat">
            <div className="wb-stat-label">过去 24 小时被拦截 / 失败</div>
            <AnimatedCount value={overviewQuery.data.stats.guardBlocked24h + overviewQuery.data.stats.failed24h} suffix="条" />
            <div className="wb-stat-sub">
              重复或群发拦截 {overviewQuery.data.stats.guardBlocked24h} · 过期 {overviewQuery.data.stats.expired24h} · 失败 {overviewQuery.data.stats.failed24h}
            </div>
          </div>
        </div>

        <div className="wb-grid wb-grid-risk">
          <div className="wb-card wb-card-pad">
            <div className="wb-card-head">
              <div>
                <div className="wb-card-title">额度使用</div>
                <div className="wb-card-hint">滚动窗口计数 · {PROFILE_LABEL[governor.profile]}策略</div>
              </div>
            </div>
            <Meter label="每分钟发送" used={usage.minute} cap={usage.caps.minute} />
            <Meter label="每小时发送" used={usage.hour} cap={usage.caps.hour} />
            <Meter label="每 24 小时发送" used={usage.day} cap={usage.caps.day} />
            <Meter label="主动消息（非回复）· 24 小时" used={usage.proactiveDay} cap={usage.caps.proactiveDay} />
            <div className="wb-warmup">
              {warmup.active ? (
                <span>
                  养号爬坡进行中：<strong>第 {warmup.day} / {warmup.days} 天</strong>，小时与日额度按 {Math.round(warmup.factor * 100)}% 计算
                </span>
              ) : (
                <span>
                  <strong>养号期已结束</strong>，小时与日额度按 100% 计算
                </span>
              )}
            </div>
          </div>

          <div className="wb-card wb-card-pad">
            <div className="wb-card-head">
              <div>
                <div className="wb-card-title">当前策略摘要</div>
                <div className="wb-card-hint">所有阈值均可在「调整限额」中修改</div>
              </div>
            </div>
            <div className="wb-policy-list">
              {policyItems.map(([label, value]) => (
                <div className="wb-policy-item" key={label}>
                  <span>{label}</span>
                  <span>{value}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="wb-grid wb-grid-risk">
          <div className="wb-card wb-card-pad">
            <div className="wb-card-head">
              <div>
                <div className="wb-card-title">风控事件</div>
                <div className="wb-card-hint">最近 30 条熔断、恢复、暂停与拦截记录</div>
              </div>
            </div>
            {eventsQuery.isLoading ? (
              <div className="wb-muted" style={{ fontSize: 13.5 }}>加载中…</div>
            ) : eventsQuery.error ? (
              <div className="wb-muted" style={{ fontSize: 13.5 }}>风控事件加载失败：{errorMessage(eventsQuery.error)}</div>
            ) : (
              <RiskEventList events={events} />
            )}
          </div>

          <div className="wb-card wb-card-pad">
            <div className="wb-card-head">
              <div>
                <div className="wb-card-title">会话发送排行</div>
                <div className="wb-card-hint">过去 24 小时按会话统计已发送条数</div>
              </div>
            </div>
            {ranking.length === 0 ? (
              <div className="wb-muted" style={{ fontSize: 13.5, padding: '14px 0 6px' }}>过去 24 小时暂无发送记录。</div>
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
      </div>

      <LimitDrawer
        open={drawerOpen}
        accountId={accountId}
        profile={governor.profile}
        limits={limits}
        defaults={defaultsQuery.data?.profiles}
        onClose={() => setDrawerOpen(false)}
        onSaved={() => {
          setDrawerOpen(false);
          void queryClient.invalidateQueries();
        }}
      />
    </>
  );
}

function LimitDrawer({
  open,
  accountId,
  profile,
  limits,
  defaults,
  onClose,
  onSaved,
}: {
  open: boolean;
  accountId: string;
  profile: 'cautious' | 'balanced' | 'custom';
  limits: GovernorLimits;
  defaults?: { cautious: GovernorLimits; balanced: GovernorLimits };
  onClose: () => void;
  onSaved: () => void;
}) {
  const { message: toast } = App.useApp();
  const [form] = Form.useForm<LimitFormValues>();
  const selectedProfile = Form.useWatch('profile', form) ?? profile;
  const editable = selectedProfile === 'custom';

  useEffect(() => {
    if (!open) return;
    form.setFieldsValue(limitsToForm(limits, profile));
  }, [open, limits, profile, form]);

  // 内置档案的默认值异步到达后（或切换到另一内置档案时）刷新只读字段
  useEffect(() => {
    if (!open) return;
    if (selectedProfile !== 'custom' && defaults?.[selectedProfile]) {
      form.setFieldsValue(limitsToForm(defaults[selectedProfile], selectedProfile));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaults, selectedProfile]);

  const mutation = useMutation({
    mutationFn: (payload: { profile: string; limits?: GovernorLimits }) =>
      api(`/api/accounts/${accountId}/governor`, { method: 'PUT', body: payload }),
    onSuccess: () => {
      toast.success('发送限额已更新，立即生效');
      onSaved();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const onProfileChange = (next: LimitFormValues['profile']) => {
    if (next === 'custom') {
      form.setFieldValue('profile', 'custom');
      return;
    }
    const preset = defaults?.[next];
    if (preset) {
      form.setFieldsValue(limitsToForm(preset, next));
    } else {
      form.setFieldValue('profile', next);
    }
  };

  const submit = async () => {
    let values: LimitFormValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    if (values.profile !== 'custom') {
      mutation.mutate({ profile: values.profile });
      return;
    }
    const nextLimits = formToLimits(values, limits);
    mutation.mutate({ profile: 'custom', limits: nextLimits });
  };

  const numberItem = (name: keyof LimitFormValues, label: string, min: number, max: number, step = 1, precision = 0, tooltip?: string) => (
    <Form.Item name={name} label={label} tooltip={tooltip} style={{ marginBottom: 12 }}>
      <InputNumber disabled={!editable} min={min} max={max} step={step} precision={precision} style={{ width: '100%' }} />
    </Form.Item>
  );

  return (
    <Drawer
      open={open}
      title="调整发送限额"
      width={640}
      onClose={onClose}
      destroyOnHidden={false}
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={mutation.isPending} onClick={() => void submit()}>
            保存设置
          </Button>
        </div>
      }
    >
      <Form<LimitFormValues> form={form} layout="vertical" requiredMark={false}>
        <Form.Item name="profile" label="策略档案" style={{ marginBottom: 8 }}>
          <Select
            onChange={onProfileChange}
            options={[
              { value: 'cautious', label: '稳健 — 低频保守，适合新号与个人主号' },
              { value: 'balanced', label: '均衡 — 适度提高吞吐，适合稳定老号' },
              { value: 'custom', label: '自定义 — 手动设置所有阈值' },
            ]}
          />
        </Form.Item>
        <div className="wb-muted" style={{ fontSize: 13.5, marginBottom: 6 }}>
          {editable
            ? '自定义模式：以下所有字段均可编辑，保存后立即生效。'
            : `当前为内置「${PROFILE_LABEL[selectedProfile]}」档案，字段只读；切换到「自定义」后可逐项修改。`}
        </div>

        <div className="wb-drawer-section-title">全局额度与节奏</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
          {numberItem('globalPerMinute', '每分钟上限', 1, 600)}
          {numberItem('globalPerHour', '每小时上限', 1, 100000)}
          {numberItem('globalPerDay', '24 小时上限', 1, 1000000)}
          {numberItem('minGapSec', '全局最小间隔（秒）', 0, 3600, 0.5, 1)}
          {numberItem('jitterSec', '随机抖动上限（秒）', 0, 60, 0.5, 1)}
          {numberItem('proactivePerDay', '主动消息日上限', 0, 1000000)}
        </div>

        <div className="wb-drawer-section-title">会话维度</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          {numberItem('privatePerHour', '私聊 · 每小时上限', 0, 100000)}
          {numberItem('privatePerDay', '私聊 · 24 小时上限', 0, 1000000)}
          {numberItem('privateMinIntervalSec', '私聊主动最小间隔（秒）', 0, 86400, 1, 0)}
          {numberItem('privateReplyMinSec', '私聊回复最小间隔（秒）', 0, 86400, 1, 0)}
          {numberItem('groupPerHour', '群聊 · 每小时上限', 0, 100000)}
          {numberItem('groupPerDay', '群聊 · 24 小时上限', 0, 1000000)}
          {numberItem('groupMinIntervalSec', '群聊主动最小间隔（秒）', 0, 86400, 1, 0)}
          {numberItem('groupReplyMinSec', '群聊回复最小间隔（秒）', 0, 86400, 1, 0)}
        </div>
        <Form.Item name="requireMention" label="群聊回复需要 @ 机器人" valuePropName="checked" style={{ marginBottom: 4 }}>
          <Switch disabled={!editable} />
        </Form.Item>

        <div className="wb-drawer-section-title">回复窗口与免打扰</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          {numberItem('replyWindowSec', '回复窗口（秒）', 0, 86400, 1, 0, '该会话在多少秒内来过消息时，视为回复并适用更短间隔')}
          {numberItem('replyTtlSec', '回复有效期（秒）', 0, 86400, 1, 0, '回复超时仍未发出则过期，不再补发')}
          <Form.Item name="quietStart" label="免打扰开始（HH:mm）" rules={[{ pattern: TIME_PATTERN, message: '格式应为 HH:mm，例如 23:00' }]} style={{ marginBottom: 12 }}>
            <Input disabled={!editable} placeholder="23:00" />
          </Form.Item>
          <Form.Item name="quietEnd" label="免打扰结束（HH:mm）" rules={[{ pattern: TIME_PATTERN, message: '格式应为 HH:mm，例如 07:30' }]} style={{ marginBottom: 12 }} extra="开始与结束相同表示关闭免打扰">
            <Input disabled={!editable} placeholder="07:30" />
          </Form.Item>
        </div>

        <div className="wb-drawer-section-title">内容守卫</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          {numberItem('maxChars', '单条最大字符数', 1, 10000)}
          {numberItem('duplicateWindowSec', '重复内容窗口（秒）', 0, 604800)}
          {numberItem('broadcastDistinct', '群发阈值（不同会话数）', 1, 1000)}
          {numberItem('broadcastWindowSec', '群发窗口（秒）', 0, 604800)}
        </div>

        <div className="wb-drawer-section-title">养号爬坡</div>
        <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: 12 }}>
          {numberItem('warmupDays', '养号天数', 0, 60)}
          <Form.Item
            name="warmupCurve"
            label="每日额度系数（逗号分隔）"
            style={{ marginBottom: 12 }}
            rules={[
              {
                validator: async (_rule, value: string) => {
                  const parts = String(value ?? '').split(/[,，\s]+/).filter(Boolean).map(Number);
                  if (parts.length === 0) throw new Error('至少填写一个系数');
                  if (parts.some((n) => !Number.isFinite(n) || n < 0.01 || n > 1)) throw new Error('每个系数应在 0.01 到 1 之间');
                },
              },
            ]}
          >
            <Input disabled={!editable} placeholder="0.2, 0.4, 0.6, 0.8, 1.0" />
          </Form.Item>
        </div>

        <div className="wb-drawer-section-title">失败重试与风控熔断</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          {numberItem('maxAttempts', '最大发送尝试次数', 1, 10)}
          {numberItem('backoffSec', '重试退避基数（秒）', 0, 3600)}
          {numberItem('pauseBaseMin', '首次风控暂停（分钟）', 1, 10080)}
          {numberItem('pauseFactor', '暂停升级倍数', 1, 100)}
          {numberItem('pauseMaxMin', '最长暂停（分钟）', 1, 43200)}
          {numberItem('pauseResetHours', '等级重置间隔（小时）', 0, 8760)}
        </div>

        <div className="wb-drawer-section-title">拟人节奏</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          {numberItem('typingBaseSec', '基础打字延迟（秒）', 0, 60, 0.1, 1)}
          {numberItem('typingPerCharMs', '每字符增加（毫秒）', 0, 2000)}
          {numberItem('typingMinSec', '最小延迟（秒）', 0, 60, 0.1, 2)}
          {numberItem('typingMaxSec', '最大延迟（秒）', 0, 120, 0.1, 2)}
        </div>
      </Form>
    </Drawer>
  );
}
