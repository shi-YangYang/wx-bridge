import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Input, Popconfirm, Switch, Table, Tag, Tooltip } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { DeleteOutlined, ReloadOutlined, SendOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatRelative, truncate } from '@/lib/format';
import type {
  AgentChatResult,
  AgentMessage,
  AgentRun,
  AgentSession,
  AgentToolInfo,
  AgentToolsResponse,
} from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, ErrorState, LoadingBlock, PageHeader } from '@/components/ui';

const ROLE_META: Record<AgentMessage['role'], { label: string; color: string }> = {
  user: { label: '用户', color: 'blue' },
  assistant: { label: '助手', color: 'green' },
  tool: { label: '工具', color: 'gold' },
};

export function AgentPage() {
  const { selectedId } = useAppState();
  return (
    <>
      <PageHeader
        title="Agent"
        description="服务端 Agent 的 Provider、工具目录、会话与运行轨迹。所有外发回答与工具发送都经过 outbox 与发送 Governor。"
      />
      <AgentContent key={selectedId ?? 'no-account'} accountId={selectedId} />
    </>
  );
}

function AgentContent({ accountId }: { accountId: string | null }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState('');
  const [senderId, setSenderId] = useState('');
  const [text, setText] = useState('');
  const [deliver, setDeliver] = useState(false);
  const [lastResult, setLastResult] = useState<AgentChatResult | null>(null);

  const toolsQuery = useQuery({
    queryKey: ['agent', 'tools'],
    queryFn: () => api<AgentToolsResponse>('/api/agent/tools'),
  });
  const sessionsQuery = useQuery({
    queryKey: ['agent', 'sessions', accountId],
    queryFn: () => api<{ sessions: AgentSession[] }>(`/api/agent/sessions?accountId=${encodeURIComponent(accountId!)}&limit=100`),
    enabled: Boolean(accountId),
  });
  const sessions = useMemo(() => sessionsQuery.data?.sessions ?? [], [sessionsQuery.data]);
  useEffect(() => {
    if (!selectedSessionId && sessions.length > 0) setSelectedSessionId(sessions[0].id);
  }, [sessions, selectedSessionId]);
  const messagesQuery = useQuery({
    queryKey: ['agent', 'messages', selectedSessionId],
    queryFn: () => api<{ messages: AgentMessage[] }>(`/api/agent/sessions/${encodeURIComponent(selectedSessionId!)}/messages?limit=200`),
    enabled: Boolean(selectedSessionId),
  });
  const runsQuery = useQuery({
    queryKey: ['agent', 'runs', accountId],
    queryFn: () => api<{ runs: AgentRun[] }>(`/api/agent/runs?${accountId ? `accountId=${encodeURIComponent(accountId)}&` : ''}limit=20`),
    enabled: Boolean(accountId),
  });

  const refreshAgent = () => {
    void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['agent', 'messages'] });
    void queryClient.invalidateQueries({ queryKey: ['agent', 'runs'] });
  };
  const chatMutation = useMutation({
    mutationFn: (payload: { conversationId: string; text: string; deliver: boolean; senderId?: string }) =>
      api<{ result: AgentChatResult }>('/api/agent/chat', {
        method: 'POST',
        body: { ...payload, ...(accountId ? { accountId } : {}) },
      }),
    onSuccess: (data) => {
      setLastResult(data.result);
      setSelectedSessionId(data.result.sessionId);
      if (data.result.deliveryError) toast.warning(`Agent 已运行，但回复入队失败：${data.result.deliveryError}`);
      else toast.success(data.result.outboxId ? 'Agent 已完成并将回复入队' : 'Agent 已完成本次运行');
      refreshAgent();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const resetMutation = useMutation({
    mutationFn: (sessionId: string) =>
      api(`/api/agent/sessions/${encodeURIComponent(sessionId)}/reset`, { method: 'POST', body: {} }),
    onSuccess: (_data, sessionId) => {
      if (selectedSessionId === sessionId) setSelectedSessionId(null);
      queryClient.setQueryData(['agent', 'sessions', accountId], { sessions: [] });
      queryClient.removeQueries({ queryKey: ['agent', 'messages', sessionId] });
      refreshAgent();
      toast.success('已重置该 Agent 会话');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const tools = toolsQuery.data?.tools ?? [];
  const provider = toolsQuery.data?.provider;
  const canChat = Boolean(toolsQuery.data?.enabled);
  const submitChat = () => {
    const target = conversationId.trim();
    const content = text.trim();
    if (!target) {
      toast.warning('请输入会话 ID');
      return;
    }
    if (!content) {
      toast.warning('请输入要发送给 Agent 的文本');
      return;
    }
    chatMutation.mutate({ conversationId: target, text: content, deliver, ...(senderId.trim() ? { senderId: senderId.trim() } : {}) });
  };

  const toolColumns: ColumnsType<AgentToolInfo> = [
    {
      title: '工具',
      dataIndex: 'name',
      width: 200,
      render: (value: string, tool) => (
        <div>
          <span className="wb-mono" style={{ fontWeight: 600 }}>{value}</span>
          <div style={{ marginTop: 4 }}>
            <Tag bordered={false} color={tool.source === 'wx-bridge' ? 'cyan' : 'purple'} style={{ marginInlineEnd: 0 }}>
              {tool.source}
            </Tag>
          </div>
        </div>
      ),
    },
    {
      title: '说明',
      dataIndex: 'description',
      render: (value: string) => <span style={{ whiteSpace: 'pre-wrap' }}>{value}</span>,
    },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {toolsQuery.isLoading ? <LoadingBlock rows={2} /> : null}
      {toolsQuery.isError ? <ErrorState error={toolsQuery.error} onRetry={() => void toolsQuery.refetch()} /> : null}
      {toolsQuery.data ? (
        <div className="wb-card wb-card-pad">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <Tag color={toolsQuery.data.enabled ? 'success' : 'default'} bordered={false}>
                {toolsQuery.data.enabled ? 'Agent 已启用' : 'Agent 未启用'}
              </Tag>
              <Tag bordered={false}>Provider {provider?.name || '-'}</Tag>
              <Tag bordered={false}>模型 {provider?.model || '-'}</Tag>
              <Tag bordered={false}>{tools.length} 个工具</Tag>
              {provider?.baseUrl ? <span className="wb-muted wb-mono" style={{ fontSize: 12 }}>{provider.baseUrl}</span> : null}
            </div>
            <Button size="small" icon={<ReloadOutlined />} loading={toolsQuery.isFetching} onClick={() => void toolsQuery.refetch()}>
              刷新
            </Button>
          </div>
          {!toolsQuery.data.enabled ? (
            <Alert
              style={{ marginTop: 12 }}
              type="info"
              showIcon
              message="Agent 当前未启用"
              description="在服务端设置 WX_BRIDGE_AGENT_API_KEY（或本地测试用 WX_BRIDGE_AGENT_PROVIDER=mock）后重启核心；下方工具目录与历史会话仍可查看。"
            />
          ) : null}
        </div>
      ) : null}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16, alignItems: 'start' }}>
        <div className="wb-card wb-card-pad">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <strong>Agent 会话</strong>
            <Button size="small" type="text" icon={<ReloadOutlined />} loading={sessionsQuery.isFetching} onClick={() => void sessionsQuery.refetch()}>
              刷新
            </Button>
          </div>
          {!accountId ? <EmptyState title="请选择账号" description="选择一个微信账号查看该账号下的 Agent 会话。" /> : null}
          {accountId && sessionsQuery.isLoading ? <LoadingBlock rows={3} /> : null}
          {accountId && sessionsQuery.isError ? <ErrorState error={sessionsQuery.error} onRetry={() => void sessionsQuery.refetch()} /> : null}
          {accountId && sessionsQuery.data && sessions.length === 0 ? (
            <EmptyState title="暂无 Agent 会话" description="在右侧发送一条测试消息，或让已启用 Agent 的账号收到私聊/@ 消息。" />
          ) : null}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 520, overflowY: 'auto' }}>
            {sessions.map((session) => {
              const active = session.id === selectedSessionId;
              return (
                <div key={session.id} style={{ display: 'flex', gap: 6, alignItems: 'stretch' }}>
                  <Button
                    type={active ? 'primary' : 'default'}
                    onClick={() => setSelectedSessionId(session.id)}
                    style={{ flex: 1, height: 'auto', padding: '8px 10px', textAlign: 'left', whiteSpace: 'normal' }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <span className="wb-mono" style={{ wordBreak: 'break-all' }}>{session.conversationId}</span>
                      <span style={{ opacity: 0.8, flex: '0 0 auto' }}>{session.messageCount} 条</span>
                    </div>
                    <div style={{ fontSize: 12, opacity: 0.8, marginTop: 2, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <span>{session.conversationType === 'group' ? '群聊' : '私聊'}</span>
                      <span>· {formatRelative(session.updatedAt)}</span>
                      <Tooltip title={session.id}><span className="wb-mono">{truncate(session.id, 12)}</span></Tooltip>
                    </div>
                  </Button>
                  <Popconfirm
                    title="重置该 Agent 会话？"
                    description="会删除该会话的消息与运行记录，无法恢复。"
                    okText="重置"
                    cancelText="取消"
                    onConfirm={() => resetMutation.mutate(session.id)}
                  >
                    <Button danger type="text" icon={<DeleteOutlined />} loading={resetMutation.isPending && resetMutation.variables === session.id} aria-label="重置会话" />
                  </Popconfirm>
                </div>
              );
            })}
          </div>
        </div>

        <div className="wb-card wb-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <strong>会话轨迹</strong>
            {selectedSessionId ? <span className="wb-muted wb-mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>{selectedSessionId}</span> : null}
            {selectedSessionId ? (
              <Button size="small" icon={<ReloadOutlined />} loading={messagesQuery.isFetching} onClick={() => void messagesQuery.refetch()}>
                刷新
              </Button>
            ) : null}
          </div>
          {!selectedSessionId ? <div className="wb-muted">选择左侧会话查看完整轨迹。</div> : null}
          {messagesQuery.isLoading ? <LoadingBlock rows={4} /> : null}
          {messagesQuery.isError ? <ErrorState error={messagesQuery.error} onRetry={() => void messagesQuery.refetch()} /> : null}
          {messagesQuery.data ? (
            <div style={{ maxHeight: 420, overflowY: 'auto', borderTop: '1px solid rgba(127,127,127,0.16)' }}>
              {messagesQuery.data.messages.length === 0 ? <div className="wb-muted" style={{ padding: '12px 0' }}>该会话暂无消息。</div> : null}
              {messagesQuery.data.messages.map((item) => {
                const meta = ROLE_META[item.role];
                return (
                  <div key={item.id} style={{ display: 'flex', gap: 10, padding: '10px 0', borderBottom: '1px solid rgba(127,127,127,0.12)' }}>
                    <Tag color={meta.color} bordered={false} style={{ flex: '0 0 auto', height: 22, marginInlineEnd: 0 }}>{meta.label}</Tag>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      {item.name || item.toolCallId ? (
                        <div className="wb-muted wb-mono" style={{ fontSize: 12, marginBottom: 4 }}>
                          {item.name || 'tool'}{item.toolCallId ? ` · ${item.toolCallId}` : ''}
                        </div>
                      ) : null}
                      {item.toolCalls.length > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: item.content ? 6 : 0 }}>
                          {item.toolCalls.map((call) => (
                            <div key={call.id} style={{ fontSize: 12 }}>
                              <Tag color="geekblue" bordered={false} style={{ marginInlineEnd: 6 }}>{call.function.name}</Tag>
                              <span className="wb-mono" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{truncate(call.function.arguments, 300)}</span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                      {item.content ? <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.65 }}>{item.content}</div> : null}
                      <div className="wb-muted" style={{ fontSize: 11, marginTop: 4 }}>{formatRelative(item.createdAt)}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}

          <div style={{ borderTop: '1px solid rgba(127,127,127,0.16)', paddingTop: 12 }}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>运行一次 Agent</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8 }}>
              <Input
                value={conversationId}
                onChange={(event) => setConversationId(event.target.value)}
                placeholder="会话 ID（wxid_… 或群 ID）"
                disabled={!canChat || chatMutation.isPending}
              />
              <Input
                value={senderId}
                onChange={(event) => setSenderId(event.target.value)}
                placeholder="发送者 wxid（可选，默认同会话）"
                disabled={!canChat || chatMutation.isPending}
              />
            </div>
            <Input.TextArea
              style={{ marginTop: 8 }}
              rows={3}
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="输入给 Agent 的文本（仅测试运行时不会外发；开启“入队微信”才会发送最终回复）"
              disabled={!canChat || chatMutation.isPending}
            />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <Switch
                  checked={deliver}
                  onChange={setDeliver}
                  checkedChildren="入队微信"
                  unCheckedChildren="仅测试"
                  disabled={!canChat || chatMutation.isPending}
                />
                <span className="wb-muted" style={{ fontSize: 12 }}>最终回复仍受 Governor 限流与风控约束</span>
              </div>
              <Button
                type="primary"
                icon={<SendOutlined />}
                loading={chatMutation.isPending}
                disabled={!canChat}
                onClick={submitChat}
              >
                运行 Agent
              </Button>
            </div>
            {lastResult ? (
              <Alert
                style={{ marginTop: 10 }}
                type={lastResult.deliveryError ? 'warning' : 'success'}
                showIcon
                message={`运行 ${lastResult.runId} · ${lastResult.steps} 步`}
                description={
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{lastResult.reply || '（空回复）'}</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {lastResult.outboxId ? <Tag bordered={false}>outbox {lastResult.outboxId}</Tag> : null}
                      {lastResult.toolCalls.map((call, index) => (
                        <Tag key={index} color={call.ok ? 'default' : 'red'} bordered={false}>
                          {call.name} · {call.ok ? 'ok' : 'failed'}
                        </Tag>
                      ))}
                    </div>
                    {lastResult.deliveryError ? <span>入队失败：{lastResult.deliveryError}</span> : null}
                  </div>
                }
              />
            ) : null}
          </div>
        </div>
      </div>

      <div className="wb-card wb-card-pad">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <strong>工具目录（{tools.length}）</strong>
          <span className="wb-muted" style={{ fontSize: 12 }}>默认安全集合不含 bash；可在 WX_BRIDGE_AGENT_TOOLS 精确调整</span>
        </div>
        <Table<AgentToolInfo>
          rowKey="name"
          size="small"
          columns={toolColumns}
          dataSource={tools}
          pagination={false}
          loading={toolsQuery.isLoading}
          scroll={{ x: 620 }}
        />
      </div>

      {accountId ? (
        <div className="wb-card wb-card-pad">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <strong>最近运行</strong>
            <Button size="small" type="text" icon={<ReloadOutlined />} loading={runsQuery.isFetching} onClick={() => void runsQuery.refetch()}>
              刷新
            </Button>
          </div>
          {runsQuery.isLoading ? <LoadingBlock rows={3} /> : null}
          {runsQuery.isError ? <ErrorState error={runsQuery.error} onRetry={() => void runsQuery.refetch()} /> : null}
          {runsQuery.data ? (
            <Table<AgentRun>
              rowKey="id"
              size="small"
              pagination={false}
              scroll={{ x: 820 }}
              dataSource={runsQuery.data.runs}
              locale={{ emptyText: '暂无 Agent 运行记录' }}
              columns={[
                {
                  title: '时间',
                  dataIndex: 'createdAt',
                  width: 110,
                  render: (value: number) => <span className="wb-muted">{formatRelative(value)}</span>,
                },
                {
                  title: '状态',
                  dataIndex: 'status',
                  width: 96,
                  render: (value: AgentRun['status']) => (
                    <Tag
                      color={value === 'completed' ? 'success' : value === 'failed' ? 'error' : value === 'running' ? 'processing' : 'default'}
                      bordered={false}
                      style={{ marginInlineEnd: 0 }}
                    >
                      {value}
                    </Tag>
                  ),
                },
                {
                  title: '会话',
                  dataIndex: 'conversationId',
                  width: 170,
                  render: (value: string, run) => (
                    <div>
                      <span className="wb-mono" style={{ wordBreak: 'break-all' }}>{value}</span>
                      <div className="wb-muted" style={{ fontSize: 11 }}>{run.conversationType === 'group' ? '群聊' : '私聊'} · {run.steps} 步</div>
                    </div>
                  ),
                },
                {
                  title: '输入 / 结果',
                  key: 'summary',
                  render: (_value, run) => (
                    <div style={{ minWidth: 160 }}>
                      <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{truncate(run.input, 120)}</div>
                      <div className="wb-muted" style={{ fontSize: 12, marginTop: 2, wordBreak: 'break-word' }}>
                        {run.error
                          ? `错误：${truncate(run.error, 160)}`
                          : run.deliveryError
                            ? `回复入队失败：${truncate(run.deliveryError, 160)}`
                            : run.reply
                              ? truncate(run.reply, 160)
                              : run.status === 'completed'
                                ? '（空回复）'
                                : run.status}
                      </div>
                      {run.outboxId ? <div className="wb-muted wb-mono" style={{ fontSize: 11 }}>outbox {run.outboxId}</div> : null}
                    </div>
                  ),
                },
              ]}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
