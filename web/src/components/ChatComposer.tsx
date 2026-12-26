import type { ReactNode } from 'react';

import { SendOutlined } from '@ant-design/icons';
import { BeButton, BeInput, BeTextArea } from '@/components/beui';

interface ChatComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder?: string;
  disabled?: boolean;
  loading?: boolean;
  maxLength?: number;
  minRows?: number;
  maxRows?: number;
  leftExtra?: ReactNode;
}

/**
 * 统一聊天输入组件：外层只有一个聚焦态边框，内层输入无边框；
 * Enter 发送，Shift+Enter 换行，兼容中文输入法组合态。消息页与 Agent 页共用。
 */
export function ChatComposer({
  value,
  onChange,
  onSubmit,
  placeholder = '输入消息…',
  disabled = false,
  loading = false,
  maxLength = 4000,
  minRows = 2,
  maxRows = 5,
  leftExtra,
}: ChatComposerProps) {
  const canSend = !disabled && !loading && Boolean(value.trim());
  const submit = () => {
    if (canSend) onSubmit();
  };
  return (
    <div className={`wb-chat-composer ${disabled ? 'is-disabled' : ''}`}>
      <BeTextArea
        className="wb-chat-composer-input"
        variant="borderless"
        aria-label="消息输入框"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        enterKeyHint="send"
        data-gramm="false"
        data-gramm_editor="false"
        data-enable-grammarly="false"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoSize={{ minRows, maxRows }}
        maxLength={maxLength}
        disabled={disabled}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey) return;
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          submit();
        }}
      />
      <div className="wb-chat-composer-foot">
        {leftExtra ? <div className="wb-chat-composer-leading">{leftExtra}</div> : null}
        <BeButton
          type="primary"
          className="wb-chat-composer-send"
          icon={<SendOutlined />}
          loading={loading}
          disabled={!canSend}
          onClick={submit}
        >
          发送
        </BeButton>
      </div>
    </div>
  );
}
