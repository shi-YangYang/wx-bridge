import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Tag } from 'antd';
import { ArrowRightOutlined, MessageOutlined, SendOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import {
  ADAPTER_LABEL,
  formatCountdown,
  formatShort,
  PROFILE_LABEL,
  RISK_TYPE_LABEL,
  truncate,
} from '@/lib/format';
import type { AccountOverview, Message } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import {
  ActivityChart,
  ActivityLegend,
  AnimatedCount,
  ErrorState,
  EntityAvatar,
  LoadingBlock,
  Meter,
  NoAccountState,
  PageHeader,
  RiskEventList,
  StatusBadge,
} from '@/components/ui';

function messageName(message: Message): string {
  return message.conversationName || message.senderName || message.conversationId;
}

export function OverviewPage() {
  const { selectedId } = useAppState();
  if (!selectedId) {
    return (
      <>
        <PageHeader title="概览" description="接入微信账号后，在这里查看收发节奏、额度消耗与风控动态。" />
        <NoAccountState />
      </>
    );
  }
  return <OverviewContent accountId={selectedId} />;
}

function OverviewContent({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['account-overview', accountId],
    queryFn: () => api<AccountOverview>(`/api/accounts/${accountId}/overview`),
  });
  const resume = useMutation({
    mutationFn: () => api(`/api/accounts/${accountId}/resume`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('已恢复发送');
      void queryClient.invalidateQueries();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  if (query.isLoading) return <LoadingBlock rows={8} />;
  if (query.error || !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;

  const { account, connected, governor, stats, series, recentMessages, recentRiskEvents } = query.data;
  const { usage, warmup } = governor;
  const riskText = account.status === 'risk_paused'
    ? `账号因「${RISK_TYPE_LABEL[account.riskReason ?? ''] ?? account.riskReason ?? '风控信号'}」暂停发送，${account.riskUntil ? `预计 ${formatShort(account.riskUntil)} 自动恢复（约 ${formatCountdown(account.riskUntil - Date.now())}后）。` : '等待人工处理。'}`
    : '发送已手动暂停。队列中的消息会保留，恢复后按额度继续发送。';

  return (
    <>
      <PageHeader
        title="概览"
        description={`账号「${account.name}」的收发节奏、额度消耗与最近动态。`}
        actions={
          <>
            <Tag bordered={false}>{ADAPTER_LABEL[account.adapter]}</Tag>
            <Tag bordered={false} color="green">
              {PROFILE_LABEL[governor.profile]}策略
            </Tag>
          </>
        }
      />

      <div className="wb-stack">
        {account.status === 'risk_paused' || account.status === 'paused' ? (
          <Alert
            type="warning"
            showIcon
            style={{ borderRadius: 14 }}
            message={riskText}
            action={
              <Button size="small" type="primary" loading={resume.isPending} onClick={() => resume.mutate()}>
                恢复发送
              </Button>
            }
          />
        ) : null}
        {!account.enabled ? (
          <Alert
            type="info"
            showIcon
            style={{ borderRadius: 14 }}
            message="账号已停用，适配器未连接，不能收发消息。"
            action={
              <Link to="/accounts">
                <Button size="small">前往启用</Button>
              </Link>
            }
          />
        ) : null}
        {account.enabled && account.status === 'offline' ? (
          <Alert
            type="info"
            showIcon
            style={{ borderRadius: 14 }}
            message={account.riskReason === 'session_expired' ? '微信会话已失效，请重新登录 sidecar；上线后队列会自动继续。' : '账号当前离线，适配器尚未连接。队列中的消息会等待上线后发送。'}
            action={
              <Link to="/accounts">
                <Button size="small">查看账号</Button>
              </Link>
            }
          />
        ) : null}

        <div className="wb-stat-grid">
          <div className="wb-card wb-stat">
            <div className="wb-stat-label">
              <SendOutlined /> 今日发出
            </div>
            <AnimatedCount value={stats.todaySent} suffix="条" />
            <div className="wb-stat-sub">
              滚动 24 小时 · 其中主动消息 {usage.proactiveDay} / {usage.caps.proactiveDay}
            </div>
          </div>
          <div className="wb-card wb-stat">
            <div className="wb-stat-label">
              <MessageOutlined /> 今日收到
            </div>
            <AnimatedCount value={stats.todayInbound} suffix="条" />
            <div className="wb-stat-sub">滚动 24 小时 · 共 {stats.conversations} 个会话</div>
          </div>
          <div className="wb-card wb-stat">
            <div className="wb-stat-label">
              <ThunderboltOutlined /> 待发送队列
            </div>
            <AnimatedCount value={stats.pending} suffix="条" />
            <div className="wb-stat-sub">
              已拦截 {stats.guardBlocked24h} · 已过期 {stats.expired24h} · 失败 {stats.failed24h}
            </div>
          </div>
          <div className="wb-card wb-stat">
            <div className="wb-stat-label">账号状态</div>
            <div className="wb-stat-status">
              <StatusBadge status={account.status} size="md" />
            </div>
            <div className="wb-stat-sub">
              {account.status === 'risk_paused' ? `连续风控 ${account.riskStrikes} 次` : `适配器${connected ? '已连接' : '未连接'} · ${ADAPTER_LABEL[account.adapter]}`}
            </div>
          </div>
        </div>

        <div className="wb-grid wb-grid-main">
          <div className="wb-card wb-card-pad">
            <div className="wb-card-head">
              <div>
                <div className="wb-card-title">24 小时消息节奏</div>
                <div className="wb-card-hint">按小时统计收到与发出的消息数量</div>
              </div>
              <ActivityLegend />
            </div>
            <ActivityChart series={series} />
          </div>

          <div className="wb-card wb-card-pad">
            <div className="wb-card-head">
              <div>
                <div className="wb-card-title">当前额度</div>
                <div className="wb-card-hint">
                  {PROFILE_LABEL[governor.profile]}策略 · 滚动窗口计数
                </div>
              </div>
              <Link className="wb-link" to="/risk">
                调整策略 <ArrowRightOutlined />
              </Link>
            </div>
            <Meter label="每分钟" used={usage.minute} cap={usage.caps.minute} />
            <Meter label="每小时" used={usage.hour} cap={usage.caps.hour} />
            <Meter label="每 24 小时" used={usage.day} cap={usage.caps.day} />
            <Meter label="主动消息 · 24 小时" used={usage.proactiveDay} cap={usage.caps.proactiveDay} />
            <div className="wb-warmup">
              {warmup.active ? (
                <span>
                  养号期 <strong>第 {warmup.day} / {warmup.days} 天</strong> · 额度系数 {Math.round(warmup.factor * 100)}%
                </span>
              ) : (
                <span>
                  <strong>养号期已结束</strong> · 额度全量开放
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="wb-grid wb-grid-even">
          <div className="wb-card wb-card-pad">
            <div className="wb-card-head">
              <div className="wb-card-title">最近消息</div>
              <Link className="wb-link" to="/messages">
                全部消息 <ArrowRightOutlined />
              </Link>
            </div>
            {recentMessages.length === 0 ? (
              <div className="wb-muted" style={{ fontSize: 13.5, padding: '14px 0 6px' }}>
                还没有消息。账号在线后收到的消息会显示在这里。
              </div>
            ) : (
              recentMessages.map((item) => (
                <div className="wb-mini-row" key={item.id}>
                  <EntityAvatar
                    name={messageName(item)}
                    seed={item.conversationId}
                    size={36}
                    accountId={accountId}
                    kind={item.conversationType === 'group' ? 'group' : 'contact'}
                    target={item.conversationId}
                  />
                  <div className="wb-mini-body">
                    <div className="wb-mini-title">{messageName(item)}</div>
                    <div className="wb-mini-sub">
                      {item.direction === 'out' ? '发出：' : ''}
                      {truncate(item.content, 46)}
                    </div>
                  </div>
                  <div className="wb-mini-side">
                    <span>{formatShort(item.createdAt)}</span>
                    <Tag color={item.direction === 'out' ? 'green' : 'default'} style={{ marginInlineEnd: 0 }}>
                      {item.direction === 'out' ? '发出' : '收到'}
                    </Tag>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="wb-card wb-card-pad">
            <div className="wb-card-head">
              <div className="wb-card-title">风控动态</div>
              <Link className="wb-link" to="/risk">
                风控中心 <ArrowRightOutlined />
              </Link>
            </div>
            <RiskEventList events={recentRiskEvents} />
          </div>
        </div>
      </div>
    </>
  );
}
