import { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App as AntdApp, Button, Select } from 'antd';
import {
  ApiOutlined,
  DashboardOutlined,
  DeploymentUnitOutlined,
  LogoutOutlined,
  MessageOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { ApiError, api, errorMessage } from '@/lib/api';
import { STATUS_META } from '@/lib/format';
import { useBridgeEvents } from '@/lib/useBridgeEvents';
import { useNativeBehaviorGuard } from '@/lib/nativeBehavior';
import { AppStateProvider, useAppState } from '@/state/AppState';
import { LoginPage } from '@/pages/LoginPage';
import { OverviewPage } from '@/pages/OverviewPage';
import { MessagesPage } from '@/pages/MessagesPage';
import { RulesPage } from '@/pages/RulesPage';
import { OutboxPage } from '@/pages/OutboxPage';
import { RiskPage } from '@/pages/RiskPage';
import { AccountsPage } from '@/pages/AccountsPage';
import { IntegrationsPage } from '@/pages/IntegrationsPage';
import { AgentPage } from '@/pages/AgentPage';

const NAV_ITEMS = [
  { to: '/', label: '概览', icon: <DashboardOutlined />, end: true },
  { to: '/messages', label: '消息', icon: <MessageOutlined /> },
  { to: '/rules', label: '自动回复', icon: <ThunderboltOutlined /> },
  { to: '/agent', label: 'Agent', icon: <DeploymentUnitOutlined /> },
  { to: '/outbox', label: '发送队列', icon: <SendOutlined />, badge: 'pending' as const },
  { to: '/api-management', label: 'API 管理', icon: <ApiOutlined /> },
];

const SETTINGS_ITEMS = [
  { to: '/accounts', label: '账号', icon: <RobotOutlined /> },
  { to: '/risk', label: '风控中心', icon: <SafetyCertificateOutlined /> },
];

function Shell() {
  const location = useLocation();
  const queryClient = useQueryClient();
  const { message } = AntdApp.useApp();
  const { accounts, selectedId, setSelectedId, overview } = useAppState();
  const [live, setLive] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(() => SETTINGS_ITEMS.some((item) => item.to === location.pathname));
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (SETTINGS_ITEMS.some((item) => item.to === location.pathname)) setSettingsOpen(true);
  }, [location.pathname]);

  const handleEvent = useCallback(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
    }, 120);
  }, [queryClient]);
  useBridgeEvents(handleEvent, setLive);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const pending = overview?.totals.pending ?? 0;

  const logout = async () => {
    setLoggingOut(true);
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
      message.success('已退出登录');
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        message.error(errorMessage(error));
        setLoggingOut(false);
        return;
      }
    }
    queryClient.setQueryData(['session'], { authenticated: false });
    queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
    setLoggingOut(false);
  };

  return (
    <div className="wb-shell">
      <aside className="wb-sider">
        <div className="wb-brand">
          <img src="/favicon.svg" alt="" width={36} height={36} style={{ borderRadius: 11, flex: '0 0 36px' }} />
          <div className="wb-brand-text">
            <div className="wb-brand-name">微信桥</div>
          </div>
        </div>
        <nav className="wb-nav" aria-label="主导航">
          {NAV_ITEMS.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => `wb-nav-item ${isActive ? 'active' : ''}`} title={item.label}>
              <span className="wb-nav-icon">{item.icon}</span>
              <span className="wb-nav-text">{item.label}</span>
              {item.badge === 'pending' && pending > 0 ? <span className="wb-nav-badge">{pending}</span> : null}
            </NavLink>
          ))}
          <div className="wb-nav-group">
            <button
              type="button"
              className={`wb-nav-item wb-nav-group-toggle ${SETTINGS_ITEMS.some((item) => item.to === location.pathname) ? 'active-parent' : ''}`}
              onClick={() => setSettingsOpen((open) => !open)}
              aria-expanded={settingsOpen}
            >
              <span className="wb-nav-icon"><SettingOutlined /></span>
              <span className="wb-nav-text">设置</span>
              <span className={`wb-nav-caret ${settingsOpen ? 'open' : ''}`} aria-hidden>▾</span>
            </button>
            {settingsOpen ? (
              <div className="wb-nav-sub">
                {SETTINGS_ITEMS.map((item) => (
                  <NavLink key={item.to} to={item.to} className={({ isActive }) => `wb-nav-item wb-nav-sub-item ${isActive ? 'active' : ''}`}>
                    <span className="wb-nav-icon">{item.icon}</span>
                    <span className="wb-nav-text">{item.label}</span>
                  </NavLink>
                ))}
              </div>
            ) : null}
          </div>
        </nav>
        <div className="wb-sider-foot">
          <span className="wb-foot-text">
            <strong>微信桥</strong> · v{overview?.version ?? '0.1.0'}
          </span>
        </div>
      </aside>

      <div className="wb-main">
        <header className="wb-topbar">
          <div className="wb-topbar-left">
            {accounts.length > 0 ? (
              <Select
                value={selectedId ?? undefined}
                onChange={setSelectedId}
                variant="borderless"
                popupMatchSelectWidth={false}
                style={{ minWidth: 180, fontWeight: 600 }}
                options={accounts.map((account) => ({
                  value: account.id,
                  label: `${account.name} · ${STATUS_META[account.status].label}`,
                }))}
              />
            ) : (
              <span className="wb-topbar-caption">尚未接入账号</span>
            )}
          </div>
          <div className="wb-topbar-right">
            <span className="wb-live-pill" title={live ? 'SSE 实时事件已连接' : '实时事件连接中断，正在自动重连'}>
              <i className={`wb-live-dot ${live ? 'on' : ''}`} />
              {live ? '实时' : '离线'}
            </span>
            <Button
              type="text"
              size="small"
              icon={<LogoutOutlined />}
              loading={loggingOut}
              onClick={() => void logout()}
              className="wb-logout-btn"
            >
              退出
            </Button>
          </div>
        </header>

        <main className="wb-content">
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/messages" element={<MessagesPage />} />
            <Route path="/rules" element={<RulesPage />} />
            <Route path="/outbox" element={<OutboxPage />} />
            <Route path="/risk" element={<RiskPage />} />
            <Route path="/accounts" element={<AccountsPage />} />
            <Route path="/api-management" element={<IntegrationsPage />} />
            <Route path="/integrations" element={<Navigate to="/api-management" replace />} />
            <Route path="/agent" element={<AgentPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  useNativeBehaviorGuard();
  const queryClient = useQueryClient();
  const sessionQuery = useQuery({
    queryKey: ['session'],
    queryFn: () => api<{ authenticated: boolean }>('/api/auth/session'),
    retry: false,
    staleTime: 10_000,
  });

  useEffect(() => {
    const handler = () => {
      queryClient.setQueryData(['session'], { authenticated: false });
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
    };
    window.addEventListener('wxbridge:unauthorized', handler);
    return () => window.removeEventListener('wxbridge:unauthorized', handler);
  }, [queryClient]);

  if (sessionQuery.isLoading) {
    return <div className="wb-splash">正在连接 wx-bridge…</div>;
  }
  if (!sessionQuery.data?.authenticated) {
    return (
      <LoginPage
        onLoggedIn={() => {
          void queryClient.invalidateQueries({ queryKey: ['session'] });
        }}
      />
    );
  }
  return (
    <AppStateProvider>
      <BrowserRouter>
        <Shell />
      </BrowserRouter>
    </AppStateProvider>
  );
}
