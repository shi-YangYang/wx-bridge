import { useState, type FormEvent } from 'react';
import { App as AntdApp, Button, Input } from 'antd';
import { KeyOutlined, LockOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';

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
          <img src="/favicon.svg" alt="" width={48} height={48} style={{ borderRadius: 14, flex: '0 0 48px' }} />
          <div>
            <div className="wb-login-title">微信桥</div>
            <div className="wb-login-sub">个人微信机器人桥接控制台</div>
          </div>
        </div>

        <label className="wb-login-label" htmlFor="admin-password">
          管理密码
        </label>
        <Input.Password
          id="admin-password"
          size="large"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder="请输入管理密码（默认 1234）"
          prefix={<KeyOutlined style={{ color: '#84958f' }} />}
          autoComplete="current-password"
          autoFocus
        />
        <Button
          type="primary"
          size="large"
          htmlType="submit"
          block
          loading={submitting}
          icon={<LockOutlined />}
          style={{ marginTop: 14 }}
        >
          进入控制台
        </Button>

        <p className="wb-login-hint">
          默认管理密码为 <span className="wb-mono">1234</span>，可用环境变量
          <span className="wb-mono"> WX_BRIDGE_ADMIN_PASSWORD</span> 修改；API/CLI 仍可使用管理令牌
          <span className="wb-mono"> admin-token.txt</span>。登录后会下发仅本机可用的 HttpOnly 会话 Cookie，有效期 7 天。
        </p>
      </form>
    </div>
  );
}
