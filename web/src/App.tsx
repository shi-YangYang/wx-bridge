import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, NavLink, Route, RouterProvider, Routes, createBrowserRouter, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App as AntdApp, Select } from 'antd';
import {
  CameraOutlined,
  CloseOutlined,
  ContactsOutlined,
  ControlOutlined,
  DashboardOutlined,
  DownOutlined,
  KeyOutlined,
  MenuOutlined,
  MessageOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  SettingOutlined,
  TableOutlined,
  TeamOutlined,
  UserAddOutlined,
  UsergroupAddOutlined,
} from '@ant-design/icons';
import { api } from '@/lib/api';
import { STATUS_META } from '@/lib/format';
import { useBridgeEvents } from '@/lib/useBridgeEvents';
import { useNativeBehaviorGuard } from '@/lib/nativeBehavior';
import { AppStateProvider, useAppState } from '@/state/AppState';
import { PageActionSlotContext } from '@/components/PageChrome';
import { BeButton } from '@/components/beui';
import { LoginPage } from '@/pages/LoginPage';
import { OverviewPage } from '@/pages/OverviewPage';
import { MessagesPage } from '@/pages/MessagesPage';
import { SocialPage } from '@/pages/SocialPage';
import { OutboxPage } from '@/pages/OutboxPage';
import { RiskPage } from '@/pages/RiskPage';
import { AccountsPage } from '@/pages/AccountsPage';
import { AgentSettingsPage } from '@/pages/AgentSettingsPage';
import { ReplySettingsPage } from '@/pages/ReplySettingsPage';
import { ApiKeysPage } from '@/pages/ApiKeysPage';

const NAV_ITEMS = [
  { to: '/', label: '概览', icon: <DashboardOutlined />, end: true },
  { to: '/messages', label: '消息', icon: <MessageOutlined /> },
  { to: '/outbox', label: '发送队列', icon: <SendOutlined />, badge: 'pending' as const },
];

const SOCIAL_ITEMS = [
  { to: '/social/requests', label: '新的朋友', icon: <UserAddOutlined /> },
  { to: '/social/contacts', label: '联系人', icon: <ContactsOutlined /> },
  { to: '/social/moments', label: '朋友圈', icon: <CameraOutlined /> },
  { to: '/social/groups', label: '群组', icon: <UsergroupAddOutlined /> },
];

const ROUTE_META: Record<string, { section: string; label: string }> = {
  '/': { section: '工作台', label: '概览' },
  '/messages': { section: '工作台', label: '消息' },
  '/outbox': { section: '工作台', label: '发送队列' },
  '/social/requests': { section: '社交', label: '新的朋友' },
  '/social/contacts': { section: '社交', label: '联系人' },
  '/social/moments': { section: '社交', label: '朋友圈' },
  '/social/groups': { section: '社交', label: '群组' },
  '/accounts': { section: '设置', label: '账号' },
  '/api-keys': { section: '设置', label: 'API Key' },
  '/agent-settings': { section: '设置', label: 'Agent 设置' },
  '/reply-settings': { section: '设置', label: '回复管理' },
  '/risk': { section: '设置', label: '风控中心' },
};

const SETTINGS_ITEMS = [
  { to: '/accounts', label: '账号', icon: <RobotOutlined /> },
  { to: '/api-keys', label: 'API Key', icon: <KeyOutlined /> },
  { to: '/agent-settings', label: 'Agent 设置', icon: <ControlOutlined /> },
  { to: '/reply-settings', label: '回复管理', icon: <TableOutlined /> },
  { to: '/risk', label: '风控中心', icon: <SafetyCertificateOutlined /> },
];

function Shell() {
  const location = useLocation();
  const queryClient = useQueryClient();
  const { message } = AntdApp.useApp();
  const { accounts, selectedId, setSelectedId, overview } = useAppState();
  const [live, setLive] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [actionSlot, setActionSlot] = useState<HTMLDivElement | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(() => SETTINGS_ITEMS.some((item) => item.to === location.pathname));
  const [socialOpen, setSocialOpen] = useState(() => SOCIAL_ITEMS.some((item) => item.to === location.pathname));
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  const pendingQueriesRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (SETTINGS_ITEMS.some((item) => item.to === location.pathname)) setSettingsOpen(true);
  }, [location.pathname]);

  useEffect(() => {
    if (SOCIAL_ITEMS.some((item) => item.to === location.pathname)) setSocialOpen(true);
  }, [location.pathname]);
  useEffect(() => {
    setMobileNavOpen(false);
  }, [location.pathname]);
  useEffect(() => {
    if (!mobileNavOpen) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileNavOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mobileNavOpen]);

  const handleEvent = useCallback((type: string, payload?: unknown) => {
    const pending = pendingQueriesRef.current;
    const add = (...keys: string[]) => { for (const key of keys) pending.add(key); };
    const eventData = payload && typeof payload === 'object' && 'data' in payload
      ? (payload as { data?: unknown }).data
      : payload;
    const action = eventData && typeof eventData === 'object' ? String((eventData as { action?: unknown }).action ?? '') : '';
    if (type === 'message') {
      const message = eventData && typeof eventData === 'object'
        ? (eventData as { message?: { accountId?: unknown; conversationId?: unknown } }).message
        : undefined;
      if (message && typeof message.accountId === 'string' && typeof message.conversationId === 'string') {
        add(`messages:${message.accountId}:${message.conversationId}`);
      } else {
        add('messages');
      }
      add('conversations', 'outbox', 'overview', 'account-overview', 'social');
    }
    else if (type === 'account') add('accounts', 'onboarding', 'overview', 'account-overview', 'account-protections', 'social');
    else if (type === 'outbox') add('outbox', 'messages', 'overview', 'account-overview');
    else if (type === 'risk') add('risk-events', 'account-overview', 'account-protections', 'accounts', 'overview', 'outbox');
    else if (type === 'social') add('social', 'conversations');
    else if (type === 'agent') {
      if (['queued', 'tool_called', 'tool_failed', 'completed', 'failed', 'delivery_failed'].includes(action)) add('agent:runs');
      else if (action === 'reply_policy' || action === 'reply_policy_bulk') add('agent:conversation-replies');
      else add('agent', 'overview', 'outbox');
    }
    if (pending.size === 0) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      const prefixes = new Set(pending);
      pending.clear();
      const allMessages = prefixes.has('messages');
      const agentRuns = prefixes.has('agent:runs');
      const agentReplies = prefixes.has('agent:conversation-replies');
      const messageTargets = new Set(
        [...prefixes].filter((key) => key.startsWith('messages:')).map((key) => key.slice('messages:'.length)),
      );
      void queryClient.invalidateQueries({
        predicate: (query) => {
          const first = String(query.queryKey[0]);
          if (first === 'session') return false;
          if (first === 'messages') {
            return allMessages || messageTargets.has(`${String(query.queryKey[1])}:${String(query.queryKey[2])}`);
          }
          if (first === 'agent' && !prefixes.has('agent')) {
            const second = String(query.queryKey[1]);
            if (second === 'runs') return agentRuns;
            if (second === 'conversation-replies') return agentReplies;
            return false;
          }
          return prefixes.has(first);
        },
      });
    }, 120);
  }, [queryClient]);
  const resyncAfterReconnect = useCallback(() => {
    void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
  }, [queryClient]);
  useBridgeEvents(handleEvent, setLive, resyncAfterReconnect);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const routeMeta = ROUTE_META[location.pathname] ?? ROUTE_META['/'];
  const pending = overview?.totals.pending ?? 0;

  const refreshAll = async () => {
    setRefreshing(true);
    try {
      await queryClient.refetchQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="wb-shell">
      <aside id="wb-primary-nav" className={`wb-sider${mobileNavOpen ? ' is-mobile-open' : ''}`}>
        <div className="wb-brand">
          <img src="/favicon.svg" alt="" width={36} height={36} draggable={false} style={{ flex: '0 0 36px' }} />
          <div className="wb-brand-text">
            <div className="wb-brand-name">wx-bridge</div>
          </div>
          <BeButton
            type="text"
            size="small"
            className="wb-mobile-drawer-close"
            icon={<CloseOutlined />}
            aria-label="关闭导航菜单"
            title="关闭导航菜单"
            onClick={() => setMobileNavOpen(false)}
          />
        </div>
        <nav className="wb-nav" aria-label="主导航">
          {NAV_ITEMS.map((item) => (
            <Fragment key={item.to}>
              {item.to === '/outbox' ? (
                <div className="wb-nav-group">
                  <BeButton
                    type="text"
                    className={`wb-nav-item wb-nav-group-toggle ${SOCIAL_ITEMS.some((entry) => entry.to === location.pathname) ? 'active-parent' : ''}`}
                    onClick={() => setSocialOpen((open) => !open)}
                    aria-expanded={socialOpen}
                    aria-label="社交"
                    title="社交"
                  >
                    <span className="wb-nav-icon"><TeamOutlined /></span>
                    <span className="wb-nav-text">社交</span>
                    <DownOutlined className={`wb-nav-caret ${socialOpen ? 'open' : ''}`} aria-hidden />
                  </BeButton>
                  {socialOpen ? (
                    <div className="wb-nav-sub">
                      {SOCIAL_ITEMS.map((entry) => (
                        <NavLink key={entry.to} to={entry.to} onClick={() => setMobileNavOpen(false)} className={({ isActive }) => `wb-nav-item wb-nav-sub-item ${isActive ? 'active' : ''}`} aria-label={entry.label} title={entry.label}>
                          <span className="wb-nav-icon">{entry.icon}</span>
                          <span className="wb-nav-text">{entry.label}</span>
                        </NavLink>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <NavLink to={item.to} end={item.end} onClick={() => setMobileNavOpen(false)} className={({ isActive }) => `wb-nav-item ${isActive ? 'active' : ''}`} aria-label={item.label} title={item.label}>
                <span className="wb-nav-icon">{item.icon}</span>
                <span className="wb-nav-text">{item.label}</span>
                {item.badge === 'pending' && pending > 0 ? <span className="wb-nav-badge">{pending}</span> : null}
              </NavLink>
            </Fragment>
          ))}
          <div className="wb-nav-group">
            <BeButton
              type="text"
              className={`wb-nav-item wb-nav-group-toggle ${SETTINGS_ITEMS.some((item) => item.to === location.pathname) ? 'active-parent' : ''}`}
              onClick={() => setSettingsOpen((open) => !open)}
              aria-expanded={settingsOpen}
              aria-label="设置"
              title="设置"
            >
              <span className="wb-nav-icon"><SettingOutlined /></span>
              <span className="wb-nav-text">设置</span>
              <DownOutlined className={`wb-nav-caret ${settingsOpen ? 'open' : ''}`} aria-hidden />
            </BeButton>
            {settingsOpen ? (
              <div className="wb-nav-sub">
                {SETTINGS_ITEMS.map((item) => (
                  <NavLink key={item.to} to={item.to} onClick={() => setMobileNavOpen(false)} className={({ isActive }) => `wb-nav-item wb-nav-sub-item ${isActive ? 'active' : ''}`} aria-label={item.label} title={item.label}>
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
            <strong>wx-bridge</strong> · v{overview?.version ?? '0.1.0'}
          </span>
        </div>
      </aside>
      {mobileNavOpen ? (
        <div
          className="wb-mobile-nav-backdrop"
          role="presentation"
          onClick={() => setMobileNavOpen(false)}
        />
      ) : null}

      <div className="wb-main">
        <header className="wb-topbar">
          <div className="wb-topbar-left">
            <BeButton
              type="text"
              size="small"
              className="wb-mobile-menu-btn"
              icon={<MenuOutlined />}
              aria-label="打开导航菜单"
              aria-controls="wb-primary-nav"
              aria-expanded={mobileNavOpen}
              title="导航菜单"
              onClick={() => setMobileNavOpen(true)}
            />
            <div className="wb-route-crumb" aria-label="当前位置">
              <span className="wb-route-section">{routeMeta.section}</span>
              <span className="wb-route-sep" aria-hidden="true">/</span>
              <h1 className="wb-route-label">{routeMeta.label}</h1>
            </div>
            {accounts.length > 0 ? (
              <>
                <span className="wb-topbar-divider" aria-hidden="true" />
                <span className="wb-topbar-account-mark" aria-hidden="true"><RobotOutlined /></span>
                <Select
                  value={selectedId ?? undefined}
                  onChange={setSelectedId}
                  variant="borderless"
                  popupMatchSelectWidth={false}
                  className="wb-topbar-account"
                  aria-label="切换当前账号"
                  style={{ minWidth: 160, maxWidth: 230, fontWeight: 600 }}
                  options={accounts.map((account) => ({
                    value: account.id,
                    label: `${account.name} · ${STATUS_META[account.status].label}`,
                  }))}
                />
              </>
            ) : (
              <span className="wb-topbar-caption">尚未接入账号</span>
            )}
          </div>
          <div className="wb-topbar-right">
            <div className="wb-topbar-actions" ref={setActionSlot} />
            <span className="wb-topbar-divider wb-topbar-status-divider" aria-hidden="true" />
            <span className={`wb-status-tag ${live ? 'on' : ''}`} title={live ? '实时连接正常' : '实时连接中断，正在自动重连'}>
              <i className={`wb-live-dot ${live ? 'on' : ''}`} />
              {live ? '已连接' : '未连接'}
            </span>
            <BeButton
              type="text"
              size="small"
              icon={<ReloadOutlined />}
              loading={refreshing}
              onClick={() => void refreshAll()}
              aria-label="刷新"
              title="刷新"
              className="wb-refresh-btn"
            />
          </div>
        </header>

        <main className={`wb-content${location.pathname === '/reply-settings' ? ' wb-content-flat' : ''}`}>
          <PageActionSlotContext.Provider value={actionSlot}>
          <div className="wb-route-stage" key={location.pathname}>
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/messages" element={<MessagesPage />} />
            <Route path="/social" element={<Navigate to="/social/requests" replace />} />
            <Route path="/social/requests" element={<SocialPage section="requests" />} />
            <Route path="/social/contacts" element={<SocialPage section="contacts" />} />
            <Route path="/social/moments" element={<SocialPage section="moments" />} />
            <Route path="/social/groups" element={<SocialPage section="groups" />} />
            <Route path="/rules" element={<Navigate to="/messages" replace />} />
            <Route path="/agent" element={<Navigate to="/messages" replace />} />
            <Route path="/api-keys" element={<ApiKeysPage />} />
            <Route path="/agent-settings" element={<AgentSettingsPage />} />
            <Route path="/reply-settings" element={<ReplySettingsPage />} />
            <Route path="/outbox" element={<OutboxPage />} />
            <Route path="/risk" element={<RiskPage />} />
            <Route path="/accounts" element={<AccountsPage />} />
            <Route path="/api-management" element={<Navigate to="/" replace />} />
            <Route path="/integrations" element={<Navigate to="/" replace />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          </div>
          </PageActionSlotContext.Provider>
        </main>
      </div>
    </div>
  );
}

const router = createBrowserRouter([{ path: '*', element: <Shell /> }]);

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
      <RouterProvider router={router} />
    </AppStateProvider>
  );
}
