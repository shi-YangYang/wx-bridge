import { Fragment, type ReactNode } from 'react';
import { WECHAT_EMOJI_MAP } from '@/lib/wechat-emoji';

const EMOJI_TOKEN = /\[([^[\]\r\n]{1,12})\]/g;

/** 将文本气泡中的微信表情代码替换为原生风格 emoji 图标，未知代码原样输出。 */
export function WeChatEmojiText({ text }: { text: string }) {
  if (!text || !text.includes('[')) return <>{text}</>;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  EMOJI_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMOJI_TOKEN.exec(text)) !== null) {
    const name = match[1];
    const emoji = WECHAT_EMOJI_MAP[name];
    if (!emoji) continue;
    if (match.index > lastIndex) {
      nodes.push(<Fragment key={`t-${key++}`}>{text.slice(lastIndex, match.index)}</Fragment>);
    }
    nodes.push(
      <span key={`e-${key++}`} className="wb-wechat-emoji" role="img" aria-label={`[${name}]`} title={`[${name}]`}>
        {emoji}
      </span>,
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex === 0) return <>{text}</>;
  if (lastIndex < text.length) nodes.push(<Fragment key={`t-${key++}`}>{text.slice(lastIndex)}</Fragment>);
  return <>{nodes}</>;
}
