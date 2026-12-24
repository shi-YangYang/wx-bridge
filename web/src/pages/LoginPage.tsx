import { useState, type FormEvent } from 'react';
import { Alert, Button, Input } from 'antd';
import { KeyOutlined, LockOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';

/** 管理令牌登录：令牌换取 HttpOnly 会话 Cookie（由服务端下发）。 */
export function LoginPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const value = token.trim();
    if (!value) {
      setError('请输入管理令牌');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api('/api/auth/login', { method: 'POST', body: { token: value } });
      onLoggedIn();
    } catch (err) {
      setError(errorMessage(err));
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

        {error ? <Alert className="wb-login-error" type="error" showIcon message={error} /> : null}

        <label className="wb-login-label" htmlFor="admin-token">
          管理令牌
        </label>
        <Input.Password
          id="admin-token"
          size="large"
          value={token}
          onChange={(event) => setToken(event.target.value)}
          placeholder="粘贴管理令牌"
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
          管理令牌保存在服务端数据目录的 <span className="wb-mono">admin-token.txt</span>，或由环境变量
          <span className="wb-mono"> WX_BRIDGE_ADMIN_TOKEN</span> 指定。登录后会下发仅本机可用的 HttpOnly 会话 Cookie，有效期 7 天。
        </p>
      </form>
    </div>
  );
}
