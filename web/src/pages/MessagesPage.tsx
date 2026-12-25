import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Input, Spin, Tag } from 'antd';
import { MessageOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatClock, formatRelative, formatShort, reasonText, truncate } from '@/lib/format';
import type { ConversationSummary, Message, OutboxItem } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, ErrorState, EntityAvatar, NoAccountState, PageHeader } from '@/components/ui';
import { ChatComposer } from '@/components/ChatComposer';

const KIND_LABEL: Record<string, string> = {
  image: '图片',
  file: '文件',
  voice: '语音',
  video: '视频',
  other: '其他消息',
  text: '',
};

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

function MessageVideo({ message }: { message: Message }) {
  const [failed, setFailed] = useState(false);
  const url = `/api/messages/${encodeURIComponent(message.id)}/media`;
  if (failed) {
    return (
      <div className="wb-media-fallback">
        <a href={url} target="_blank" rel="noreferrer">[视频] 点击打开</a>
      </div>
    );
  }
  return (
    <video
      className="wb-media-video"
      src={url}
      controls
      playsInline
      preload="metadata"
      onError={() => setFailed(true)}
    />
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
  const scrollRef = useRef<HTMLDivElement>(null);

  const conversationsQuery = useQuery({
    queryKey: ['conversations', accountId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${accountId}&limit=200`),
  });
  const conversations = useMemo(() => conversationsQuery.data?.conversations ?? [], [conversationsQuery.data]);

  useEffect(() => {
    if (conversations.length === 0) {
      if (selectedConversation !== null) setSelectedConversation(null);
      return;
    }
    if (!selectedConversation || !conversations.some((item) => item.conversationId === selectedConversation)) {
      setSelectedConversation(conversations[0].conversationId);
    }
  }, [conversations, selectedConversation]);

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

  const messages = messagesQuery.data?.messages ?? [];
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

  const submit = () => {
    const text = draft.trim();
    if (!text || !selectedConversation || sendMutation.isPending) return;
    sendMutation.mutate(text);
  };

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [selectedConversation, messages.length, pending.length]);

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

  if (conversationsQuery.isLoading) {
    return (
      <>
        <PageHeader title="消息" />
        <div className="wb-card wb-card-pad" style={{ display: 'grid', placeItems: 'center', minHeight: 320 }}>
          <Spin />
        </div>
      </>
    );
  }
  if (conversationsQuery.error) {
    return (
      <>
        <PageHeader title="消息" />
        <ErrorState error={conversationsQuery.error} onRetry={() => void conversationsQuery.refetch()} />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="消息"

      />

      {conversations.length === 0 ? (
        <div className="wb-card">
          <EmptyState
            icon={<MessageOutlined />}
            title="还没有会话"
            description="收到第一条微信消息后，会话会出现在这里。"
            action={
              <Link to="/rules">
                <Button type="primary">配置自动回复</Button>
              </Link>
            }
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

                <div className="wb-chat-msgs" ref={scrollRef}>
                  {messagesQuery.isLoading ? (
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
                      const hasMediaPreview = hasImagePreview || hasVideoPreview;
                      const mediaCaption = hasMediaPreview && !/^\[(图片|视频)\](?:\s|$)/.test(item.content.trim()) ? item.content : '';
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
                            <div className={hasMediaPreview ? 'wb-media-message' : 'wb-bubble'}>
                              {hasMediaPreview ? (
                                <>
                                  {hasImagePreview ? <MessageImage message={item} /> : <MessageVideo message={item} />}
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
                  )}
                </div>

                <div className="wb-composer">
                  <ChatComposer
                    value={draft}
                    onChange={setDraft}
                    onSubmit={submit}
                    placeholder="输入要发送的消息…"
                    maxLength={4000}
                    loading={sendMutation.isPending}
                  />
                </div>
              </>
            ) : (
              <EmptyState title="选择一个会话" description="从左侧列表选择会话查看消息记录。" />
            )}
          </div>
        </div>
      )}
    </>
  );
}
