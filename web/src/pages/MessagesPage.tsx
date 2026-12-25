import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Input, Spin, Tag } from 'antd';
import { FileTextOutlined, HistoryOutlined, MessageOutlined, PaperClipOutlined, PictureOutlined, SettingOutlined, SmileOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatClock, formatRelative, formatShort, reasonText, truncate } from '@/lib/format';
import type { ConversationSummary, Message, OutboxItem, StickerInfo } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, ErrorState, EntityAvatar, NoAccountState, PageHeader } from '@/components/ui';
import { ChatComposer } from '@/components/ChatComposer';
import { VideoPlayer } from '@/components/VideoPlayer';
import { WeChatEmojiText } from '@/components/WeChatEmoji';

const KIND_LABEL: Record<string, string> = {
  image: '图片',
  file: '文件',
  voice: '语音',
  video: '视频',
  sticker: '表情',
  chat_history: '聊天记录',
  system: '系统消息',
  other: '其他消息',
  text: '',
};

interface QuoteInfo {
  senderName?: string;
  text?: string;
}

interface HistoryItemInfo {
  kind?: string;
  senderName?: string;
  text?: string;
  sentAt?: string;
}

interface ChatHistoryInfo {
  title?: string;
  items?: HistoryItemInfo[];
  truncated?: boolean;
  count?: number;
}

/** 表情包/历史未知附件的内联展示：先按图片解码，失败后尝试 MP4 动图，再回退为文字链接。 */
function InlineMedia({ message, label }: { message: Message; label: string }) {
  const [mode, setMode] = useState<'image' | 'video' | 'failed'>('image');
  const url = `/api/messages/${encodeURIComponent(message.id)}/media`;
  if (mode === 'failed') {
    return (
      <div className="wb-media-fallback">
        <a href={url} target="_blank" rel="noreferrer">[{label}] 点击查看</a>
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
      alt={label}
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

function fileDisplayName(message: Message): string {
  const raw = message.meta?.file && typeof message.meta.file === 'object' ? message.meta.file as Record<string, unknown> : null;
  if (typeof raw?.name === 'string' && raw.name.trim()) return raw.name.trim();
  const match = /^\[文件\]\s*(.+)$/.exec(message.content.trim());
  if (match?.[1]?.trim() && match[1].trim() !== '文件') return match[1].trim();
  return '微信文件';
}

function FileCard({ message }: { message: Message }) {
  const href = `/api/messages/${encodeURIComponent(message.id)}/media`;
  return (
    <a className="wb-file-card" href={href} download title="点击下载文件">
      <span className="wb-file-icon"><FileTextOutlined /></span>
      <span className="wb-file-info">
        <span className="wb-file-name">{fileDisplayName(message)}</span>
        <span className="wb-file-sub">文件 · 点击下载</span>
      </span>
    </a>
  );
}

function QuoteBlock({ quote }: { quote: QuoteInfo }) {
  return (
    <div className="wb-quote-block">
      {quote.senderName ? <div className="wb-quote-sender">{quote.senderName}</div> : null}
      <div className="wb-quote-text"><WeChatEmojiText text={quote.text || '[引用消息]'} /></div>
    </div>
  );
}

function historyItemFallback(kind?: string): string {
  if (kind === 'image') return '[图片]';
  if (kind === 'voice') return '[语音]';
  if (kind === 'video') return '[视频]';
  if (kind === 'file') return '[文件]';
  if (kind === 'link') return '[链接]';
  if (kind === 'sticker') return '[表情]';
  return '[消息]';
}

function ChatHistoryCard({ history, content }: { history: ChatHistoryInfo | null; content: string }) {
  const items = Array.isArray(history?.items) ? history.items.filter((item) => Boolean(item && typeof item === 'object')) : [];
  const rawTitle = history?.title || content.replace(/^\[聊天记录\]\s*/, '').trim() || '聊天记录';
  const count = typeof history?.count === 'number' ? history.count : items.length;
  return (
    <div className="wb-history-card">
      <div className="wb-history-head">
        <span className="wb-history-icon"><HistoryOutlined /></span>
        <span className="wb-history-title">{rawTitle}</span>
        {count > 0 ? <span className="wb-history-count">{count} 条</span> : null}
      </div>
      {items.length > 0 ? (
        <div className="wb-history-list">
          {items.slice(0, 6).map((item, index) => (
            <div className="wb-history-row" key={`${index}-${item.senderName ?? ''}`}>
              <span className="wb-history-sender">{item.senderName || '成员'}</span>
              <span className="wb-history-snippet"><WeChatEmojiText text={truncate(item.text || historyItemFallback(item.kind), 80)} /></span>
            </div>
          ))}
        </div>
      ) : (
        <div className="wb-history-empty">
          {content && content !== `[聊天记录] ${rawTitle}` ? <WeChatEmojiText text={truncate(content, 160)} /> : '包含多条聊天记录，请在微信客户端查看完整内容'}
        </div>
      )}
      {items.length > 6 || history?.truncated ? <div className="wb-history-more">仅展示部分内容</div> : null}
    </div>
  );
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取本地文件失败'));
    reader.readAsDataURL(file);
  });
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

const SYSTEM_NOTICE_PATTERN = /(你已添加了|以上是打招呼|你已通过|你已开启|你已关闭|撤回了一条消息|对方已(?:通过|开启|关闭|拒绝|撤回)|你已成功|当前版本暂不支持|此消息已撤回)/;

function isSystemNoticeMessage(item: Message): boolean {
  const trimmed = item.content.trim();
  if (item.kind === 'system') return true;
  return item.kind === 'other' && trimmed !== '' && SYSTEM_NOTICE_PATTERN.test(trimmed);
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
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [selectedConversation, setSelectedConversation] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [draft, setDraft] = useState('');
  const [stickerOpen, setStickerOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickerPickerRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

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
  const stickersQuery = useQuery({
    queryKey: ['stickers', accountId],
    queryFn: () => api<{ items: StickerInfo[]; supported: boolean }>(`/api/stickers?accountId=${encodeURIComponent(accountId)}`),
    enabled: stickerOpen,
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

  const mediaSendMutation = useMutation({
    mutationFn: async ({ file, kind, caption, conversationId }: { file: File; kind: 'image' | 'file'; caption: string; conversationId: string }) => {
      if (!file.size) throw new Error('不能发送空文件');
      const contentBase64 = await readFileAsDataUrl(file);
      const uploaded = await api<{ media: { mediaPath: string; name: string } }>('/api/media', {
        method: 'POST',
        body: { fileName: file.name, kind, contentBase64 },
      });
      return api('/api/messages/send', {
        method: 'POST',
        body: {
          accountId,
          conversationId,
          kind,
          mediaPath: uploaded.media.mediaPath,
          fileName: uploaded.media.name,
          ...(caption ? { text: caption } : {}),
        },
      });
    },
    onSuccess: (_data, variables) => {
      setDraft((current) => (current.trim() === variables.caption ? '' : current));
      toast.success(variables.kind === 'image' ? '图片已进入发送队列' : '文件已进入发送队列');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const handleMediaSelected = (kind: 'image' | 'file', event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = '';
    if (!file || !selectedConversation || mediaSendMutation.isPending) return;
    mediaSendMutation.mutate({ file, kind, caption: draft.trim(), conversationId: selectedConversation });
  };

  const submit = () => {
    const text = draft.trim();
    if (!text || !selectedConversation || sendMutation.isPending || mediaSendMutation.isPending) return;
    sendMutation.mutate(text);
  };

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [selectedConversation, messages.length, pending.length, messagesQuery.dataUpdatedAt]);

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

  const headerAction = (
    <Button icon={<SettingOutlined />} onClick={() => navigate('/agent-settings')}>Agent 设置</Button>
  );

  if (conversationsQuery.isLoading) {
    return (
      <>
        <PageHeader title="消息" actions={headerAction} />
        <div className="wb-card wb-card-pad" style={{ display: 'grid', placeItems: 'center', minHeight: 320 }}>
          <Spin />
        </div>
      </>
    );
  }
  if (conversationsQuery.error) {
    return (
      <>
        <PageHeader title="消息" actions={headerAction} />
        <ErrorState error={conversationsQuery.error} onRetry={() => void conversationsQuery.refetch()} />
      </>
    );
  }

  return (
    <>
      <PageHeader title="消息" actions={headerAction} />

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
                        <WeChatEmojiText text={truncate(item.lastMessage.content || (item.lastMessage.kind === 'other' ? '[表情]' : `[${KIND_LABEL[item.lastMessage.kind] || '消息'}]`), 30)} />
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
                        return <div className="wb-day-sep" key={row.key}>{row.label}</div>;
                      }
                      if (row.type === 'pending') {
                        return (
                          <div className="wb-bubble-row out pending" key={`pending-${row.item.id}`}>
                            <div className="wb-bubble-wrap">
                              <div className="wb-bubble"><WeChatEmojiText text={row.item.content} /></div>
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
                      if (isSystemNoticeMessage(item)) {
                        return (
                          <div className="wb-system-row" key={item.id}>
                            <div className="wb-system-text"><WeChatEmojiText text={item.content.trim() || '系统消息'} /></div>
                            <div className="wb-system-meta">{formatClock(item.createdAt)}</div>
                          </div>
                        );
                      }
                      const outgoing = item.direction === 'out' || item.isSelf;
                      const isGroupInbound = !outgoing && currentConversation.conversationType === 'group';
                      const trimmed = item.content.trim();
                      const meta = item.meta && typeof item.meta === 'object' ? item.meta : {};
                      const quote = meta.quote && typeof meta.quote === 'object' ? meta.quote as QuoteInfo : null;
                      const history = meta.chatHistory && typeof meta.chatHistory === 'object' ? meta.chatHistory as ChatHistoryInfo : null;
                      // 历史数据兼容：旧侧车曾把引用回复标为 file（content 为正文），显示为普通文本而非文件卡片。
                      const legacyQuoteText = item.kind === 'file' && trimmed !== '' && !trimmed.startsWith('[文件]') && !item.mediaPath;
                      const isFile = item.kind === 'file' && !legacyQuoteText;
                      const isHistory = item.kind === 'chat_history';
                      const hasImagePreview = item.kind === 'image' && Boolean(item.externalId || item.mediaPath);
                      const hasVideoPreview = item.kind === 'video' && Boolean(item.externalId || item.mediaPath);
                      // 历史 other 多为旧版本未识别的表情包：尝试按图片/GIF/MP4 附件展示，失败自动回退 [其他消息]。
                      const hasUnknownMedia = item.kind === 'other' && trimmed === '' && Boolean(item.externalId || item.mediaPath);
                      const hasStickerPreview = item.kind === 'sticker' && Boolean(item.externalId || item.mediaPath);
                      const hasMediaPreview = hasImagePreview || hasVideoPreview || hasStickerPreview || hasUnknownMedia;
                      const mediaCaption = hasMediaPreview && item.kind !== 'sticker' && item.kind !== 'other' && !/^\[(图片|视频)\](?:\s|$)/.test(trimmed) ? item.content : '';
                      const body = legacyQuoteText || item.kind === 'text' || item.kind === 'other'
                        ? item.content
                        : `[${KIND_LABEL[item.kind] ?? '消息'}]`;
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
                            <div className={hasStickerPreview || hasUnknownMedia ? 'wb-sticker-message' : hasMediaPreview ? 'wb-media-message' : isFile || isHistory ? 'wb-structured-message' : 'wb-bubble'}>
                              {hasStickerPreview || hasUnknownMedia ? (
                                <InlineMedia message={item} label={item.kind === 'sticker' ? '表情' : '其他消息'} />
                              ) : hasMediaPreview ? (
                                <>
                                  {hasImagePreview ? <MessageImage message={item} /> : <VideoPlayer src={`/api/messages/${encodeURIComponent(item.id)}/media`} />}
                                  {mediaCaption ? <div className="wb-media-caption"><WeChatEmojiText text={mediaCaption} /></div> : null}
                                </>
                              ) : isFile ? (
                                <FileCard message={item} />
                              ) : isHistory ? (
                                <ChatHistoryCard history={history} content={item.content} />
                              ) : (
                                <>
                                  {quote ? <QuoteBlock quote={quote} /> : null}
                                  <div><WeChatEmojiText text={body} /></div>
                                </>
                              )}
                            </div>
                            <div className="wb-bubble-meta">
                              {item.role === 'agent' ? <span className="wb-role-tag">Agent</span> : null}
                              <span>{formatClock(item.createdAt)}</span>
                              {item.kind !== 'text' && !legacyQuoteText ? <span className="wb-kind-chip">{KIND_LABEL[item.kind] ?? '消息'}</span> : null}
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
                    loading={sendMutation.isPending || mediaSendMutation.isPending}
                    leftExtra={
                      <div className="wb-composer-tools">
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
                      <Button
                        type="text"
                        size="small"
                        className="wb-sticker-btn"
                        icon={<PictureOutlined />}
                        loading={mediaSendMutation.isPending && mediaSendMutation.variables?.kind === 'image'}
                        disabled={mediaSendMutation.isPending}
                        onClick={() => imageInputRef.current?.click()}
                      >
                        图片
                      </Button>
                      <Button
                        type="text"
                        size="small"
                        className="wb-sticker-btn"
                        icon={<PaperClipOutlined />}
                        loading={mediaSendMutation.isPending && mediaSendMutation.variables?.kind === 'file'}
                        disabled={mediaSendMutation.isPending}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        文件
                      </Button>
                      <input
                        ref={imageInputRef}
                        type="file"
                        accept="image/jpeg,image/png,image/gif,image/webp"
                        className="wb-hidden-file-input"
                        onChange={(event) => handleMediaSelected('image', event)}
                        aria-label="选择图片"
                      />
                      <input
                        ref={fileInputRef}
                        type="file"
                        className="wb-hidden-file-input"
                        onChange={(event) => handleMediaSelected('file', event)}
                        aria-label="选择文件"
                      />
                      </div>
                    }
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
