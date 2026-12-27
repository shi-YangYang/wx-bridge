import { useState } from 'react';
import { AudioOutlined, FileTextOutlined, PictureOutlined, PlayCircleOutlined, SmileOutlined } from '@ant-design/icons';
import { truncate } from '@/lib/format';
import type { OutboxItem } from '@/lib/types';
import { useImagePreview } from '@/components/ImagePreview';
import { VideoPlayer } from '@/components/VideoPlayer';
import { WeChatEmojiText } from '@/components/WeChatEmoji';
import { BeButton, BeFlex, BeLink, BeText } from '@/components/beui';

interface OutboxMediaMeta {
  name: string;
  displayName: string;
  size: number;
}

interface OutboxStickerMeta {
  id: string;
  pack: string;
}

function readMediaMeta(item: OutboxItem): OutboxMediaMeta {
  const raw = item.meta?.media && typeof item.meta.media === 'object' ? item.meta.media as Record<string, unknown> : null;
  const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
  const displayName = typeof raw?.displayName === 'string' ? raw.displayName.trim() : '';
  const size = Number(raw?.size);
  return { name, displayName: displayName || name, size: Number.isFinite(size) && size > 0 ? size : 0 };
}

function readStickerMeta(item: OutboxItem): OutboxStickerMeta | null {
  const raw = item.meta?.sticker && typeof item.meta.sticker === 'object' ? item.meta.sticker as Record<string, unknown> : null;
  const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const pack = typeof raw?.pack === 'string' ? raw.pack.trim() : '';
  return { id, pack };
}

const PLACEHOLDER_LABELS: Record<Exclude<OutboxItem['kind'], 'text'>, string> = {
  image: '图片', file: '文件', voice: '语音', video: '视频', sticker: '表情',
};

/** 媒体占位内容（如 `[图片] xxx.png`）不重复显示为文本；自定义说明才作为 caption 展示。 */
function captionText(item: OutboxItem, displayName = ''): string {
  const trimmed = item.content.trim();
  if (!trimmed) return '';
  const label = item.kind === 'text' ? '' : PLACEHOLDER_LABELS[item.kind];
  if (label && new RegExp(`^\\[${label}\\](?:\\s|$)`).test(trimmed)) return '';
  if (displayName && trimmed === displayName) return '';
  return trimmed;
}

function fallbackLabel(kind: OutboxItem['kind']): string {
  if (kind === 'text') return '';
  return `[${PLACEHOLDER_LABELS[kind]}]`;
}

function RichImage({ src, name }: { src: string; name: string }) {
  const [failed, setFailed] = useState(false);
  const { openImage } = useImagePreview();
  if (failed) {
    return (
      <BeText as="span" className="wb-outbox-rich-fallback">
        [图片]{name ? ` ${name}` : ''}
      </BeText>
    );
  }
  return (
    <BeButton
      type="text"
      title="查看图片"
      aria-label="查看图片大图"
      className="wb-media-link wb-outbox-rich-image"
      onClick={(event) => {
        const image = event.currentTarget.querySelector('img');
        openImage(src, '图片消息', { width: image?.naturalWidth, height: image?.naturalHeight });
      }}
    >
      <img
        src={src}
        alt="图片消息"
        loading="lazy"
        draggable={false}
        className="wb-media-image"
        onError={() => setFailed(true)}
      />
    </BeButton>
  );
}

function RichSticker({ accountId, sticker }: { accountId: string; sticker: OutboxStickerMeta | null }) {
  const [mode, setMode] = useState<'image' | 'video' | 'failed'>('image');
  const { openImage } = useImagePreview();
  if (!sticker) {
    return <BeText as="span" className="wb-outbox-rich-fallback">[表情]</BeText>;
  }
  const src = `/api/stickers/${encodeURIComponent(sticker.id)}/preview?accountId=${encodeURIComponent(accountId)}`;
  if (mode === 'failed') {
    return <BeText as="span" className="wb-outbox-rich-fallback">[表情]</BeText>;
  }
  if (mode === 'video') {
    return (
      <video
        className="wb-sticker-video"
        src={src}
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
      className="wb-inline-media-trigger wb-outbox-rich-sticker"
      title="查看表情"
      aria-label="查看表情大图"
      onClick={(event) => {
        const image = event.currentTarget.querySelector('img');
        openImage(src, '表情', { width: image?.naturalWidth, height: image?.naturalHeight });
      }}
    >
      <img
        className="wb-sticker-image"
        src={src}
        alt="表情"
        loading="lazy"
        draggable={false}
        onError={() => setMode('video')}
      />
    </BeButton>
  );
}

/**
 * 发送详情中的消息内容：与消息页的默认消息格式保持一致。
 * 文本/emoji 使用微信表情替换；图片、视频、语音、文件与表情包直接按富媒体展示。
 */
export function OutboxRichContent({ item }: { item: OutboxItem }) {
  const media = readMediaMeta(item);
  const sticker = readStickerMeta(item);
  const caption = captionText(item, item.kind === 'file' ? (media.displayName || media.name) : '');
  const mediaUrl = `/api/outbox/${encodeURIComponent(item.id)}/media`;
  const fileUrl = `/api/outbox/${encodeURIComponent(item.id)}/file`;

  if (item.kind === 'text') {
    return (
      <div className="wb-outbox-rich-content" data-kind="text">
        <div className="wb-bubble wb-outbox-detail-bubble">
          <WeChatEmojiText text={item.content || '（无文本内容）'} />
        </div>
      </div>
    );
  }

  if (item.kind === 'image') {
    return (
      <div className="wb-outbox-rich-content" data-kind="image">
        <div className="wb-media-message wb-outbox-rich-media">
          {item.mediaPath ? <RichImage src={mediaUrl} name={media.displayName} /> : <BeText as="span" className="wb-outbox-rich-fallback">[图片]{caption ? ` ${caption}` : ''}</BeText>}
          {caption ? <div className="wb-media-caption"><WeChatEmojiText text={caption} /></div> : null}
        </div>
      </div>
    );
  }

  if (item.kind === 'sticker') {
    return (
      <div className="wb-outbox-rich-content" data-kind="sticker">
        <div className="wb-media-message wb-outbox-rich-media">
          <div className="wb-sticker-message">
            <RichSticker accountId={item.accountId} sticker={sticker} />
          </div>
          {caption ? <div className="wb-media-caption"><WeChatEmojiText text={caption} /></div> : null}
        </div>
      </div>
    );
  }

  if (item.kind === 'video') {
    return (
      <div className="wb-outbox-rich-content" data-kind="video">
        <div className="wb-media-message wb-outbox-rich-media">
          {item.mediaPath ? (
            <VideoPlayer src={mediaUrl} ariaLabel="视频消息" />
          ) : (
            <BeText as="span" className="wb-outbox-rich-fallback">[视频]{caption ? ` ${caption}` : ''}</BeText>
          )}
          {caption ? <div className="wb-media-caption"><WeChatEmojiText text={caption} /></div> : null}
        </div>
      </div>
    );
  }

  if (item.kind === 'voice') {
    return (
      <div className="wb-outbox-rich-content" data-kind="voice">
        <div className="wb-media-message wb-outbox-rich-media">
          {item.mediaPath ? (
            <div className="wb-outbox-audio-card">
              <span className="wb-outbox-audio-icon" aria-hidden="true"><AudioOutlined /></span>
              <div className="wb-outbox-audio-main">
                <span className="wb-outbox-audio-label">语音消息{media.displayName ? ` · ${media.displayName}` : ''}</span>
                <audio className="wb-outbox-audio" controls preload="metadata" src={mediaUrl}>
                  浏览器不支持音频播放
                </audio>
              </div>
            </div>
          ) : (
            <BeText as="span" className="wb-outbox-rich-fallback">[语音]{caption ? ` ${caption}` : ''}</BeText>
          )}
          {caption ? <div className="wb-media-caption"><WeChatEmojiText text={caption} /></div> : null}
        </div>
      </div>
    );
  }

  // kind === 'file'
  const fileName = media.displayName || media.name || item.content.replace(/^\[文件\]\s*/, '').trim() || '微信文件';
  return (
    <div className="wb-outbox-rich-content" data-kind="file">
      <div className="wb-media-message wb-outbox-rich-media">
        <div className="wb-structured-message wb-outbox-rich-file">
          <BeLink className="wb-file-card wb-outbox-file-card" href={fileUrl} download title="点击下载文件">
            <span className="wb-file-icon"><FileTextOutlined /></span>
            <span className="wb-file-info">
              <span className="wb-file-name">{fileName}</span>
              <span className="wb-file-sub">文件 · 点击下载{media.size > 0 ? ` · ${Math.max(1, Math.round(media.size / 1024))} KB` : ''}</span>
            </span>
          </BeLink>
        </div>
        {caption ? <div className="wb-media-caption"><WeChatEmojiText text={caption} /></div> : null}
      </div>
    </div>
  );
}


// ---------- 发送队列表格：紧凑富内容预览（不显示 `[图片] 文件名` 等占位） ----------

function listCaption(item: OutboxItem, displayName = ''): string {
  const caption = captionText(item, displayName);
  return caption ? truncate(caption.replace(/\n/g, ' ↵ '), 46) : '';
}

function ListIconThumb({ icon, variant }: { icon: React.ReactNode; variant: string }) {
  return <span className={`wb-outbox-thumb is-${variant}`} aria-hidden="true">{icon}</span>;
}

function ListImageThumb({ item }: { item: OutboxItem }) {
  const [failed, setFailed] = useState(false);
  if (!item.mediaPath || failed) return <ListIconThumb icon={<PictureOutlined />} variant="image" />;
  return (
    <span className="wb-outbox-thumb is-image">
      <img
        src={`/api/outbox/${encodeURIComponent(item.id)}/media`}
        alt="图片"
        loading="lazy"
        draggable={false}
        onError={() => setFailed(true)}
      />
    </span>
  );
}

function ListStickerThumb({ item }: { item: OutboxItem }) {
  const [mode, setMode] = useState<'image' | 'video' | 'failed'>('image');
  const sticker = readStickerMeta(item);
  if (!sticker || mode === 'failed') return <ListIconThumb icon={<SmileOutlined />} variant="sticker" />;
  const src = `/api/stickers/${encodeURIComponent(sticker.id)}/preview?accountId=${encodeURIComponent(item.accountId)}`;
  return (
    <span className="wb-outbox-thumb is-sticker">
      {mode === 'video' ? (
        <video src={src} autoPlay loop muted playsInline preload="metadata" onError={() => setMode('failed')} />
      ) : (
        <img src={src} alt="表情" loading="lazy" draggable={false} onError={() => setMode('video')} />
      )}
    </span>
  );
}

/** 发送队列内容列：图片显示图片，表情显示表情，视频/语音显示媒体图标，文件显示文件名；占位文本不再出现。 */
export function OutboxListContent({ item }: { item: OutboxItem }) {
  if (item.kind === 'text') {
    return (
      <BeFlex className="wb-outbox-list-content" align="center" gap={8} wrap="nowrap">
        <BeText as="span" strong className="wb-outbox-content-text">
          <WeChatEmojiText text={truncate(item.content.replace(/\n/g, ' ↵ '), 46)} />
        </BeText>
      </BeFlex>
    );
  }
  if (item.kind === 'image') {
    const caption = listCaption(item);
    return (
      <BeFlex className="wb-outbox-list-content" align="center" gap={8} wrap="nowrap">
        <ListImageThumb item={item} />
        {caption ? <BeText as="span" strong className="wb-outbox-content-text">{caption}</BeText> : null}
      </BeFlex>
    );
  }
  if (item.kind === 'sticker') {
    const caption = listCaption(item);
    return (
      <BeFlex className="wb-outbox-list-content" align="center" gap={8} wrap="nowrap">
        <ListStickerThumb item={item} />
        {caption ? <BeText as="span" strong className="wb-outbox-content-text">{caption}</BeText> : null}
      </BeFlex>
    );
  }
  if (item.kind === 'video') {
    const caption = listCaption(item);
    return (
      <BeFlex className="wb-outbox-list-content" align="center" gap={8} wrap="nowrap">
        <ListIconThumb icon={<PlayCircleOutlined />} variant="video" />
        {caption ? <BeText as="span" strong className="wb-outbox-content-text">{caption}</BeText> : null}
      </BeFlex>
    );
  }
  if (item.kind === 'voice') {
    const caption = listCaption(item);
    return (
      <BeFlex className="wb-outbox-list-content" align="center" gap={8} wrap="nowrap">
        <ListIconThumb icon={<AudioOutlined />} variant="voice" />
        {caption ? <BeText as="span" strong className="wb-outbox-content-text">{caption}</BeText> : null}
      </BeFlex>
    );
  }
  const media = readMediaMeta(item);
  const fileName = media.displayName || media.name || item.content.replace(/^\[文件\]\s*/, '').trim() || '文件';
  return (
    <BeFlex className="wb-outbox-list-content" align="center" gap={8} wrap="nowrap">
      <ListIconThumb icon={<FileTextOutlined />} variant="file" />
      <BeText as="span" strong className="wb-outbox-content-text" title={fileName}>{truncate(fileName, 46)}</BeText>
    </BeFlex>
  );
}
