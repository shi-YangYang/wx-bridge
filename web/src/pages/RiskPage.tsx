import { useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Popconfirm } from 'antd';
import { CheckOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatCountdown, formatShort, RISK_TYPE_LABEL } from '@/lib/format';
import type { AccountOverview, ConversationSummary, OutboxItem, RiskEvent } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { AnimatedCount, ErrorState, LoadingBlock, NoAccountState, RiskEventList, StatusBadge } from '@/components/ui';
import { PageActions } from '@/components/PageChrome';

const PACE_LABEL: Record<string, string> = {
  cautious: '稳健 · 慢节奏',
  balanced: '均衡 · 标准节奏',
  custom: '自定义节奏',
};

const PROTECTION_RULES: Array<{ title: string; note: string }> = [
  { title: '逐条串行发送', note: '一次只发送一条，发送成功后按间隔与随机抖动安排下一条，不突发连发。' },
  { title: '会话独立冷却', note: '私聊与群聊分别排队，同一会话不会因为连续回复而刷屏。' },
  { title: '回复优先但不无限补发', note: '在有效窗口内优先处理回复；过期回复直接放弃，不向旧会话补发。' },
  { title: '新会话默认不自动回复', note: '新私聊和新群默认关闭自动回复，需要时再手动开启，避免误触。' },
  { title: '重复与群发守卫', note: '重复内容、多会话相同链接或批量广播会在入队阶段拦截，不进入发送队列。' },
  { title: '免打扰时段自动顺延', note: '夜间或设定时段内只排队不发送，到时间后按原有顺序继续。' },
  { title: '风控自动暂停并保留队列', note: '检测到风控信号立即暂停发送，队列任务保留；恢复后从队列继续。' },
];

export function RiskPage() {
  const { selectedId } = useAppState();
  if (!selectedId) return <NoAccountState />;
  return <RiskContent key={selectedId} accountId={selectedId} />;
}

function RiskContent({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();

  const overviewQuery = useQuery({
    queryKey: ['account-overview', accountId],
    queryFn: () => api<AccountOverview>(`/api/accounts/${accountId}/overview`),
    refetchInterval: 15_000,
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

  const { account, governor, stats, statusCounts } = overviewQuery.data;
  const events = eventsQuery.data?.events ?? [];
  const paused = account.status === 'paused' || account.status === 'risk_paused';
  const now = Date.now();
  const riskReasonLabel = RISK_TYPE_LABEL[account.riskReason ?? ''] ?? account.riskReason ?? '风控信号';
  const statusSub = account.status === 'risk_paused'
    ? account.riskUntil ? `预计 ${formatShort(account.riskUntil)} 恢复（${formatCountdown(account.riskUntil - now)}后）` : '等待人工处理'
    : account.status === 'paused'
      ? '手动暂停中，队列任务完整保留'
      : account.status === 'online'
        ? '正常排队发送中'
        : account.riskReason === 'session_expired'
          ? '会话失效，等待重新登录 sidecar'
          : '适配器未连接';
  const waiting = Math.max(0, Number(stats.pending ?? 0) + Number(statusCounts.sending ?? 0));
  const sendingNow = Number(statusCounts.sending ?? 0);
  const cooldownUntil = account.status === 'risk_paused' ? account.riskUntil : account.paceUntil;
  const cooldownText = cooldownUntil && cooldownUntil > now ? `${formatCountdown(cooldownUntil - now)}` : '就绪';
  const cooldownNote = account.status === 'risk_paused'
    ? '风控暂停结束前不会取出新任务'
    : cooldownUntil && cooldownUntil > now
      ? `下一条预计 ${formatShort(cooldownUntil)} 进入发送窗口`
      : '队列有到期任务时会立即按顺序处理';
  const maxRank = ranking.length > 0 ? ranking[0].count : 1;
  const warmup = governor.warmup;

  return (
    <>
      <PageActions>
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
            <div className="wb-risk-metric-note">
              {account.status === 'risk_paused' ? `原因：${riskReasonLabel} · ` : ''}
              {statusSub}
            </div>
          </div>
          <div className="wb-ov-metric wb-risk-metric">
            <div className="wb-ov-metric-label">队列等待</div>
            <AnimatedCount value={waiting} suffix="条" />
            <div className="wb-risk-metric-note">
              {sendingNow > 0 ? `正在发送 ${sendingNow} 条 · 其余按优先级排队` : '任务只排队，不会突发连发'}
            </div>
          </div>
          <div className="wb-ov-metric wb-risk-metric">
            <div className="wb-ov-metric-label">{account.status === 'risk_paused' ? '风控恢复倒计时' : '下一发送窗口'}</div>
            <div className="wb-stat-value" style={{ fontSize: 27 }}>{cooldownText}</div>
            <div className="wb-risk-metric-note">{cooldownNote}</div>
          </div>
          <div className="wb-ov-metric wb-risk-metric">
            <div className="wb-ov-metric-label">连续风控次数</div>
            <AnimatedCount value={account.riskStrikes} suffix="次" />
            <div className="wb-risk-metric-note">
              {account.riskStrikes > 0 ? '暂停时间逐次延长 · 7 天无风控自动重置' : `过去 24 小时拦截 ${stats.guardBlocked24h} · 失败 ${stats.failed24h}`}
            </div>
          </div>
        </div>

        <div className="wb-ov-row wb-ov-row-top">
          <div className="wb-ov-panel">
            <div className="wb-ov-panel-head">
              <div>
                <h3>排队与发送节奏</h3>
                <p>调度器串行取出到期任务，用会话错峰和随机节奏自然降低发送频率</p>
              </div>
            </div>
            <div className="wb-risk-queue">
              <div className="wb-risk-queue-node">
                <span className="wb-risk-queue-label">队列中</span>
                <strong>{waiting}</strong>
                <small>到期任务按优先级取出</small>
              </div>
              <span className="wb-risk-queue-arrow" aria-hidden="true">→</span>
              <div className="wb-risk-queue-node">
                <span className="wb-risk-queue-label">节奏校验</span>
                <strong>{cooldownText}</strong>
                <small>全局间隔 + 会话冷却 + 随机抖动</small>
              </div>
              <span className="wb-risk-queue-arrow" aria-hidden="true">→</span>
              <div className="wb-risk-queue-node">
                <span className="wb-risk-queue-label">逐条发送</span>
                <strong>{stats.todaySent}</strong>
                <small>过去 24 小时已发出</small>
              </div>
            </div>
            <div className="wb-risk-queue-foot">
              <span className="wb-risk-pace-chip">{PACE_LABEL[governor.profile] ?? governor.profile}</span>
              {warmup.active ? <span>新号适应期 · 第 {warmup.day} / {warmup.days} 天</span> : <span>已过新号适应期</span>}
              <span>拦截 {stats.guardBlocked24h} · 过期 {stats.expired24h} · 失败 {stats.failed24h}</span>
            </div>
          </div>

          <div className="wb-ov-panel">
            <div className="wb-ov-panel-head">
              <div>
                <h3>自动保护规则</h3>
                <p>由调度器自动执行，无需手动调整发送节奏</p>
              </div>
            </div>
            <div className="wb-risk-rules">
              {PROTECTION_RULES.map((rule) => (
                <div className="wb-risk-rule" key={rule.title}>
                  <span className="wb-risk-rule-icon"><CheckOutlined /></span>
                  <div>
                    <strong>{rule.title}</strong>
                    <p>{rule.note}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="wb-ov-row wb-ov-row-bottom">
          <div className="wb-ov-panel">
            <div className="wb-ov-panel-head">
              <div>
                <h3>风控事件</h3>
                <p>最近 30 条熔断、恢复、暂停与拦截记录</p>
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

          <div className="wb-ov-panel">
            <div className="wb-ov-panel-head">
              <div>
                <h3>会话发送节奏</h3>
                <p>过去 24 小时按会话统计，用于观察是否对同一会话过于频繁</p>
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
      </section>
    </>
  );
}
