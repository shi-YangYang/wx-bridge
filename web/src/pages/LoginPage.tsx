import { useState, type FormEvent } from 'react';
import { App as AntdApp } from 'antd';
import { KeyOutlined, LockOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { BeButton, BeInput, BePasswordInput } from '@/components/beui';

/** 管理密码登录（默认 1234，也兼容管理令牌）：换取 HttpOnly 会话 Cookie。 */
export function LoginPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  const { message } = AntdApp.useApp();
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const value = password.trim();
    if (!value) {
      message.warning('请输入管理密码');
      return;
    }
    setSubmitting(true);
    try {
      await api('/api/auth/login', { method: 'POST', body: { password: value } });
      onLoggedIn();
    } catch (err) {
      message.error(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="wb-login">
      <form className="wb-login-card" onSubmit={(event) => void submit(event)}>
        <div className="wb-login-brand">
          <img src="/favicon.svg" alt="" width={48} height={48} draggable={false} style={{ flex: '0 0 48px' }} />
          <div>
            <div className="wb-login-title">wx-bridge</div>
            <div className="wb-login-sub">微信机器人控制台</div>
          </div>
        </div>

        <label className="wb-login-label" htmlFor="admin-password">
          管理密码
        </label>
        <BePasswordInput
          id="admin-password"
          size="large"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder="请输入密码"
          prefix={<KeyOutlined style={{ color: '#94a3b8' }} />}
          autoComplete="current-password"
          autoFocus
        />
        <BeButton
          type="primary"
          size="large"
          htmlType="submit"
          block
          loading={submitting}
          icon={<LockOutlined />}
          style={{ marginTop: 14 }}
        >
          进入控制台
        </BeButton>

        <p className="wb-login-hint">
          默认密码 <span className="wb-mono">1234</span>，可在服务端通过 <span className="wb-mono">WX_BRIDGE_ADMIN_PASSWORD</span> 修改。
        </p>
      </form>
    </div>
  );
}
