import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Segmented, Spin, Tag } from 'antd';
import { HistoryOutlined, PoweroffOutlined, RobotOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatRelative, truncate } from '@/lib/format';
import type { AgentRun, AgentToolsResponse, ConversationSummary } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, EntityAvatar, ErrorState, NoAccountState, PageHeader } from '@/components/ui';
import { RUN_STATUS, TOOL_TITLES } from '@/components/AgentViews';

export function AgentSettingsPage() {
  const { selectedId } = useAppState();
  if (!selectedId) {
    return (
      <>
        <PageHeader title="Agent 设置" />
        <NoAccountState />
      </>
    );
  }
  return <AgentSettingsContent key={selectedId} accountId={selectedId} />;
}

function AgentSettingsContent({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'runs' | 'tools'>('runs');

  const toolsQuery = useQuery({
    queryKey: ['agent', 'tools'],
    queryFn: () => api<AgentToolsResponse>('/api/agent/tools'),
  });
  const runsQuery = useQuery({
    queryKey: ['agent', 'runs', accountId],
    queryFn: () => api<{ runs: AgentRun[] }>(`/api/agent/runs?accountId=${encodeURIComponent(accountId)}&limit=30`),
  });
  const conversationsQuery = useQuery({
    queryKey: ['conversations', accountId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${encodeURIComponent(accountId)}&limit=200`),
  });

  const conversations = useMemo(() => conversationsQuery.data?.conversations ?? [], [conversationsQuery.data]);
  const conversationMap = useMemo(() => new Map(conversations.map((item) => [item.conversationId, item])), [conversations]);
  const tools = toolsQuery.data?.tools ?? [];
  const provider = toolsQuery.data?.provider;
  const autoReply = toolsQuery.data?.autoReply ?? true;
  const available = Boolean(toolsQuery.data?.enabled);
  const runs = runsQuery.data?.runs ?? [];

  const resolveName = (conversationId: string, fallback?: string | null) =>
    conversationMap.get(conversationId)?.name || fallback || (conversationId === 'filehelper' ? '文件传输助手' : conversationId);

  const autoReplyMutation = useMutation({
    mutationFn: (enabled: boolean) => api<{ autoReply: boolean }>('/api/agent/settings', {
      method: 'PUT',
      body: { autoReply: enabled },
    }),
    onSuccess: (data) => {
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (old) => (old ? { ...old, autoReply: data.autoReply } : old));
      toast.success(data.autoReply ? '自动回复已开启，所有聊天由 Agent 自动接管' : '自动回复已关闭');
      void queryClient.invalidateQueries({ queryKey: ['agent', 'runs'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  return (
    <>
      <PageHeader
        title="Agent 设置"
        actions={<Button onClick={() => navigate('/messages')}>返回消息</Button>}
      />

      <div className="wb-stack">
        {toolsQuery.isError ? (
          <ErrorState error={toolsQuery.error} onRetry={() => void toolsQuery.refetch()} />
        ) : null}
        {toolsQuery.isSuccess && !available ? (
          <div className="wb-agent-settings-warning">Agent 当前未启用，请先在服务端配置模型后重试。</div>
        ) : null}

        <div className="wb-card wb-agent-settings-main">
          <div className="wb-agent-settings-summary">
            <div className="wb-agent-settings-logo"><RobotOutlined /></div>
            <div className="wb-agent-settings-copy">
              <div className="wb-agent-settings-title-row">
                <h2>自动回复</h2>
                <span className="wb-agent-state-pill">
                  <i className={`wb-live-dot ${available ? 'on' : ''}`} />
                  {toolsQuery.isLoading ? '连接中' : available ? 'Agent 在线' : 'Agent 未启用'}
                </span>
              </div>
              <p>开启后所有聊天（包括群聊，无需 @）由 Agent 自动接管回复；关闭后 Agent 与规则都不会自动回复。</p>
              <div className="wb-agent-settings-meta">
                {provider?.name ? <span>{provider.name}</span> : null}
                {provider?.model ? <span>{provider.model}</span> : null}
                <span>所有回复先进入发送队列，经 Governor 限流与风控后发出</span>
              </div>
            </div>
          </div>
          <Button
            type={autoReply ? 'primary' : 'default'}
            className={`wb-auto-reply-btn wb-agent-reply-toggle ${autoReply ? 'on' : ''}`}
            icon={<PoweroffOutlined />}
            loading={autoReplyMutation.isPending || toolsQuery.isLoading}
            aria-pressed={autoReply}
            onClick={() => autoReplyMutation.mutate(!autoReply)}
          >
            自动回复{autoReply ? '已开启' : '已关闭'}
          </Button>
        </div>

        <div className="wb-card wb-agent-settings-details">
          <div className="wb-agent-settings-details-head">
            <div>
              <h3><HistoryOutlined /> Agent 详情</h3>
              <p>查看最近的运行结果与 Agent 可用工具。</p>
            </div>
            <Segmented
              className="wb-agent-detail-tabs"
              value={tab}
              onChange={(value) => setTab(value as 'runs' | 'tools')}
              options={[
                { label: `运行记录${runs.length ? ` · ${runs.length}` : ''}`, value: 'runs' },
                { label: `工具${tools.length ? ` · ${tools.length}` : ''}`, value: 'tools' },
              ]}
            />
          </div>

          {tab === 'runs' ? (
            runsQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : runsQuery.isError ? (
              <ErrorState error={runsQuery.error} onRetry={() => void runsQuery.refetch()} />
            ) : runs.length === 0 ? (
              <EmptyState title="暂无运行记录" description="收到微信消息并由 Agent 处理后，这里会显示每次运行的结果。" />
            ) : (
              <div className="wb-run-list">
                {runs.map((run) => {
                  const status = RUN_STATUS[run.status];
                  const name = resolveName(run.conversationId, run.senderName);
                  return (
                    <div className="wb-run-item" key={run.id}>
                      <div className="wb-run-head">
                        <div className="wb-run-person">
                          <EntityAvatar
                            name={name}
                            seed={run.conversationId}
                            size={34}
                            accountId={accountId}
                            kind={run.conversationType === 'group' ? 'group' : 'contact'}
                            target={run.conversationId}
                          />
                          <div>
                            <div className="wb-run-name">{name}</div>
                            <div className="wb-run-time">{formatRelative(run.createdAt)}</div>
                          </div>
                        </div>
                        <Tag color={status.color} bordered={false}>{status.label}</Tag>
                      </div>
                      <div className="wb-run-input">{truncate(run.input, 160)}</div>
                      {run.reply ? <div className="wb-run-reply">{truncate(run.reply, 200)}</div> : null}
                      {(run.error || run.deliveryError) ? <div className="wb-run-error">{truncate(run.error || run.deliveryError || '', 180)}</div> : null}
                    </div>
                  );
                })}
              </div>
            )
          ) : toolsQuery.isLoading ? (
            <div className="wb-center-pad"><Spin /></div>
          ) : toolsQuery.isError ? (
            <ErrorState error={toolsQuery.error} onRetry={() => void toolsQuery.refetch()} />
          ) : (
            <div className="wb-tool-list">
              {tools.map((tool) => (
                <div className="wb-tool-item" key={tool.name}>
                  <div className="wb-tool-title">{TOOL_TITLES[tool.name] || tool.name}</div>
                  <div className="wb-tool-desc">{tool.description}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
