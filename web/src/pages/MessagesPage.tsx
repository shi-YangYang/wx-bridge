import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App } from 'antd';
import { ArrowLeftOutlined, ExclamationCircleOutlined, FileTextOutlined, HistoryOutlined, LinkOutlined, MessageOutlined, PaperClipOutlined, PictureOutlined, SettingOutlined, SmileOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatClock, formatRelative, formatShort, isOutgoingMessage, linkHost, outboxStatusMeta, reasonText, safeHttpUrl, truncate } from '@/lib/format';
import type { AgentRun, ConversationSummary, Message, OutboxItem, StickerInfo } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, ErrorState, EntityAvatar, NoAccountState } from '@/components/ui';
import { WriteOutcomeAlert } from '@/components/WriteOutcomeAlert';
import { PageActions } from '@/components/PageChrome';
import { ChatComposer } from '@/components/ChatComposer';
import { VideoPlayer } from '@/components/VideoPlayer';
import { useImagePreview } from '@/components/ImagePreview';
import { WeChatEmojiText } from '@/components/WeChatEmoji';
import { BeAlert, BeButton, BeFileInput, BeLink, BeInput, BeSpin, BeTag } from '@/components/beui';
import { useWriteGuard } from '@/lib/hooks/use-write-guard';

const KIND_LABEL: Record<string, string> = {
  image: '图片',
  file: '文件',
  voice: '语音',
  video: '视频',
  sticker: '表情',
  chat_history: '聊天记录',
  link: '链接',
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
  const { openImage } = useImagePreview();
  const url = `/api/messages/${encodeURIComponent(message.id)}/media`;
  if (mode === 'failed') {
    return (
      <div className="wb-media-fallback">
        <BeLink href={url} target="_blank" rel="noopener noreferrer">[{label}] 点击查看</BeLink>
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
    <BeButton
      type="text"
      className="wb-inline-media-trigger"
      title="查看图片"
      aria-label={`查看${label}大图`}
      onClick={(event) => {
        const image = event.currentTarget.querySelector('img');
        openImage(url, label, { width: image?.naturalWidth, height: image?.naturalHeight, caption: label });
      }}
    >
      <img
        className="wb-sticker-image"
        src={url}
        alt={label}
        loading="lazy"
        draggable={false}
        onError={() => setMode('video')}
      />
    </BeButton>
  );
}

function MessageImage({ message }: { message: Message }) {
  const [failed, setFailed] = useState(false);
  const { openImage } = useImagePreview();
  if (failed) return <div>[图片]</div>;
  const url = `/api/messages/${encodeURIComponent(message.id)}/media`;
  return (
    <BeButton
      type="text"
      title="查看图片"
      aria-label="查看图片大图"
      className="wb-media-link"
      onClick={(event) => {
        const image = event.currentTarget.querySelector('img');
        openImage(url, '图片消息', { width: image?.naturalWidth, height: image?.naturalHeight });
      }}
    >
      <img
        src={url}
        alt="图片消息"
        loading="lazy"
        draggable={false}
        className="wb-media-image"
        onError={() => setFailed(true)}
      />
    </BeButton>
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
    <BeLink className="wb-file-card" href={href} download title="点击下载文件">
      <span className="wb-file-icon"><FileTextOutlined /></span>
      <span className="wb-file-info">
        <span className="wb-file-name">{fileDisplayName(message)}</span>
        <span className="wb-file-sub">文件 · 点击下载</span>
      </span>
    </BeLink>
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

interface LinkInfo {
  title: string;
  url: string;
  description: string;
  sourceName: string;
}

function legacyLinkInfo(content: string): LinkInfo | null {
  const trimmed = content.trim();
  const matched = /^\[(?:Link|链接)\]\s*([\s\S]+)$/i.exec(trimmed);
  if (!matched) return null;
  if (!/https?:\/\//i.test(matched[1])) return null;
  const urlMatch = /https?:\/\/[^\s<>"']+/i.exec(matched[1]);
  const url = urlMatch?.[0] ?? '';
  if (!url) return null;
  const beforeUrl = matched[1].slice(0, matched[1].indexOf(url)).trim();
  const afterUrl = matched[1].slice(matched[1].indexOf(url) + url.length).trim();
  const lines = beforeUrl.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const title = lines[0] || linkHost(url) || '微信链接';
  const description = [...lines.slice(1), afterUrl].filter(Boolean).join(' ').trim();
  return { title, url, description, sourceName: '' };
}

function linkInfoFromMessage(meta: Record<string, unknown>, kind: string, content: string): LinkInfo | null {
  const raw = meta.link && typeof meta.link === 'object' ? meta.link as Record<string, unknown> : null;
  if (raw) {
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const sourceName = typeof raw.sourceName === 'string' ? raw.sourceName.trim() : '';
    if (title || url) return { title, url, description, sourceName };
  }
  if (kind === 'link') {
    const fallback = content.replace(/^\[(?:链接|Link)\]\s*/i, '').trim();
    return fallback ? { title: fallback, url: '', description: '', sourceName: '' } : null;
  }
  // 历史消息兼容：旧 Native API 把分享卡片放在 kind=other 的 `[Link] 标题\nURL` 文本里。
  if (kind === 'other') return legacyLinkInfo(content);
  return null;
}

function LinkShareCard({ link }: { link: LinkInfo }) {
  const href = safeHttpUrl(link.url);
  const host = href ? linkHost(href) : '';
  const source = link.sourceName || host || '微信链接';
  const body = (
    <>
      <div className="wb-link-card-head">
        <span className="wb-link-card-icon"><LinkOutlined /></span>
        <span className="wb-link-card-source">{source}</span>
        <span className="wb-link-card-badge">分享链接</span>
      </div>
      <div className="wb-link-card-title"><WeChatEmojiText text={link.title || '微信分享链接'} /></div>
      {link.description ? <div className="wb-link-card-desc"><WeChatEmojiText text={link.description} /></div> : null}
      <div className="wb-link-card-foot">
        <span>{host || '未提供可用链接'}</span>
        {href ? <span className="wb-link-card-open">打开链接 ↗</span> : null}
      </div>
    </>
  );
  return href ? (
    <BeLink className="wb-link-card" href={href} target="_blank" rel="noopener noreferrer nofollow" title="在新标签页打开分享链接">
      {body}
    </BeLink>
  ) : (
    <div className="wb-link-card">
      {body}
    </div>
  );
}

function recalledInfo(meta: Record<string, unknown>): { label: string; replacementText: string } | null {
  const raw = meta.recall && typeof meta.recall === 'object' ? meta.recall as Record<string, unknown> : null;
  if (!raw) return null;
  const replacementText = typeof raw.replacementText === 'string' ? raw.replacementText.trim() : '';
  return { label: '已撤回', replacementText };
}

function conversationPreview(message: Message): string {
  const meta = message.meta && typeof message.meta === 'object' ? message.meta : {};
  const trimmed = message.content.trim();
  const link = linkInfoFromMessage(meta, message.kind, message.content);
  let text = link
    ? `[链接] ${link.title || link.url}`
    : (message.kind === 'other'
      ? (trimmed || '[表情]')
      : (trimmed || `[${KIND_LABEL[message.kind] || '消息'}]`));
  text = truncate(text.replace(/\s+/g, ' '), 30);
  if (recalledInfo(meta)) return `已撤回 · ${text}`;
  return text;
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
    return <NoAccountState />;
  }
  return <MessagesContent key={selectedId} accountId={selectedId} accountName={selectedAccount.name} accountEnabled={selectedAccount.enabled} />;
}

function MessagesContent({ accountId, accountName, accountEnabled }: { accountId: string; accountName: string; accountEnabled: boolean }) {
  const { message: toast } = App.useApp();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const write = useWriteGuard();
  const [selectedConversation, setSelectedConversation] = useState<string | null>(null);
  const [showMobileChat, setShowMobileChat] = useState(false);
  const [filter, setFilter] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = selectedConversation ? drafts[selectedConversation] ?? '' : '';
  const [mediaSending, setMediaSending] = useState<{ kind: 'image' | 'file'; conversationId: string } | null>(null);
  const mediaSendingHere = mediaSending?.conversationId === selectedConversation ? mediaSending.kind : null;
  const [stickerOpen, setStickerOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const previousMessageCountRef = useRef(0);
  const previousOutboxCountRef = useRef(0);
  const wasReplyingRef = useRef(false);
  const stickerPickerRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sendScope = selectedConversation ? `message-send:${accountId}:${selectedConversation}` : '';
  const mediaScope = selectedConversation ? `message-media:${accountId}:${selectedConversation}` : '';
  const stickerScope = selectedConversation ? `message-sticker:${accountId}:${selectedConversation}` : '';
  const sendNotice = write.unknownFor(sendScope);
  const mediaNotice = write.unknownFor(mediaScope);
  const stickerNotice = write.unknownFor(stickerScope);
  const sendBlocked = Boolean(sendNotice || mediaNotice || stickerNotice);
  const sendBusy = write.isPending(sendScope) || write.isPending(mediaScope);
  const activeSendNotices = [sendNotice, mediaNotice, stickerNotice].filter((notice): notice is NonNullable<typeof notice> => Boolean(notice));

  const conversationsQuery = useQuery({
    queryKey: ['conversations', accountId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${accountId}&limit=200`),
  });
  const conversations = useMemo(() => conversationsQuery.data?.conversations ?? [], [conversationsQuery.data]);
  const agentRunsQuery = useQuery({
    queryKey: ['agent', 'runs', accountId],
    queryFn: () => api<{ runs: AgentRun[] }>(`/api/agent/runs?accountId=${encodeURIComponent(accountId)}&limit=100`),
    refetchInterval: (query) => (
      (query.state.data?.runs ?? []).some((run) => run.status === 'queued' || run.status === 'running') ? 2500 : false
    ),
  });
  const replyingConversations = useMemo(
    () => new Set(
      (agentRunsQuery.data?.runs ?? [])
        .filter((run) => run.status === 'queued' || run.status === 'running')
        .map((run) => run.conversationId),
    ),
    [agentRunsQuery.data],
  );
  const conversationRunsQuery = useQuery({
    queryKey: ['agent', 'runs', accountId, 'conversation', selectedConversation],
    queryFn: () => api<{ runs: AgentRun[] }>(
      `/api/agent/runs?accountId=${encodeURIComponent(accountId)}&conversationId=${encodeURIComponent(selectedConversation ?? '')}&limit=20`,
    ),
    enabled: Boolean(selectedConversation),
    refetchInterval: (query) => (
      (query.state.data?.runs ?? []).some((run) => run.status === 'queued' || run.status === 'running') ? 2500 : false
    ),
  });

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
    queryKey: ['outbox', 'conversation-recent', accountId, selectedConversation],
    queryFn: () => api<{ items: OutboxItem[] }>(
      `/api/outbox?accountId=${encodeURIComponent(accountId)}&conversationId=${encodeURIComponent(selectedConversation ?? '')}&statuses=pending,sending,failed,expired,blocked&limit=300`,
    ),
    enabled: Boolean(selectedConversation),
  });
  const stickersQuery = useQuery({
    queryKey: ['stickers', accountId],
    queryFn: () => api<{ items: StickerInfo[]; supported: boolean }>(`/api/stickers?accountId=${encodeURIComponent(accountId)}`),
    enabled: stickerOpen,
  });

  const messages = messagesQuery.data?.messages ?? [];
  const visibleMessages = useMemo(() => {
    const outbound = messages.filter((item) => isOutgoingMessage(item) && item.isSelf);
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
  const conversationRuns = useMemo(
    () => (selectedConversation ? conversationRunsQuery.data?.runs ?? [] : []),
    [conversationRunsQuery.data, selectedConversation],
  );
  const isReplying = Boolean(
    selectedConversation
    && (conversationRuns.some((run) => run.status === 'queued' || run.status === 'running')
      || replyingConversations.has(selectedConversation)),
  );
  const failedOutbox = useMemo(
    () => (outboxQuery.data?.items ?? [])
      .filter((item) => (
        item.conversationId === selectedConversation
        && (item.status === 'failed' || item.status === 'expired' || item.status === 'blocked')
      ))
      .sort((a, b) => a.createdAt - b.createdAt),
    [outboxQuery.data, selectedConversation],
  );
  const failedRun = useMemo(() => {
    if (isReplying) return null;
    const latest = conversationRuns[0];
    if (!latest || !latest.deliver || latest.status !== 'failed' || latest.outboxId || !latest.error) return null;
    return /运行已取消/.test(latest.error) ? null : latest;
  }, [conversationRuns, isReplying]);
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

  const retryOutboxMutation = useMutation({
    mutationFn: (id: string) => api(`/api/outbox/${id}/retry`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('已重新加入发送队列');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const retryAgentDeliveryMutation = useMutation({
    mutationFn: (runId: string) => api<{ run: AgentRun; outboxIds: string[]; deliveryError?: string }>(
      `/api/agent/runs/${encodeURIComponent(runId)}/retry-delivery`,
      { method: 'POST', body: {} },
    ),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['agent', 'runs'] });
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      if (result.deliveryError) toast.error(result.deliveryError);
      else toast.success('回复已重新加入发送队列');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const refreshSendState = async () => {
    await queryClient.invalidateQueries({ queryKey: ['outbox'] });
    await queryClient.invalidateQueries({ queryKey: ['conversations', accountId] });
    if (selectedConversation) {
      await queryClient.invalidateQueries({ queryKey: ['messages', accountId, selectedConversation] });
    }
  };
  const refreshSendUnknown = async (scope: string) => {
    try {
      await write.refresh(scope, refreshSendState);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  const reportSendFailure = (result: { error: string; unknown: boolean }) => {
    if (result.unknown) toast.warning('发送结果未知，请先刷新并核对发送队列');
    else toast.error(result.error);
  };
  const sendText = async () => {
    const text = draft.trim();
    const conversationId = selectedConversation;
    if (!text || !conversationId || sendBlocked || sendBusy) return;
    const scope = `message-send:${accountId}:${conversationId}`;
    if (write.isPending(scope)) return;
    stickToBottomRef.current = true;
    const result = await write.run(
      scope,
      JSON.stringify({ conversationId, text }),
      (key) => api('/api/messages/send', {
        method: 'POST',
        body: { accountId, conversationId, text, idempotencyKey: key },
      }),
    );
    if (result.ok) {
      setDrafts((current) => {
        if ((current[conversationId] ?? '').trim() !== text) return current;
        const next = { ...current };
        delete next[conversationId];
        return next;
      });
      toast.success('已进入发送队列，系统会自动排队发送');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
    } else reportSendFailure(result);
  };
  const sendMedia = async (
    file: File,
    kind: 'image' | 'file',
    conversationId: string,
    caption: string,
    signature: string,
  ) => {
    const scope = `message-media:${accountId}:${conversationId}`;
    if (write.isPending(scope) || sendBlocked || mediaSending) return;
    setMediaSending({ kind, conversationId });
    try {
      if (!file.size) throw new Error('不能发送空文件');
      const contentBase64 = await readFileAsDataUrl(file);
      const uploaded = await api<{ media: { mediaPath: string; name: string } }>('/api/media', {
        method: 'POST',
        body: { fileName: file.name, kind, contentBase64 },
      });
      const result = await write.run(
        scope,
        JSON.stringify({ conversationId, kind, caption, signature }),
        (key) => api('/api/messages/send', {
          method: 'POST',
          body: {
            accountId,
            conversationId,
            kind,
            mediaPath: uploaded.media.mediaPath,
            fileName: uploaded.media.name,
            idempotencyKey: key,
            ...(caption ? { text: caption } : {}),
          },
        }),
      );
      if (result.ok) {
        setDrafts((current) => {
          if ((current[conversationId] ?? '').trim() !== caption) return current;
          const next = { ...current };
          delete next[conversationId];
          return next;
        });
        stickToBottomRef.current = true;
        toast.success(kind === 'image' ? '图片已进入发送队列' : '文件已进入发送队列');
        void queryClient.invalidateQueries({ queryKey: ['outbox'] });
        void queryClient.invalidateQueries({ queryKey: ['overview'] });
      } else reportSendFailure(result);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setMediaSending(null);
    }
  };

  const handleMediaSelected = (kind: 'image' | 'file', event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = '';
    const conversationId = selectedConversation;
    if (!file || !conversationId || sendBlocked || sendBusy || mediaSending) return;
    const caption = draft.trim();
    const signature = `${kind}:${file.name}:${file.size}:${file.lastModified}`;
    void sendMedia(file, kind, conversationId, caption, signature);
  };

  const sendSticker = async (sticker: StickerInfo) => {
    const conversationId = selectedConversation;
    if (!conversationId || sendBlocked) return;
    const scope = `message-sticker:${accountId}:${conversationId}`;
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ conversationId, stickerId: sticker.id, stickerPack: sticker.pack ?? null }),
      () => api('/api/stickers/send', {
        method: 'POST',
        body: { accountId, conversationId, stickerId: sticker.id, ...(sticker.pack ? { stickerPack: sticker.pack } : {}) },
      }),
    );
    if (result.ok) {
      setStickerOpen(false);
      toast.success('表情已进入发送队列');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
    } else reportSendFailure(result);
  };

  const submit = () => {
    if (!draft.trim() || !selectedConversation) return;
    if (sendBlocked) {
      toast.warning('上次发送结果未知，请先刷新并核对发送队列');
      return;
    }
    if (sendBusy || mediaSendingHere) return;
    void sendText();
  };

  useEffect(() => {
    stickToBottomRef.current = true;
    previousMessageCountRef.current = 0;
    previousOutboxCountRef.current = 0;
    wasReplyingRef.current = false;
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [selectedConversation]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const messageGrew = messages.length > previousMessageCountRef.current;
    const outboxGrew = pending.length + failedOutbox.length > previousOutboxCountRef.current;
    const replyingStarted = !wasReplyingRef.current && isReplying;
    if (stickToBottomRef.current && (messageGrew || outboxGrew || replyingStarted)) {
      node.scrollTop = node.scrollHeight;
    }
    previousMessageCountRef.current = messages.length;
    previousOutboxCountRef.current = pending.length + failedOutbox.length;
    wasReplyingRef.current = isReplying;
  }, [selectedConversation, messages.length, pending.length, failedOutbox.length, isReplying]);

  const rows = useMemo<ChatRow[]>(() => {
    const result: ChatRow[] = [];
    let lastDay = '';
    const timeline = [
      ...visibleMessages.map((message) => ({ kind: 'message' as const, at: message.createdAt, message })),
      ...pending.map((item) => ({ kind: 'outbox' as const, at: item.createdAt, item })),
      ...failedOutbox.map((item) => ({ kind: 'outbox' as const, at: item.createdAt, item })),
    ].sort((a, b) => {
      if (a.at !== b.at) return a.at - b.at;
      return (a.kind === 'message' ? 0 : 1) - (b.kind === 'message' ? 0 : 1);
    });
    for (const entry of timeline) {
      const label = dayLabel(entry.at);
      if (label !== lastDay) {
        result.push({ type: 'day', label, key: `day-${label}-${entry.at}` });
        lastDay = label;
      }
      if (entry.kind === 'message') result.push({ type: 'message', message: entry.message });
      else result.push({ type: 'pending', item: entry.item });
    }
    return result;
  }, [visibleMessages, pending, failedOutbox]);

  const headerAction = (
    <PageActions>
      <BeButton icon={<SettingOutlined />} onClick={() => navigate('/agent-settings')}>Agent 设置</BeButton>
    </PageActions>
  );

  if (conversationsQuery.isLoading) {
    return (
      <>
        {headerAction}
        <div className="wb-loading-state" style={{ display: 'grid', placeItems: 'center', minHeight: 320 }}>
          <BeSpin />
        </div>
      </>
    );
  }
  if (conversationsQuery.error) {
    return (
      <>
        {headerAction}
        <ErrorState error={conversationsQuery.error} onRetry={() => void conversationsQuery.refetch()} />
      </>
    );
  }

  return (
    <>
      {headerAction}

      {conversations.length === 0 ? (
        <div className="wb-state">
          <EmptyState
            icon={<MessageOutlined />}
            title="还没有会话"
            description="收到第一条微信消息后，会话会出现在这里，并自动接入 Agent。"
          />
        </div>
      ) : (
        <div className={`wb-chat ${showMobileChat ? 'is-mobile-chat' : 'is-mobile-list'}`}>
          <div className="wb-chat-list">
            <div className="wb-chat-search">
              <BeInput
                allowClear
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="搜索会话或消息内容"
                prefix={<MessageOutlined style={{ color: '#94a3b8' }} />}
              />
            </div>
            <div className="wb-chat-items">
              {filteredConversations.length === 0 ? (
                <div className="wb-muted" style={{ fontSize: 13.5, padding: '18px 10px' }}>
                  没有匹配的会话
                </div>
              ) : (
                filteredConversations.map((item) => (
                  <BeButton
                    type="text"
                    key={item.conversationId}
                    className={`wb-conv ${item.conversationId === selectedConversation ? 'active' : ''}`}
                    onClick={() => {
                      setSelectedConversation(item.conversationId);
                      setShowMobileChat(true);
                    }}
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
                        {replyingConversations.has(item.conversationId) ? (
                          <span className="wb-conv-replying" role="status"><i />回复中</span>
                        ) : null}
                        <span className="wb-conv-time">{formatRelative(item.lastAt)}</span>
                      </span>
                      <span className="wb-conv-last" style={{ display: 'block' }}>
                        <WeChatEmojiText text={conversationPreview(item.lastMessage)} />
                      </span>
                    </span>
                  </BeButton>
                ))
              )}
            </div>
          </div>

          <div className="wb-chat-main">
            {currentConversation ? (
              <>
                <div className="wb-chat-head">
                  <BeButton
                    type="text"
                    size="small"
                    icon={<ArrowLeftOutlined />}
                    className="wb-chat-back"
                    onClick={() => setShowMobileChat(false)}
                    aria-label="返回会话列表"
                    title="返回会话列表"
                  />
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
                        <BeTag bordered={false} style={{ marginLeft: 8, fontWeight: 500 }}>
                          {currentConversation.conversationType === 'group' ? '群聊' : '私聊'}
                        </BeTag>
                        {isReplying ? (
                          <BeTag color="processing" bordered={false} className="wb-chat-replying-tag" role="status">回复中</BeTag>
                        ) : null}
                      </div>
                      <div className="wb-chat-head-id">{currentConversation.conversationId}</div>
                    </div>
                  </div>
                </div>

                {outboxQuery.isError ? (
                  <div style={{ padding: '10px 16px 0' }}>
                    <BeAlert
                      type="error"
                      showIcon
                      message="待发与失败消息加载失败"
                      description={errorMessage(outboxQuery.error)}
                      action={(
                        <BeButton size="small" loading={outboxQuery.isFetching} onClick={() => void outboxQuery.refetch()}>
                          重试
                        </BeButton>
                      )}
                    />
                  </div>
                ) : null}

                <div
                  className="wb-chat-msgs"
                  ref={scrollRef}
                  onScroll={(event) => {
                    const node = event.currentTarget;
                    stickToBottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
                  }}
                >
                  {messagesQuery.isLoading ? (
                    <div style={{ display: 'grid', placeItems: 'center', padding: 24 }}>
                      <BeSpin />
                    </div>
                  ) : messagesQuery.error ? (
                    <div className="wb-muted">
                      消息加载失败：{errorMessage(messagesQuery.error)}
                      <BeButton type="link" size="small" loading={messagesQuery.isFetching} onClick={() => void messagesQuery.refetch()}>
                        重试
                      </BeButton>
                    </div>
                  ) : rows.length === 0 ? (
                    <div className="wb-muted" style={{ fontSize: 13.5, textAlign: 'center', marginTop: 28 }}>
                      {outboxQuery.isError ? '消息记录为空，待发与失败消息暂未加载' : '这个会话还没有消息'}
                    </div>
                  ) : (
                    rows.map((row) => {
                      if (row.type === 'day') {
                        return <div className="wb-day-sep" key={row.key}>{row.label}</div>;
                      }
                      if (row.type === 'pending') {
                        const item = row.item;
                        const terminal = item.status !== 'pending' && item.status !== 'sending';
                        const pendingMeta = outboxStatusMeta(item.status);
                        const reason = reasonText(item);
                        const terminalLabel = item.status === 'failed'
                          ? '发送失败'
                          : item.status === 'expired'
                            ? '已过期，未发送'
                            : item.status === 'blocked'
                              ? '已拦截，未发送'
                              : pendingMeta.label;
                        return (
                          <div className={`wb-bubble-row out ${terminal ? 'failed' : 'pending'}`} key={`outbox-${item.id}`}>
                            <div className="wb-bubble-wrap">
                              <div className="wb-bubble"><WeChatEmojiText text={item.content} /></div>
                              <div className="wb-bubble-meta">
                                <BeTag color={terminal ? 'error' : pendingMeta.color} bordered={false} style={{ marginInlineEnd: 0 }}>
                                  {terminalLabel}
                                </BeTag>
                                {reason ? <span title={reason}>{truncate(reason, 80)}</span> : null}
                                {terminal ? (
                                  <>
                                    <span>{formatShort(item.createdAt)}</span>
                                    {item.status === 'failed' ? (
                                      <BeButton
                                        type="link"
                                        size="small"
                                        className="wb-outbox-chat-retry"
                                        disabled={!accountEnabled}
                                        loading={retryOutboxMutation.isPending && retryOutboxMutation.variables === item.id}
                                        onClick={() => retryOutboxMutation.mutate(item.id)}
                                      >
                                        重试
                                      </BeButton>
                                    ) : null}
                                  </>
                                ) : (
                                  <span>预计 {formatShort(item.nextAttemptAt)}</span>
                                )}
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
                      const outgoing = isOutgoingMessage(item);
                      const isGroupInbound = !outgoing && currentConversation.conversationType === 'group';
                      const trimmed = item.content.trim();
                      const meta = item.meta && typeof item.meta === 'object' ? item.meta : {};
                      const quote = meta.quote && typeof meta.quote === 'object' ? meta.quote as QuoteInfo : null;
                      const history = meta.chatHistory && typeof meta.chatHistory === 'object' ? meta.chatHistory as ChatHistoryInfo : null;
                      const link = linkInfoFromMessage(meta, item.kind, item.content);
                      const recall = recalledInfo(meta);
                      const recallNeedsAttachment = ['image', 'file', 'voice', 'video', 'sticker'].includes(item.kind) || (item.kind === 'other' && trimmed === '');
                      const recallNote = recallNeedsAttachment && !item.mediaPath ? '原附件未能归档' : '原文已保存在本地归档';
                      // 历史数据兼容：旧 Native API 曾把引用回复标为 file（content 为正文），显示为普通文本而非文件卡片。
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
                        <div className={`wb-bubble-row ${outgoing ? 'out' : 'in'}${isGroupInbound ? ' has-sender' : ''}${recall ? ' recalled' : ''}`} key={item.id}>
                          {outgoing ? (
                            <EntityAvatar name={accountName} seed={accountId} size={32} accountId={accountId} kind="self" />
                          ) : isGroupInbound ? (
                            <EntityAvatar name={item.senderName || '群成员'} seed={item.senderId} size={32} accountId={accountId} kind="contact" target={item.senderId} />
                          ) : (
                            <EntityAvatar name={currentConversation.name} seed={currentConversation.conversationId} size={32} accountId={accountId} kind="contact" target={currentConversation.conversationId} />
                          )}
                          <div className="wb-bubble-wrap">
                            {isGroupInbound ? <div className="wb-sender">{item.senderName || item.senderId}</div> : null}
                            <div className={hasStickerPreview || hasUnknownMedia ? 'wb-sticker-message' : hasMediaPreview ? 'wb-media-message' : isFile || isHistory || link ? 'wb-structured-message' : 'wb-bubble'}>
                              {hasStickerPreview || hasUnknownMedia ? (
                                <InlineMedia message={item} label={item.kind === 'sticker' ? '表情' : '其他消息'} />
                              ) : hasMediaPreview ? (
                                <>
                                  {hasImagePreview ? <MessageImage message={item} /> : <VideoPlayer src={`/api/messages/${encodeURIComponent(item.id)}/media`} />}
                                  {mediaCaption ? <div className="wb-media-caption"><WeChatEmojiText text={mediaCaption} /></div> : null}
                                </>
                              ) : isFile ? (
                                <FileCard message={item} />
                              ) : link ? (
                                <LinkShareCard link={link} />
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
                              {recall ? (
                                <span className="wb-recall-chip" title={`${recall.replacementText || '发送方已撤回该消息'} · ${recallNote}`}>已撤回</span>
                              ) : null}
                              {item.role === 'agent' ? <span className="wb-role-tag">Agent</span> : null}
                              <span>{formatClock(item.createdAt)}</span>
                              {item.kind !== 'text' && !legacyQuoteText ? <span className="wb-kind-chip">{link ? '链接' : (KIND_LABEL[item.kind] ?? '消息')}</span> : null}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                  {isReplying ? (
                    <div className="wb-bubble-row out wb-replying-row" role="status" aria-live="polite">
                      <div className="wb-bubble-wrap">
                        <div className="wb-bubble wb-replying-bubble">
                          <span className="wb-replying-label">回复中</span>
                          <span className="wb-typing-bubble" aria-hidden="true"><i /><i /><i /></span>
                        </div>
                      </div>
                    </div>
                  ) : failedRun ? (
                    <div className="wb-bubble-row out wb-agent-error-row" role="alert">
                      <div className="wb-bubble-wrap">
                        <div className="wb-bubble wb-agent-error-bubble" title={failedRun.error ?? undefined}>
                          <ExclamationCircleOutlined aria-hidden="true" />
                          <span className="wb-agent-error-title">回复失败</span>
                          <span className="wb-agent-error-text">{truncate(failedRun.error ?? '未知错误', 180)}</span>
                          {failedRun.deliveryError && !failedRun.outboxId ? (
                            <BeButton
                              type="link"
                              size="small"
                              className="wb-agent-retry-delivery"
                              disabled={!accountEnabled}
                              loading={retryAgentDeliveryMutation.isPending && retryAgentDeliveryMutation.variables === failedRun.id}
                              onClick={() => retryAgentDeliveryMutation.mutate(failedRun.id)}
                            >
                              重试发送
                            </BeButton>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>

                {activeSendNotices.length > 0 ? (
                  <div style={{ padding: '8px 16px 0' }}>
                    {activeSendNotices.map((notice) => (
                      <WriteOutcomeAlert
                        key={notice.scope}
                        notice={notice}
                        onRefresh={() => void refreshSendUnknown(notice.scope)}
                        onVerify={() => write.verify(notice.scope)}
                      />
                    ))}
                  </div>
                ) : null}

                <div className="wb-composer">
                  <ChatComposer
                    value={draft}
                    onChange={(value) => {
                      if (!selectedConversation) return;
                      setDrafts((current) => ({ ...current, [selectedConversation]: value }));
                    }}
                    onSubmit={submit}
                    placeholder={sendBlocked ? '请先刷新并核对上次发送结果' : '输入要发送的消息…'}
                    maxLength={4000}
                    loading={sendBusy || Boolean(mediaSendingHere)}
                    leftExtra={
                      <div className="wb-composer-tools">
                      <div className="wb-sticker-trigger" ref={stickerPickerRef}>
                        <BeButton
                          type="text"
                          size="small"
                          className="wb-sticker-btn"
                          icon={<SmileOutlined />}
                          onClick={() => setStickerOpen((open) => !open)}
                          aria-expanded={stickerOpen}
                          aria-haspopup="dialog"
                        >
                          表情包
                        </BeButton>
                        {stickerOpen ? (
                          <div className="wb-sticker-pop" role="dialog" aria-label="选择表情包">
                            <div className="wb-sticker-pop-head">
                              <span>已保存表情</span>
                              {stickersQuery.data ? <span className="wb-sticker-pop-count">{stickersQuery.data.items.length}</span> : null}
                            </div>
                            {stickersQuery.isLoading ? (
                              <div className="wb-sticker-pop-state"><BeSpin size="small" /></div>
                            ) : stickersQuery.isError ? (
                              <div className="wb-sticker-pop-state">
                                表情包加载失败
                                <BeButton size="small" type="text" onClick={() => void stickersQuery.refetch()}>重试</BeButton>
                              </div>
                            ) : stickersQuery.data && !stickersQuery.data.supported ? (
                              <div className="wb-sticker-pop-state">当前适配器不支持表情包</div>
                            ) : (stickersQuery.data?.items ?? []).length === 0 ? (
                              <div className="wb-sticker-pop-state">还没有已保存的表情包</div>
                            ) : (
                              <div className="wb-sticker-grid">
                                {(stickersQuery.data?.items ?? []).map((sticker, index) => (
                                  <BeButton
                                    type="text"
                                    key={sticker.id}
                                    className="wb-sticker-item"
                                    title={sticker.caption || `表情 ${index + 1}`}
                                    aria-label={`发送表情 ${sticker.caption || index + 1}`}
                                    disabled={sendBlocked || sendBusy || Boolean(mediaSending) || write.isPending(stickerScope)}
                                    loading={write.isPending(stickerScope)}
                                    onClick={() => void sendSticker(sticker)}
                                  >
                                    <img
                                      src={`/api/stickers/${encodeURIComponent(sticker.id)}/preview?accountId=${encodeURIComponent(accountId)}`}
                                      alt={sticker.caption || `表情 ${index + 1}`}
                                      loading="lazy"
                                      draggable={false}
                                      onError={(event) => { event.currentTarget.style.visibility = 'hidden'; }}
                                    />
                                  </BeButton>
                                ))}
                              </div>
                            )}
                          </div>
                        ) : null}
                      </div>
                      <BeButton
                        type="text"
                        size="small"
                        className="wb-sticker-btn"
                        icon={<PictureOutlined />}
                        loading={mediaSendingHere === 'image' || write.isPending(mediaScope)}
                        disabled={sendBlocked || sendBusy || Boolean(mediaSending)}
                        onClick={() => imageInputRef.current?.click()}
                      >
                        图片
                      </BeButton>
                      <BeButton
                        type="text"
                        size="small"
                        className="wb-sticker-btn"
                        icon={<PaperClipOutlined />}
                        loading={mediaSendingHere === 'file' || write.isPending(mediaScope)}
                        disabled={sendBlocked || sendBusy || Boolean(mediaSending)}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        文件
                      </BeButton>
                      <BeFileInput
                        ref={imageInputRef}
                        accept="image/jpeg,image/png,image/gif,image/webp"
                        className="wb-hidden-file-input"
                        onChange={(event) => handleMediaSelected('image', event)}
                        aria-label="选择图片"
                      />
                      <BeFileInput
                        ref={fileInputRef}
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
