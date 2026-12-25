import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Input, Popconfirm, Segmented, Spin, Tag } from 'antd';
import { DeleteOutlined, HistoryOutlined, MessageOutlined, PoweroffOutlined, SmileOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatClock, formatRelative, formatShort, reasonText, truncate } from '@/lib/format';
import type { AgentChatResult, AgentMessage, AgentRun, AgentSession, AgentToolsResponse, ConversationSummary, Message, OutboxItem, StickerInfo } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, ErrorState, EntityAvatar, NoAccountState, PageHeader } from '@/components/ui';
import { ChatComposer } from '@/components/ChatComposer';
import { VideoPlayer } from '@/components/VideoPlayer';
import { AgentDetailsDrawer, AgentTranscript } from '@/components/AgentViews';

const KIND_LABEL: Record<string, string> = {
  image: '图片',
  file: '文件',
  voice: '语音',
  video: '视频',
  sticker: '表情',
  other: '其他消息',
  text: '',
};

/** 入站表情多数为 JPEG/GIF/WebP/PNG；动图表情可能是 MP4，视频解码失败时回退提示。 */
function StickerMedia({ message }: { message: Message }) {
  const [mode, setMode] = useState<'image' | 'video' | 'failed'>('image');
  const url = `/api/messages/${encodeURIComponent(message.id)}/media`;
  if (mode === 'failed') {
    return (
      <div className="wb-media-fallback">
        <a href={url} target="_blank" rel="noreferrer">[表情] 点击查看</a>
      </div>
    );
  }
  if (mode === 'video') {
    return (
      <video
        className="wb-sticker-video"
        src={url}
        autoPlay
        loop
        muted
        playsInline
        preload="metadata"
        onError={() => setMode('failed')}
      />
    );
  }
  return (
    <img
      className="wb-sticker-image"
      src={url}
      alt={message.content && message.content !== '[表情]' ? message.content : '表情包'}
      loading="lazy"
      draggable={false}
      onError={() => setMode('video')}
    />
  );
}

function MessageImage({ message }: { message: Message }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <div>[图片]</div>;
  const url = `/api/messages/${encodeURIComponent(message.id)}/media`;
  return (
    <a href={url} target="_blank" rel="noreferrer" title="查看原图" className="wb-media-link">
      <img
        src={url}
        alt="图片消息"
        loading="lazy"
        draggable={false}
        className="wb-media-image"
        onError={() => setFailed(true)}
      />
    </a>
  );
}

type ChatRow =
  | { type: 'day'; label: string; key: string }
  | { type: 'message'; message: Message }
  | { type: 'pending'; item: OutboxItem };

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

export function MessagesPage() {
  const { selectedId, selectedAccount } = useAppState();
  if (!selectedId || !selectedAccount) {
    return (
      <>
        <PageHeader title="消息" />
        <NoAccountState />
      </>
    );
  }
  return <MessagesContent key={selectedId} accountId={selectedId} accountName={selectedAccount.name} />;
}

function MessagesContent({ accountId, accountName }: { accountId: string; accountName: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [selectedConversation, setSelectedConversation] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [draft, setDraft] = useState('');
  const [agentDraft, setAgentDraft] = useState('');
  const [view, setView] = useState<'wechat' | 'agent'>('wechat');
  const [detailOpen, setDetailOpen] = useState(false);
  const [stickerOpen, setStickerOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickerPickerRef = useRef<HTMLDivElement>(null);

  const toolsQuery = useQuery({
    queryKey: ['agent', 'tools'],
    queryFn: () => api<AgentToolsResponse>('/api/agent/tools'),
  });
  const conversationsQuery = useQuery({
    queryKey: ['conversations', accountId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${accountId}&limit=200`),
  });
  const sessionsQuery = useQuery({
    queryKey: ['agent', 'sessions', accountId],
    queryFn: () => api<{ sessions: AgentSession[] }>(`/api/agent/sessions?accountId=${accountId}&limit=100`),
  });
  const conversations = useMemo(() => conversationsQuery.data?.conversations ?? [], [conversationsQuery.data]);
  const conversationMap = useMemo(() => new Map(conversations.map((item) => [item.conversationId, item])), [conversations]);
  const sessions = useMemo(() => sessionsQuery.data?.sessions ?? [], [sessionsQuery.data]);

  useEffect(() => {
    if (conversations.length === 0) {
      if (selectedConversation !== null) setSelectedConversation(null);
      return;
    }
    if (!selectedConversation || !conversations.some((item) => item.conversationId === selectedConversation)) {
      setSelectedConversation(conversations[0].conversationId);
    }
  }, [conversations, selectedConversation]);

  const selectedSession = useMemo(
    () => sessions.find((session) => session.conversationId === selectedConversation) ?? null,
    [sessions, selectedConversation],
  );

  useEffect(() => setStickerOpen(false), [selectedConversation]);
  useEffect(() => {
    if (!stickerOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!stickerPickerRef.current?.contains(event.target as Node)) setStickerOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [stickerOpen]);

  const messagesQuery = useQuery({
    queryKey: ['messages', accountId, selectedConversation],
    queryFn: () =>
      api<{ messages: Message[] }>(
        `/api/messages?accountId=${accountId}&conversationId=${encodeURIComponent(selectedConversation ?? '')}&limit=120`,
      ),
    enabled: Boolean(selectedConversation),
  });
  const outboxQuery = useQuery({
    queryKey: ['outbox', 'account-recent', accountId],
    queryFn: () => api<{ items: OutboxItem[] }>(`/api/outbox?accountId=${accountId}&limit=200`),
    enabled: Boolean(selectedConversation),
  });
  const agentMessagesQuery = useQuery({
    queryKey: ['agent', 'messages', selectedSession?.id],
    queryFn: () => api<{ messages: AgentMessage[] }>(`/api/agent/sessions/${encodeURIComponent(selectedSession!.id)}/messages?limit=200`),
    enabled: Boolean(selectedSession?.id),
  });
  const stickersQuery = useQuery({
    queryKey: ['stickers', accountId],
    queryFn: () => api<{ items: StickerInfo[]; supported: boolean }>(`/api/stickers?accountId=${encodeURIComponent(accountId)}`),
    enabled: stickerOpen,
  });
  const runsQuery = useQuery({
    queryKey: ['agent', 'runs', accountId],
    queryFn: () => api<{ runs: AgentRun[] }>(`/api/agent/runs?accountId=${encodeURIComponent(accountId)}&limit=30`),
    enabled: detailOpen,
  });

  const messages = messagesQuery.data?.messages ?? [];
  const agentMessages = agentMessagesQuery.data?.messages ?? [];
  const tools = toolsQuery.data?.tools ?? [];
  const provider = toolsQuery.data?.provider;
  const autoReply = toolsQuery.data?.autoReply ?? true;
  const canChat = Boolean(toolsQuery.data?.enabled);

  const visibleMessages = useMemo(() => {
    const outbound = messages.filter((item) => item.direction === 'out' && item.isSelf);
    return messages.filter((item) => {
      if (!item.isSelf || item.direction === 'out') return true;
      // 兼容历史数据：自己发的回声若已有匹配的出站记录，仅显示出站气泡，避免同一消息左右各出现一次。
      return !outbound.some(
        (sent) =>
          sent.kind === item.kind &&
          (item.kind !== 'text' || sent.content === item.content) &&
          Math.abs(sent.createdAt - item.createdAt) <= 30_000,
      );
    });
  }, [messages]);
  const pending = useMemo(
    () =>
      (outboxQuery.data?.items ?? [])
        .filter((item) => item.conversationId === selectedConversation && (item.status === 'pending' || item.status === 'sending'))
        .sort((a, b) => a.createdAt - b.createdAt),
    [outboxQuery.data, selectedConversation],
  );

  const currentConversation = conversations.find((item) => item.conversationId === selectedConversation) ?? null;
  const filteredConversations = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    if (!keyword) return conversations;
    return conversations.filter(
      (item) =>
        item.name.toLowerCase().includes(keyword) ||
        item.conversationId.toLowerCase().includes(keyword) ||
        item.lastMessage.content.toLowerCase().includes(keyword),
    );
  }, [conversations, filter]);

  const refreshAgent = () => {
    void queryClient.invalidateQueries({ queryKey: ['agent', 'sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['agent', 'messages'] });
    void queryClient.invalidateQueries({ queryKey: ['agent', 'runs'] });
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

  const sendMutation = useMutation({
    mutationFn: (text: string) =>
      api('/api/messages/send', { method: 'POST', body: { accountId, conversationId: selectedConversation, text } }),
    onSuccess: () => {
      setDraft('');
      toast.success('已进入发送队列，系统会按额度与间隔投递');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const stickerSendMutation = useMutation({
    mutationFn: (sticker: StickerInfo) =>
      api('/api/stickers/send', {
        method: 'POST',
        body: { accountId, conversationId: selectedConversation, stickerId: sticker.id, ...(sticker.pack ? { stickerPack: sticker.pack } : {}) },
      }),
    onSuccess: () => {
      setStickerOpen(false);
      toast.success('表情已进入发送队列');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const agentChatMutation = useMutation({
    mutationFn: (payload: { conversationId: string; text: string }) =>
      api<{ result: AgentChatResult }>('/api/agent/chat', {
        method: 'POST',
        body: { ...payload, deliver: false, accountId },
      }),
    onSuccess: () => {
      setAgentDraft('');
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
      toast.success('Agent 记录已清除');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submit = () => {
    const text = draft.trim();
    if (!text || !selectedConversation || sendMutation.isPending) return;
    sendMutation.mutate(text);
  };

  const submitAgent = () => {
    const text = agentDraft.trim();
    if (!text || !selectedConversation || !canChat || agentChatMutation.isPending) return;
    agentChatMutation.mutate({ conversationId: selectedConversation, text });
  };

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [selectedConversation, view, messages.length, pending.length, agentMessages.length, agentMessagesQuery.dataUpdatedAt, agentChatMutation.isPending]);

  const rows = useMemo<ChatRow[]>(() => {
    const result: ChatRow[] = [];
    let lastDay = '';
    for (const message of visibleMessages) {
      const label = dayLabel(message.createdAt);
      if (label !== lastDay) {
        result.push({ type: 'day', label, key: `day-${message.id}` });
        lastDay = label;
      }
      result.push({ type: 'message', message });
    }
    for (const item of pending) result.push({ type: 'pending', item });
    return result;
  }, [visibleMessages, pending]);

  const headerActions = (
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
      <Button icon={<HistoryOutlined />} onClick={() => setDetailOpen(true)}>Agent 详情</Button>
    </>
  );

  const resolveName = (conversationId: string, fallback?: string | null) =>
    conversationMap.get(conversationId)?.name || fallback || (conversationId === 'filehelper' ? '文件传输助手' : conversationId);

  if (conversationsQuery.isLoading) {
    return (
      <>
        <PageHeader title="消息" actions={headerActions} />
        <div className="wb-card wb-card-pad" style={{ display: 'grid', placeItems: 'center', minHeight: 320 }}>
          <Spin />
        </div>
      </>
    );
  }
  if (conversationsQuery.error) {
    return (
      <>
        <PageHeader title="消息" actions={headerActions} />
        <ErrorState error={conversationsQuery.error} onRetry={() => void conversationsQuery.refetch()} />
      </>
    );
  }

  return (
    <>
      <PageHeader title="消息" actions={headerActions} />

      {conversations.length === 0 ? (
        <div className="wb-card">
          <EmptyState
            icon={<MessageOutlined />}
            title="还没有会话"
            description="收到第一条微信消息后，会话会出现在这里，并自动接入 Agent。"
          />
        </div>
      ) : (
        <div className="wb-card wb-chat">
          <div className="wb-chat-list">
            <div className="wb-chat-search">
              <Input
                allowClear
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="搜索会话或消息内容"
                prefix={<MessageOutlined style={{ color: '#9baca5' }} />}
              />
            </div>
            <div className="wb-chat-items">
              {filteredConversations.length === 0 ? (
                <div className="wb-muted" style={{ fontSize: 13.5, padding: '18px 10px' }}>
                  没有匹配的会话
                </div>
              ) : (
                filteredConversations.map((item) => (
                  <button
                    type="button"
                    key={item.conversationId}
                    className={`wb-conv ${item.conversationId === selectedConversation ? 'active' : ''}`}
                    onClick={() => setSelectedConversation(item.conversationId)}
                  >
                    <EntityAvatar
                      name={item.name}
                      seed={item.conversationId}
                      size={40}
                      accountId={accountId}
                      kind={item.conversationType === 'group' ? 'group' : 'contact'}
                      target={item.conversationId}
                    />
                    <span className="wb-conv-body">
                      <span className="wb-conv-top">
                        <span className="wb-conv-name">{item.name}</span>
                        <span className="wb-conv-time">{formatRelative(item.lastAt)}</span>
                      </span>
                      <span className="wb-conv-last" style={{ display: 'block' }}>
                        {item.lastMessage.direction === 'out' ? '我：' : ''}
                        {truncate(item.lastMessage.content || `[${KIND_LABEL[item.lastMessage.kind] || '消息'}]`, 30)}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="wb-chat-main">
            {currentConversation ? (
              <>
                <div className="wb-chat-head">
                  <div className="wb-chat-head-info">
                    <EntityAvatar
                      name={currentConversation.name}
                      seed={currentConversation.conversationId}
                      size={42}
                      accountId={accountId}
                      kind={currentConversation.conversationType === 'group' ? 'group' : 'contact'}
                      target={currentConversation.conversationId}
                    />
                    <div style={{ minWidth: 0 }}>
                      <div className="wb-chat-head-name">
                        {currentConversation.name}
                        <Tag bordered={false} style={{ marginLeft: 8, fontWeight: 500 }}>
                          {currentConversation.conversationType === 'group' ? '群聊' : '私聊'}
                        </Tag>
                      </div>
                      <div className="wb-chat-head-id">{currentConversation.conversationId}</div>
                    </div>
                  </div>
                  <Segmented
                    className="wb-chat-view-switch"
                    size="small"
                    value={view}
                    onChange={(value) => setView(value as 'wechat' | 'agent')}
                    options={[
                      { label: '聊天', value: 'wechat' },
                      { label: 'Agent', value: 'agent' },
                    ]}
                  />
                </div>

                {view === 'agent' ? (
                  <div className="wb-agent-view-bar">
                    <div className="wb-agent-status-inline">
                      <i className={`wb-live-dot ${canChat ? 'on' : ''}`} />
                      {toolsQuery.isLoading ? '连接中' : canChat ? 'Agent 在线' : 'Agent 未启用'}
                      {provider?.model ? <span className="wb-agent-model-inline">{provider.model}</span> : null}
                      {selectedSession ? <span className="wb-agent-model-inline">{selectedSession.messageCount} 条消息</span> : null}
                    </div>
                    {selectedSession ? (
                      <Popconfirm
                        title="清除这段 Agent 记录？"
                        description="Agent 对话记录会一起清除，微信聊天记录不受影响。"
                        okText="清除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => resetMutation.mutate(selectedSession.id)}
                      >
                        <Button type="text" danger size="small" icon={<DeleteOutlined />} loading={resetMutation.isPending}>
                          清除记录
                        </Button>
                      </Popconfirm>
                    ) : null}
                  </div>
                ) : null}

                <div className={`wb-chat-msgs ${view === 'agent' ? 'wb-agent-msgs' : ''}`} ref={scrollRef}>
                  {view === 'wechat' ? (
                    messagesQuery.isLoading ? (
                      <div style={{ display: 'grid', placeItems: 'center', padding: 24 }}>
                        <Spin />
                      </div>
                    ) : messagesQuery.error ? (
                      <div className="wb-muted">消息加载失败：{errorMessage(messagesQuery.error)}</div>
                    ) : rows.length === 0 ? (
                      <div className="wb-muted" style={{ fontSize: 13.5, textAlign: 'center', marginTop: 28 }}>
                        这个会话还没有消息
                      </div>
                    ) : (
                      rows.map((row) => {
                        if (row.type === 'day') {
                          return (
                            <div className="wb-day-sep" key={row.key}>
                              {row.label}
                            </div>
                          );
                        }
                        if (row.type === 'pending') {
                          return (
                            <div className="wb-bubble-row out pending" key={`pending-${row.item.id}`}>
                              <div className="wb-bubble-wrap">
                                <div className="wb-bubble">{row.item.content}</div>
                                <div className="wb-bubble-meta">
                                  <Tag color="gold" bordered={false} style={{ marginInlineEnd: 0 }}>
                                    {row.item.status === 'sending' ? '发送中' : '排队中'}
                                  </Tag>
                                  <span>{reasonText(row.item)}</span>
                                  <span>预计 {formatShort(row.item.nextAttemptAt)}</span>
                                </div>
                              </div>
                            </div>
                          );
                        }
                        const item = row.message;
                        const outgoing = item.direction === 'out' || item.isSelf;
                        const isGroupInbound = !outgoing && currentConversation.conversationType === 'group';
                        const body = item.kind === 'text' ? item.content : `[${KIND_LABEL[item.kind] ?? '消息'}]`;
                        const hasImagePreview = item.kind === 'image' && Boolean(item.externalId || item.mediaPath);
                        const hasVideoPreview = item.kind === 'video' && Boolean(item.externalId || item.mediaPath);
                        const hasStickerPreview = item.kind === 'sticker' && Boolean(item.externalId || item.mediaPath);
                        const hasMediaPreview = hasImagePreview || hasVideoPreview || hasStickerPreview;
                        const mediaCaption = hasMediaPreview && item.kind !== 'sticker' && !/^\[(图片|视频)\](?:\s|$)/.test(item.content.trim()) ? item.content : '';
                        return (
                          <div className={`wb-bubble-row ${outgoing ? 'out' : 'in'}${isGroupInbound ? ' has-sender' : ''}`} key={item.id}>
                            {outgoing ? (
                              <EntityAvatar name={accountName} seed={accountId} size={32} accountId={accountId} kind="self" />
                            ) : isGroupInbound ? (
                              <EntityAvatar name={item.senderName || '群成员'} seed={item.senderId} size={32} accountId={accountId} kind="contact" target={item.senderId} />
                            ) : (
                              <EntityAvatar name={currentConversation.name} seed={currentConversation.conversationId} size={32} accountId={accountId} kind="contact" target={currentConversation.conversationId} />
                            )}
                            <div className="wb-bubble-wrap">
                              {isGroupInbound ? <div className="wb-sender">{item.senderName || item.senderId}</div> : null}
                              <div className={hasStickerPreview ? 'wb-sticker-message' : hasMediaPreview ? 'wb-media-message' : 'wb-bubble'}>
                                {hasStickerPreview ? (
                                  <StickerMedia message={item} />
                                ) : hasMediaPreview ? (
                                  <>
                                    {hasImagePreview ? <MessageImage message={item} /> : <VideoPlayer src={`/api/messages/${encodeURIComponent(item.id)}/media`} />}
                                    {mediaCaption ? <div className="wb-media-caption">{mediaCaption}</div> : null}
                                  </>
                                ) : (
                                  <div>{body}</div>
                                )}
                              </div>
                              <div className="wb-bubble-meta">
                                <span>{formatClock(item.createdAt)}</span>
                                {item.kind !== 'text' ? <span className="wb-kind-chip">{KIND_LABEL[item.kind] ?? '消息'}</span> : null}
                              </div>
                            </div>
                          </div>
                        );
                      })
                    )
                  ) : (
                    <AgentTranscript
                      messages={agentMessages}
                      pending={agentChatMutation.isPending}
                      hasSession={Boolean(selectedSession)}
                      loading={Boolean(selectedSession) && agentMessagesQuery.isLoading}
                      error={agentMessagesQuery.error ?? null}
                      onRetry={() => void agentMessagesQuery.refetch()}
                      accountId={accountId}
                      agentName={accountName}
                      contactName={currentConversation.name}
                      contactKind={currentConversation.conversationType === 'group' ? 'group' : 'contact'}
                      conversationId={currentConversation.conversationId}
                    />
                  )}
                </div>

                <div className="wb-composer">
                  {view === 'wechat' ? (
                    <ChatComposer
                      value={draft}
                      onChange={setDraft}
                      onSubmit={submit}
                      placeholder="输入要发送的消息…"
                      maxLength={4000}
                      loading={sendMutation.isPending}
                      leftExtra={
                        <div className="wb-sticker-trigger" ref={stickerPickerRef}>
                          <Button
                            type="text"
                            size="small"
                            className="wb-sticker-btn"
                            icon={<SmileOutlined />}
                            onClick={() => setStickerOpen((open) => !open)}
                            aria-expanded={stickerOpen}
                            aria-haspopup="dialog"
                          >
                            表情包
                          </Button>
                          {stickerOpen ? (
                            <div className="wb-sticker-pop" role="dialog" aria-label="选择表情包">
                              <div className="wb-sticker-pop-head">
                                <span>已保存表情</span>
                                {stickersQuery.data ? <span className="wb-sticker-pop-count">{stickersQuery.data.items.length}</span> : null}
                              </div>
                              {stickersQuery.isLoading ? (
                                <div className="wb-sticker-pop-state"><Spin size="small" /></div>
                              ) : stickersQuery.isError ? (
                                <div className="wb-sticker-pop-state">
                                  表情包加载失败
                                  <Button size="small" type="text" onClick={() => void stickersQuery.refetch()}>重试</Button>
                                </div>
                              ) : stickersQuery.data && !stickersQuery.data.supported ? (
                                <div className="wb-sticker-pop-state">当前适配器不支持表情包</div>
                              ) : (stickersQuery.data?.items ?? []).length === 0 ? (
                                <div className="wb-sticker-pop-state">还没有已保存的表情包</div>
                              ) : (
                                <div className="wb-sticker-grid">
                                  {(stickersQuery.data?.items ?? []).map((sticker, index) => (
                                    <button
                                      type="button"
                                      key={sticker.id}
                                      className="wb-sticker-item"
                                      title={sticker.caption || `表情 ${index + 1}`}
                                      aria-label={`发送表情 ${sticker.caption || index + 1}`}
                                      disabled={stickerSendMutation.isPending}
                                      onClick={() => stickerSendMutation.mutate(sticker)}
                                    >
                                      <img
                                        src={`/api/stickers/${encodeURIComponent(sticker.id)}/preview?accountId=${encodeURIComponent(accountId)}`}
                                        alt={sticker.caption || `表情 ${index + 1}`}
                                        loading="lazy"
                                        draggable={false}
                                        onError={(event) => { event.currentTarget.style.visibility = 'hidden'; }}
                                      />
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : null}
                        </div>
                      }
                    />
                  ) : (
                    <ChatComposer
                      value={agentDraft}
                      onChange={setAgentDraft}
                      onSubmit={submitAgent}
                      placeholder={canChat ? '在控制台问 Agent…' : 'Agent 未启用'}
                      maxLength={4000}
                      disabled={!canChat || agentChatMutation.isPending}
                      loading={agentChatMutation.isPending}
                    />
                  )}
                </div>
              </>
            ) : (
              <EmptyState title="选择一个会话" description="从左侧列表选择会话查看消息记录。" />
            )}
          </div>
        </div>
      )}

      <AgentDetailsDrawer
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        accountId={accountId}
        runs={runsQuery.data?.runs ?? []}
        tools={tools}
        runsLoading={runsQuery.isLoading}
        toolsLoading={toolsQuery.isLoading}
        runsError={runsQuery.error ?? null}
        toolsError={toolsQuery.error ?? null}
        onRetryRuns={() => void runsQuery.refetch()}
        onRetryTools={() => void toolsQuery.refetch()}
        resolveName={resolveName}
      />
    </>
  );
}
