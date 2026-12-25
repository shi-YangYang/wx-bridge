import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Drawer, Popconfirm, Segmented, Spin, Tag } from 'antd';
import {
  DeleteOutlined,
  HistoryOutlined,
  PoweroffOutlined,
} from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatClock, formatRelative, truncate } from '@/lib/format';
import type {
  AgentChatResult,
  AgentMessage,
  AgentRun,
  AgentSession,
  AgentToolsResponse,
  ConversationSummary,
} from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, EntityAvatar, ErrorState, LoadingBlock, PageHeader } from '@/components/ui';
import { ChatComposer } from '@/components/ChatComposer';

const TOOL_TITLES: Record<string, string> = {
  read: '读取文件',
  write: '写入文件',
  edit: '编辑文件',
  apply_patch: '应用补丁',
  glob: '查找文件',
  grep: '搜索内容',
  web_fetch: '读取网页',
  bash: '终端命令',
  wx_send_message: '发送微信消息',
  wx_list_conversations: '查看微信会话',
  wx_get_messages: '读取微信消息',
  wx_get_media: '下载微信附件',
  wx_get_user_profile: '查看用户画像',
  wx_remember: '保存长期记忆',
  wx_update_profile: '更新用户画像',
  wx_send_image: '发送图片',
  wx_send_file: '发送文件',
  wx_send_voice: '发送语音',
  wx_send_video: '发送视频',
};

const RUN_STATUS: Record<AgentRun['status'], { label: string; color: string }> = {
  queued: { label: '排队中', color: 'default' },
  running: { label: '执行中', color: 'processing' },
  completed: { label: '已完成', color: 'success' },
  failed: { label: '失败', color: 'error' },
};

function dayLabel(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

type ActivityTool = { id: string; name: string; ok: boolean; output: string };
type DisplayItem =
  | { type: 'day'; key: string; label: string }
  | { type: 'message'; key: string; message: AgentMessage }
  | { type: 'activity'; key: string; tools: ActivityTool[] };

function buildDisplayItems(messages: AgentMessage[]): DisplayItem[] {
  const items: DisplayItem[] = [];
  let lastDay = '';
  let toolBuffer: ActivityTool[] = [];
  let activitySeq = 0;
  const flushTools = () => {
    const tools = toolBuffer.filter((tool) => tool.name);
    if (tools.length > 0) {
      items.push({ type: 'activity', key: `activity-${activitySeq++}`, tools });
    }
    toolBuffer = [];
  };
  for (const message of messages) {
    if (message.role === 'assistant' && message.toolCalls.length > 0) {
      for (const call of message.toolCalls) {
        toolBuffer.push({ id: call.id, name: call.function.name, ok: true, output: '' });
      }
      if (message.content.trim()) {
        const label = dayLabel(message.createdAt);
        if (label !== lastDay) {
          items.push({ type: 'day', key: `day-${message.id}`, label });
          lastDay = label;
        }
        items.push({ type: 'message', key: message.id, message });
      }
      continue;
    }
    if (message.role === 'tool') {
      const existing = toolBuffer.find((tool) => tool.id && tool.id === message.toolCallId);
      const tool: ActivityTool = {
        id: message.toolCallId || `${message.id}-tool`,
        name: message.name || existing?.name || '工具调用',
        ok: !/^Error:/i.test(message.content) && !message.content.startsWith('Error：'),
        output: message.content,
      };
      if (existing) Object.assign(existing, tool);
      else toolBuffer.push(tool);
      continue;
    }
    if (message.role === 'assistant' && !message.content.trim()) continue;
    if (message.role === 'assistant' || message.role === 'user') {
      flushTools();
      const label = dayLabel(message.createdAt);
      if (label !== lastDay) {
        items.push({ type: 'day', key: `day-${message.id}`, label });
        lastDay = label;
      }
      items.push({ type: 'message', key: message.id, message });
    }
  }
  flushTools();
  return items;
}

export function AgentPage() {
  const { selectedId } = useAppState();
  return <AgentContent key={selectedId ?? 'no-account'} accountId={selectedId} />;
}

function AgentContent({ accountId }: { accountId: string | null }) {
  const { selectedAccount } = useAppState();
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);
  const [composerText, setComposerText] = useState('');
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailTab, setDetailTab] = useState<'runs' | 'tools'>('runs');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLDivElement>(null);

  const toolsQuery = useQuery({
    queryKey: ['agent', 'tools'],
    queryFn: () => api<AgentToolsResponse>('/api/agent/tools'),
  });
  const conversationsQuery = useQuery({
    queryKey: ['conversations', accountId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${encodeURIComponent(accountId!)}&limit=200`),
    enabled: Boolean(accountId),
  });
  const sessionsQuery = useQuery({
    queryKey: ['agent', 'sessions', accountId],
    queryFn: () => api<{ sessions: AgentSession[] }>(`/api/agent/sessions?accountId=${encodeURIComponent(accountId!)}&limit=100`),
    enabled: Boolean(accountId),
  });
  const sessions = useMemo(() => sessionsQuery.data?.sessions ?? [], [sessionsQuery.data]);
  const selectedSession = useMemo(
    () => sessions.find((session) => session.conversationId === selectedConversationId) ?? null,
    [sessions, selectedConversationId],
  );
  const messagesQuery = useQuery({
    queryKey: ['agent', 'messages', selectedSession?.id],
    queryFn: () => api<{ messages: AgentMessage[] }>(`/api/agent/sessions/${encodeURIComponent(selectedSession!.id)}/messages?limit=200`),
    enabled: Boolean(selectedSession?.id),
  });
  const runsQuery = useQuery({
    queryKey: ['agent', 'runs', accountId],
    queryFn: () => api<{ runs: AgentRun[] }>(`/api/agent/runs?${accountId ? `accountId=${encodeURIComponent(accountId)}&` : ''}limit=30`),
    enabled: Boolean(accountId),
  });

  const conversations = useMemo(() => conversationsQuery.data?.conversations ?? [], [conversationsQuery.data]);
  const conversationMap = useMemo(() => new Map(conversations.map((item) => [item.conversationId, item])), [conversations]);
  const messages = useMemo(() => messagesQuery.data?.messages ?? [], [messagesQuery.data]);
  const tools = toolsQuery.data?.tools ?? [];
  const provider = toolsQuery.data?.provider;
  const canChat = Boolean(toolsQuery.data?.enabled);
  const autoReply = toolsQuery.data?.autoReply ?? true;

  const nameFor = (conversationId: string, fallback?: string | null) =>
    conversationMap.get(conversationId)?.name || fallback || (conversationId === 'filehelper' ? '文件传输助手' : conversationId);
  const agentName = selectedAccount?.nickname || selectedAccount?.name || '微信桥';
  const activeSession = selectedSession;
  const activeConversationId = selectedConversationId;
  const activeConversationType = activeSession?.conversationType ?? (activeConversationId ? conversationMap.get(activeConversationId)?.conversationType ?? 'private' : 'private');
  const activeName = activeConversationId ? nameFor(activeConversationId) : null;

  // 所有微信会话都直接出现在 Agent 左侧；有会话记录显示 Agent 对话，没有则等待消息自动接入
  const chatEntries = useMemo(() => {
    const sessionMap = new Map(sessions.map((session) => [session.conversationId, session]));
    const entries = conversations.map((item) => {
      const session = sessionMap.get(item.conversationId) ?? null;
      return {
        conversationId: item.conversationId,
        conversationType: item.conversationType,
        name: item.name,
        session,
        preview: item.lastMessage?.content ?? '',
        updatedAt: session?.updatedAt ?? item.lastAt,
      };
    });
    for (const session of sessions) {
      if (entries.some((entry) => entry.conversationId === session.conversationId)) continue;
      entries.push({
        conversationId: session.conversationId,
        conversationType: session.conversationType,
        name: conversationMap.get(session.conversationId)?.name || (session.conversationId === 'filehelper' ? '文件传输助手' : session.conversationId),
        session,
        preview: '',
        updatedAt: session.updatedAt,
      });
    }
    return entries.sort((a, b) => b.updatedAt - a.updatedAt);
  }, [conversations, sessions, conversationMap]);

  useEffect(() => {
    if (chatEntries.length === 0) {
      if (selectedConversationId !== null) setSelectedConversationId(null);
      return;
    }
    if (!selectedConversationId || !chatEntries.some((entry) => entry.conversationId === selectedConversationId)) {
      setSelectedConversationId(chatEntries[0].conversationId);
    }
  }, [chatEntries, selectedConversationId]);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [selectedConversationId, messages.length, messagesQuery.dataUpdatedAt]);

  const refreshAgent = () => {
    void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['agent', 'messages'] });
    void queryClient.invalidateQueries({ queryKey: ['agent', 'runs'] });
    void queryClient.invalidateQueries({ queryKey: ['outbox'] });
  };

  const autoReplyMutation = useMutation({
    mutationFn: (enabled: boolean) => api<{ autoReply: boolean }>('/api/agent/settings', {
      method: 'PUT',
      body: { autoReply: enabled },
    }),
    onSuccess: (data) => {
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (old) => (old ? { ...old, autoReply: data.autoReply } : old));
      toast.success(data.autoReply ? '自动回复已开启，所有聊天由 Agent 自动接管' : '自动回复已关闭');
      refreshAgent();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const chatMutation = useMutation({
    mutationFn: (payload: { conversationId: string; text: string }) =>
      api<{ result: AgentChatResult }>('/api/agent/chat', {
        method: 'POST',
        body: { ...payload, deliver: false, ...(accountId ? { accountId } : {}) },
      }),
    onSuccess: () => {
      setComposerText('');
      refreshAgent();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const resetMutation = useMutation({
    mutationFn: (sessionId: string) =>
      api(`/api/agent/sessions/${encodeURIComponent(sessionId)}/reset`, { method: 'POST', body: {} }),
    onSuccess: (_data, sessionId) => {
      queryClient.removeQueries({ queryKey: ['agent', 'messages', sessionId] });
      refreshAgent();
      toast.success('对话已删除');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submitChat = () => {
    const content = composerText.trim();
    if (!content || !activeConversationId || chatMutation.isPending) return;
    chatMutation.mutate({ conversationId: activeConversationId, text: content });
  };

  const displayItems = useMemo(() => buildDisplayItems(messages), [messages]);
  const toolLogs = runsQuery.data?.runs ?? [];

  if (!accountId) {
    return (
      <>
        <PageHeader title="Agent" />
        <EmptyState title="还没有接入微信账号" description="接入账号后，就可以在这里和 Agent 对话。" />
      </>
    );
  }

  const contactKind: 'contact' | 'group' = activeConversationType === 'group' ? 'group' : 'contact';

  return (
    <>
      <PageHeader
        title={
          <span className="wb-agent-heading">
            Agent
            <span className="wb-agent-status-inline">
              <i className={`wb-live-dot ${canChat ? 'on' : ''}`} />
              {toolsQuery.isLoading ? '连接中' : canChat ? '在线' : '未启用'}
              {provider?.model ? <span className="wb-agent-model-inline">{provider.model}</span> : null}
            </span>
          </span>
        }
        actions={
          <>
            <Button
              type={autoReply ? 'primary' : 'default'}
              className={`wb-auto-reply-btn ${autoReply ? 'on' : ''}`}
              icon={<PoweroffOutlined />}
              loading={autoReplyMutation.isPending}
              aria-pressed={autoReply}
              onClick={() => autoReplyMutation.mutate(!autoReply)}
            >
              自动回复{autoReply ? '已开启' : '已关闭'}
            </Button>
            <Button icon={<HistoryOutlined />} onClick={() => setDetailOpen(true)}>详情</Button>
          </>
        }
      />

      <div className="wb-stack">
        {toolsQuery.isSuccess && !canChat ? (
          <Alert type="info" showIcon message="Agent 当前未启用，请先在服务端配置模型后重试。" />
        ) : null}
        {toolsQuery.isLoading ? <LoadingBlock rows={2} /> : null}
        {toolsQuery.isError ? <ErrorState error={toolsQuery.error} onRetry={() => void toolsQuery.refetch()} /> : null}

        <div className="wb-card wb-agent-chat">
          <aside className="wb-agent-sessions" aria-label="聊天列表">
            <div className="wb-agent-sessions-head">
              <span>聊天</span>
              <span className="wb-agent-count">{chatEntries.length}</span>
            </div>
            <div className="wb-agent-sessions-list">
              {conversationsQuery.isLoading || sessionsQuery.isLoading ? (
                <div className="wb-center-pad"><Spin /></div>
              ) : conversationsQuery.isError || sessionsQuery.isError ? (
                <div className="wb-center-pad">
                  <Button size="small" onClick={() => { void conversationsQuery.refetch(); void sessionsQuery.refetch(); }}>重试加载</Button>
                </div>
              ) : chatEntries.length === 0 ? (
                <div className="wb-agent-no-sessions">
                  <div>还没有聊天</div>
                  <div className="wb-agent-no-sessions-sub">收到微信消息后会自动接入 Agent</div>
                </div>
              ) : (
                chatEntries.map((entry) => {
                  const active = entry.conversationId === selectedConversationId;
                  return (
                    <div key={entry.conversationId} className={`wb-agent-session ${active ? 'active' : ''}`}>
                      <button type="button" className="wb-agent-session-main" onClick={() => setSelectedConversationId(entry.conversationId)}>
                        <EntityAvatar
                          name={entry.name}
                          seed={entry.conversationId}
                          size={42}
                          accountId={accountId}
                          kind={entry.conversationType === 'group' ? 'group' : 'contact'}
                          target={entry.conversationId}
                        />
                        <span className="wb-agent-session-body">
                          <span className="wb-agent-session-top">
                            <span className="wb-agent-session-name">{entry.name}</span>
                            <span className="wb-agent-session-time">{formatRelative(entry.updatedAt)}</span>
                          </span>
                          <span className="wb-agent-session-sub">
                            {entry.preview
                              ? truncate(entry.preview, 24)
                              : entry.session
                                ? `${entry.conversationType === 'group' ? '群聊' : '私聊'} · ${entry.session.messageCount} 条消息`
                                : '等待消息'}
                          </span>
                        </span>
                      </button>
                      {active && entry.session ? (
                        <Popconfirm
                          title="删除这段对话？"
                          description="聊天记录会一起清除，无法恢复。"
                          okText="删除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => resetMutation.mutate(entry.session!.id)}
                        >
                          <Button className="wb-agent-session-delete" type="text" danger size="small" icon={<DeleteOutlined />} loading={resetMutation.isPending} aria-label="删除对话" />
                        </Popconfirm>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </aside>

          <section className="wb-agent-chat-main">
            {activeConversationId ? (
              <>
                <div className="wb-agent-chat-head">
                  <EntityAvatar
                    name={activeName || activeConversationId}
                    seed={activeConversationId}
                    size={42}
                    accountId={accountId}
                    kind={contactKind}
                    target={activeConversationId}
                  />
                  <div className="wb-agent-chat-title">
                    <div className="wb-chat-head-name">{activeName}</div>
                    <div className="wb-agent-chat-sub">
                      {activeConversationType === 'group' ? '群聊' : '微信好友'}
                      {activeSession ? ` · ${activeSession.messageCount} 条消息` : ''}
                    </div>
                  </div>
                </div>

                <div className="wb-chat-msgs wb-agent-msgs" ref={scrollRef}>
                  {selectedSession && messagesQuery.isLoading ? (
                    <div className="wb-center-pad"><Spin /></div>
                  ) : null}
                  {selectedSession && messagesQuery.isError ? (
                    <ErrorState error={messagesQuery.error} onRetry={() => void messagesQuery.refetch()} />
                  ) : null}
                  {!selectedSession && !chatMutation.isPending ? (
                    <div className="wb-agent-hello">
                      <EntityAvatar name={activeName || activeConversationId} seed={activeConversationId} size={58} accountId={accountId} kind={contactKind} target={activeConversationId} />
                      <div className="wb-agent-hello-title">还没有对话记录</div>
                      <div className="wb-agent-hello-sub">收到消息后会自动接入 Agent，也可以直接在下方发消息。</div>
                    </div>
                  ) : null}
                  {selectedSession && !messagesQuery.isLoading && displayItems.length === 0 ? (
                    <div className="wb-agent-hello">
                      <div className="wb-agent-hello-title">这段对话还是空的</div>
                      <div className="wb-agent-hello-sub">收到消息后会自动接入 Agent。</div>
                    </div>
                  ) : null}
                  {displayItems.map((item) => {
                    if (item.type === 'day') return <div className="wb-day-sep" key={item.key}>{item.label}</div>;
                    if (item.type === 'activity') {
                      const expanded = Boolean(expandedTools[item.key]);
                      const names = Array.from(new Set(item.tools.map((tool) => TOOL_TITLES[tool.name] || tool.name)));
                      return (
                        <div className="wb-tool-activity" key={item.key}>
                          <button type="button" className="wb-tool-activity-toggle" onClick={() => setExpandedTools((prev) => ({ ...prev, [item.key]: !prev[item.key] }))}>
                            <span>执行了 {item.tools.length} 个操作</span>
                            <span className="wb-tool-activity-names">{names.join('、')}</span>
                            <span className="wb-tool-activity-arrow">{expanded ? '收起' : '详情'}</span>
                          </button>
                          {expanded ? (
                            <div className="wb-tool-activity-list">
                              {item.tools.map((tool) => (
                                <div className="wb-tool-activity-item" key={tool.id}>
                                  <div className="wb-tool-activity-head">
                                    <strong>{TOOL_TITLES[tool.name] || tool.name}</strong>
                                    <Tag color={tool.ok ? 'success' : 'error'} bordered={false}>{tool.ok ? '成功' : '失败'}</Tag>
                                  </div>
                                  {tool.output ? <pre>{truncate(tool.output, 1600)}</pre> : null}
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      );
                    }
                    const outgoing = item.message.role === 'assistant';
                    return (
                      <div className={`wb-bubble-row ${outgoing ? 'out' : 'in'} has-sender`} key={item.key}>
                        {outgoing ? (
                          <EntityAvatar name={agentName} seed={accountId} size={32} accountId={accountId} kind="self" />
                        ) : (
                          <EntityAvatar name={activeName || activeConversationId} seed={activeConversationId} size={32} accountId={accountId} kind={contactKind} target={activeConversationId} />
                        )}
                        <div className="wb-bubble-wrap">
                          <div className="wb-sender">{outgoing ? agentName : activeName}</div>
                          <div className="wb-bubble">{item.message.content}</div>
                          <div className="wb-bubble-meta">{formatClock(item.message.createdAt)}</div>
                        </div>
                      </div>
                    );
                  })}
                  {chatMutation.isPending ? (
                    <div className="wb-bubble-row out has-sender">
                      <EntityAvatar name={agentName} seed={accountId} size={32} accountId={accountId} kind="self" />
                      <div className="wb-bubble-wrap">
                        <div className="wb-sender">{agentName}</div>
                        <div className="wb-bubble wb-typing-bubble"><i /><i /><i /></div>
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="wb-composer wb-agent-composer">
                  <ChatComposer
                    value={composerText}
                    onChange={setComposerText}
                    onSubmit={submitChat}
                    placeholder="在控制台问 Agent…"
                    maxLength={4000}
                    disabled={!canChat || chatMutation.isPending}
                    loading={chatMutation.isPending}
                  />
                </div>
              </>
            ) : (
              <div className="wb-agent-empty">
                <div className="wb-agent-empty-title">还没有聊天</div>
                <div className="wb-agent-empty-sub">收到微信消息后会自动接入 Agent。</div>
              </div>
            )}
          </section>
        </div>
      </div>

      <Drawer open={detailOpen} onClose={() => setDetailOpen(false)} title="Agent 详情" width={520}>
        <Segmented
          className="wb-agent-detail-tabs"
          block
          value={detailTab}
          onChange={(value) => setDetailTab(value as 'runs' | 'tools')}
          options={[
            { label: '运行记录', value: 'runs' },
            { label: `工具${tools.length ? ` · ${tools.length}` : ''}`, value: 'tools' },
          ]}
        />
        {detailTab === 'runs' ? (
          runsQuery.isLoading ? <Spin /> : runsQuery.isError ? <ErrorState error={runsQuery.error} onRetry={() => void runsQuery.refetch()} /> : toolLogs.length === 0 ? (
            <EmptyState title="暂无运行记录" description="发送消息后，这里会显示每次运行的结果。" />
          ) : (
            <div className="wb-run-list">
              {toolLogs.map((run) => {
                const status = RUN_STATUS[run.status];
                const name = nameFor(run.conversationId, run.senderName);
                return (
                  <div className="wb-run-item" key={run.id}>
                    <div className="wb-run-head">
                      <div className="wb-run-person">
                        <EntityAvatar name={name} seed={run.conversationId} size={34} accountId={accountId} kind={run.conversationType === 'group' ? 'group' : 'contact'} target={run.conversationId} />
                        <div>
                          <div className="wb-run-name">{name}</div>
                          <div className="wb-run-time">{formatRelative(run.createdAt)}</div>
                        </div>
                      </div>
                      <Tag color={status.color} bordered={false}>{status.label}</Tag>
                    </div>
                    <div className="wb-run-input">{truncate(run.input, 160)}</div>
                    {run.reply ? <div className="wb-run-reply">{truncate(run.reply, 200)}</div> : null}
                    {run.error || run.deliveryError ? <div className="wb-run-error">{truncate(run.error || run.deliveryError || '', 180)}</div> : null}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          toolsQuery.isLoading ? <Spin /> : toolsQuery.isError ? <ErrorState error={toolsQuery.error} onRetry={() => void toolsQuery.refetch()} /> : (
            <div className="wb-tool-list">
              {tools.map((tool) => (
                <div className="wb-tool-item" key={tool.name}>
                  <div className="wb-tool-title">{TOOL_TITLES[tool.name] || tool.name}</div>
                  <div className="wb-tool-desc">{tool.description}</div>
                </div>
              ))}
            </div>
          )
        )}
      </Drawer>
    </>
  );
}
