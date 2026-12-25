import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Drawer, Input, Modal, Popconfirm, Spin, Switch, Tag, Tooltip } from 'antd';
import {
  DeleteOutlined,
  HistoryOutlined,
  InfoCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SendOutlined,
  ToolOutlined,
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
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [newConversationId, setNewConversationId] = useState<string | null>(null);
  const [composerText, setComposerText] = useState('');
  const [deliver, setDeliver] = useState(false);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [customConversationId, setCustomConversationId] = useState('');
  const [toolsOpen, setToolsOpen] = useState(false);
  const [runsOpen, setRunsOpen] = useState(false);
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
  const messagesQuery = useQuery({
    queryKey: ['agent', 'messages', selectedSessionId],
    queryFn: () => api<{ messages: AgentMessage[] }>(`/api/agent/sessions/${encodeURIComponent(selectedSessionId!)}/messages?limit=200`),
    enabled: Boolean(selectedSessionId),
  });
  const runsQuery = useQuery({
    queryKey: ['agent', 'runs', accountId],
    queryFn: () => api<{ runs: AgentRun[] }>(`/api/agent/runs?${accountId ? `accountId=${encodeURIComponent(accountId)}&` : ''}limit=30`),
    enabled: Boolean(accountId),
  });

  const conversations = useMemo(() => conversationsQuery.data?.conversations ?? [], [conversationsQuery.data]);
  const conversationMap = useMemo(() => new Map(conversations.map((item) => [item.conversationId, item])), [conversations]);
  const sessions = useMemo(() => sessionsQuery.data?.sessions ?? [], [sessionsQuery.data]);
  const messages = useMemo(() => messagesQuery.data?.messages ?? [], [messagesQuery.data]);
  const tools = toolsQuery.data?.tools ?? [];
  const provider = toolsQuery.data?.provider;
  const canChat = Boolean(toolsQuery.data?.enabled);

  const nameFor = (conversationId: string, fallback?: string | null) =>
    conversationMap.get(conversationId)?.name || fallback || (conversationId === 'filehelper' ? '文件传输助手' : conversationId);
  const agentName = selectedAccount?.nickname || selectedAccount?.name || '微信桥';
  const activeSession = sessions.find((session) => session.id === selectedSessionId) ?? null;
  const activeConversationId = activeSession?.conversationId ?? newConversationId;
  const activeConversationType = activeSession?.conversationType ?? (activeConversationId ? conversationMap.get(activeConversationId)?.conversationType ?? 'private' : 'private');
  const activeName = activeConversationId ? nameFor(activeConversationId) : null;

  useEffect(() => {
    if (!selectedSessionId && !newConversationId && sessions.length > 0) setSelectedSessionId(sessions[0].id);
  }, [sessions, selectedSessionId, newConversationId]);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [selectedSessionId, newConversationId, messages.length, messagesQuery.dataUpdatedAt]);

  const refreshAgent = () => {
    void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['agent', 'messages'] });
    void queryClient.invalidateQueries({ queryKey: ['agent', 'runs'] });
    void queryClient.invalidateQueries({ queryKey: ['outbox'] });
  };

  const chatMutation = useMutation({
    mutationFn: (payload: { conversationId: string; text: string; deliver: boolean }) =>
      api<{ result: AgentChatResult }>('/api/agent/chat', {
        method: 'POST',
        body: { ...payload, ...(accountId ? { accountId } : {}) },
      }),
    onSuccess: (data) => {
      setComposerText('');
      setNewConversationId(null);
      setSelectedSessionId(data.result.sessionId);
      if (data.result.deliveryError) toast.warning(`Agent 已回复，但发送到微信失败：${data.result.deliveryError}`);
      else if (data.result.outboxId) toast.success('回复已进入微信发送队列');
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
      toast.success('对话已删除');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submitChat = () => {
    const content = composerText.trim();
    if (!content || !activeConversationId || chatMutation.isPending) return;
    chatMutation.mutate({ conversationId: activeConversationId, text: content, deliver });
  };

  const openNewChat = () => {
    setCustomConversationId('');
    setNewChatOpen(true);
  };
  const startConversation = (conversationId: string) => {
    if (!conversationId.trim()) return;
    setSelectedSessionId(null);
    setNewConversationId(conversationId.trim());
    setComposerText('');
    setNewChatOpen(false);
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
        title="Agent"
        actions={
          <>
            <Button icon={<ToolOutlined />} onClick={() => setToolsOpen(true)}>
              工具 {tools.length ? `· ${tools.length}` : ''}
            </Button>
            <Button icon={<HistoryOutlined />} onClick={() => setRunsOpen(true)}>
              运行记录
            </Button>
            <Button icon={<ReloadOutlined />} loading={sessionsQuery.isFetching} onClick={() => { refreshAgent(); void toolsQuery.refetch(); }} aria-label="刷新" />
          </>
        }
      />

      <div className="wb-stack">
        <div className="wb-agent-topbar">
          <div className="wb-agent-state">
            <span className={`wb-live-dot ${canChat ? 'on' : ''}`} />
            <span className="wb-agent-state-title">{canChat ? 'Agent 在线' : 'Agent 未启用'}</span>
            {provider?.model ? <span className="wb-agent-model">{provider.model}</span> : null}
          </div>
          <Button type="primary" icon={<PlusOutlined />} onClick={openNewChat} disabled={!canChat}>
            新对话
          </Button>
        </div>

        {!canChat ? (
          <Alert type="info" showIcon message="Agent 当前未启用，请先在服务端配置模型后重试。" />
        ) : null}
        {toolsQuery.isLoading ? <LoadingBlock rows={2} /> : null}
        {toolsQuery.isError ? <ErrorState error={toolsQuery.error} onRetry={() => void toolsQuery.refetch()} /> : null}

        <div className="wb-card wb-agent-chat">
          <aside className="wb-agent-sessions" aria-label="对话列表">
            <div className="wb-agent-sessions-head">
              <span>对话</span>
              <span className="wb-agent-count">{sessions.length}</span>
            </div>
            <div className="wb-agent-sessions-list">
              {sessionsQuery.isLoading ? (
                <div className="wb-center-pad"><Spin /></div>
              ) : sessionsQuery.isError ? (
                <div className="wb-center-pad"><Button size="small" onClick={() => void sessionsQuery.refetch()}>重试加载</Button></div>
              ) : sessions.length === 0 ? (
                <div className="wb-agent-no-sessions">
                  <div>还没有对话</div>
                  <Button type="link" onClick={openNewChat} disabled={!canChat}>开始新对话</Button>
                </div>
              ) : (
                sessions.map((session) => {
                  const active = session.id === selectedSessionId && !newConversationId;
                  const item = conversationMap.get(session.conversationId);
                  const name = nameFor(session.conversationId);
                  return (
                    <div key={session.id} className={`wb-agent-session ${active ? 'active' : ''}`}>
                      <button type="button" className="wb-agent-session-main" onClick={() => { setSelectedSessionId(session.id); setNewConversationId(null); }}>
                        <EntityAvatar
                          name={name}
                          seed={session.conversationId}
                          size={42}
                          accountId={accountId}
                          kind={session.conversationType === 'group' ? 'group' : 'contact'}
                          target={session.conversationId}
                        />
                        <span className="wb-agent-session-body">
                          <span className="wb-agent-session-top">
                            <span className="wb-agent-session-name">{name}</span>
                            <span className="wb-agent-session-time">{formatRelative(session.updatedAt)}</span>
                          </span>
                          <span className="wb-agent-session-sub">
                            {item?.lastMessage?.content ? truncate(item.lastMessage.content, 24) : `${session.conversationType === 'group' ? '群聊' : '私聊'} · ${session.messageCount} 条消息`}
                          </span>
                        </span>
                      </button>
                      {active ? (
                        <Popconfirm
                          title="删除这段对话？"
                          description="聊天记录会一起清除，无法恢复。"
                          okText="删除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => resetMutation.mutate(session.id)}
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
                      {activeSession ? ` · ${activeSession.messageCount} 条消息` : ' · 新对话'}
                    </div>
                  </div>
                </div>

                <div className="wb-chat-msgs wb-agent-msgs" ref={scrollRef}>
                  {selectedSessionId && messagesQuery.isLoading ? (
                    <div className="wb-center-pad"><Spin /></div>
                  ) : null}
                  {selectedSessionId && messagesQuery.isError ? (
                    <ErrorState error={messagesQuery.error} onRetry={() => void messagesQuery.refetch()} />
                  ) : null}
                  {!selectedSessionId && !chatMutation.isPending ? (
                    <div className="wb-agent-hello">
                      <EntityAvatar name={activeName || activeConversationId} seed={activeConversationId} size={58} accountId={accountId} kind={contactKind} target={activeConversationId} />
                      <div className="wb-agent-hello-title">和 {activeName} 开始一段新对话</div>
                      <div className="wb-agent-hello-sub">可以直接提问，也可以让 Agent 帮你查看或发送微信消息。</div>
                    </div>
                  ) : null}
                  {selectedSessionId && !messagesQuery.isLoading && displayItems.length === 0 ? (
                    <div className="wb-agent-hello">
                      <div className="wb-agent-hello-title">这段对话还是空的</div>
                      <div className="wb-agent-hello-sub">在下方输入一条消息开始聊天。</div>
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
                      <div className={`wb-bubble-row ${outgoing ? 'out' : 'in'}`} key={item.key}>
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
                    <div className="wb-bubble-row out">
                      <EntityAvatar name={agentName} seed={accountId} size={32} accountId={accountId} kind="self" />
                      <div className="wb-bubble-wrap">
                        <div className="wb-sender">{agentName}</div>
                        <div className="wb-bubble wb-typing-bubble"><i /><i /><i /></div>
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="wb-composer wb-agent-composer">
                  <Input.TextArea
                    value={composerText}
                    onChange={(event) => setComposerText(event.target.value)}
                    placeholder={activeName ? `给 ${activeName} 发消息…` : '输入消息…'}
                    autoSize={{ minRows: 2, maxRows: 5 }}
                    maxLength={4000}
                    variant="borderless"
                    disabled={!canChat || chatMutation.isPending}
                    style={{ padding: '2px 4px', background: 'transparent', resize: 'none' }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        submitChat();
                      }
                    }}
                  />
                  <div className="wb-agent-composer-foot">
                    <div className="wb-agent-deliver">
                      <Switch size="small" checked={deliver} onChange={setDeliver} disabled={!canChat || chatMutation.isPending} />
                      <span>同步发送到微信</span>
                      <Tooltip title="开启后，Agent 的回复会进入发送队列并按微信发送规则投递；关闭则只在控制台查看。">
                        <InfoCircleOutlined className="wb-agent-info" />
                      </Tooltip>
                    </div>
                    <Button
                      type="primary"
                      icon={<SendOutlined />}
                      loading={chatMutation.isPending}
                      disabled={!canChat || !composerText.trim()}
                      onClick={submitChat}
                    >
                      发送
                    </Button>
                  </div>
                </div>
              </>
            ) : (
              <div className="wb-agent-empty">
                <div className="wb-agent-empty-icon"><SendOutlined /></div>
                <div className="wb-agent-empty-title">想聊点什么？</div>
                <div className="wb-agent-empty-sub">选择一个微信会话，让 Agent 帮你处理消息。</div>
                <Button type="primary" icon={<PlusOutlined />} onClick={openNewChat} disabled={!canChat}>
                  开始新对话
                </Button>
              </div>
            )}
          </section>
        </div>
      </div>

      <Modal
        open={newChatOpen}
        title="开始新对话"
        footer={null}
        onCancel={() => setNewChatOpen(false)}
        destroyOnHidden
        width={520}
      >
        <div className="wb-agent-picker">
          {conversationsQuery.isLoading ? (
            <div className="wb-center-pad"><Spin /></div>
          ) : conversations.length === 0 ? (
            <div className="wb-agent-picker-empty">还没有微信会话，可以先在下面输入会话 ID。</div>
          ) : (
            conversations.map((item) => (
              <button type="button" key={item.conversationId} className="wb-agent-picker-item" onClick={() => startConversation(item.conversationId)}>
                <EntityAvatar name={item.name} seed={item.conversationId} size={40} accountId={accountId} kind={item.conversationType === 'group' ? 'group' : 'contact'} target={item.conversationId} />
                <span className="wb-agent-session-body">
                  <span className="wb-agent-session-name">{item.name}</span>
                  <span className="wb-agent-session-sub">{item.conversationType === 'group' ? '群聊' : '微信好友'} · {truncate(item.lastMessage?.content || '暂无消息', 28)}</span>
                </span>
              </button>
            ))
          )}
          <div className="wb-agent-picker-custom">
            <Input
              value={customConversationId}
              onChange={(event) => setCustomConversationId(event.target.value)}
              placeholder="或输入会话 ID（如 filehelper）"
              onPressEnter={() => startConversation(customConversationId)}
            />
            <Button onClick={() => startConversation(customConversationId)} disabled={!customConversationId.trim()}>开始</Button>
          </div>
        </div>
      </Modal>

      <Drawer open={toolsOpen} onClose={() => setToolsOpen(false)} title={`Agent 工具（${tools.length}）`} width={540}>
        {toolsQuery.isLoading ? <Spin /> : toolsQuery.isError ? <ErrorState error={toolsQuery.error} onRetry={() => void toolsQuery.refetch()} /> : (
          <div className="wb-tool-list">
            {tools.map((tool) => (
              <div className="wb-tool-item" key={tool.name}>
                <div className="wb-tool-item-head">
                  <div>
                    <div className="wb-tool-title">{TOOL_TITLES[tool.name] || tool.name}</div>
                    <div className="wb-tool-code">{tool.name}</div>
                  </div>
                  <Tag bordered={false} color={tool.source === 'wx-bridge' ? 'cyan' : 'purple'}>{tool.source === 'wx-bridge' ? '微信能力' : '基础工具'}</Tag>
                </div>
                <div className="wb-tool-desc">{tool.description}</div>
              </div>
            ))}
          </div>
        )}
      </Drawer>

      <Drawer open={runsOpen} onClose={() => setRunsOpen(false)} title="运行记录" width={560}>
        {runsQuery.isLoading ? <Spin /> : runsQuery.isError ? <ErrorState error={runsQuery.error} onRetry={() => void runsQuery.refetch()} /> : toolLogs.length === 0 ? (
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
        )}
      </Drawer>
    </>
  );
}
