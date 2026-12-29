import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Form } from 'antd';
import { CheckCircleFilled, EditOutlined, LogoutOutlined, PlusOutlined, QrcodeOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime, formatShort, RISK_TYPE_LABEL } from '@/lib/format';
import type { AccountView } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EntityAvatar, LoadingBlock, StatusBadge } from '@/components/ui';
import { PageActions } from '@/components/PageChrome';
import { BeAlert, BeButton, BeInput, BeModal, BePopconfirm, BeSpin, BeTag } from '@/components/beui';

interface AccountFormValues {
  name: string;
}

interface OnboardingInfo {
  local: {
    available: boolean;
    canAdd: boolean;
    accountIds: string[];
  };
}

type LoginStatus = 'idle' | 'starting' | 'waiting' | 'success' | 'failed' | 'cancelled';

interface LocalLoginSnapshot {
  available: boolean;
  status: LoginStatus;
  message: string;
  authenticated: boolean;
  qrReady: boolean;
  updatedAt: number;
}

interface LoginResponse {
  login: LocalLoginSnapshot;
}

const invalidateBridgeQueries = (queryClient: ReturnType<typeof useQueryClient>) =>
  queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] !== 'session' });

const startingLogin = (): LoginResponse => ({
  login: {
    available: true,
    status: 'starting',
    message: '正在启动登录服务…',
    authenticated: false,
    qrReady: false,
    updatedAt: Date.now(),
  },
});

export function AccountsPage() {
  const { accounts, loading, setSelectedId } = useAppState();
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editAccount, setEditAccount] = useState<AccountView | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [loginAccountId, setLoginAccountId] = useState('');
  const [loginAccountName, setLoginAccountName] = useState('');
  const [loginSessionId, setLoginSessionId] = useState(0);
  const loginSessionRef = useRef(0);

  const onboardingQuery = useQuery({
    queryKey: ['onboarding'],
    queryFn: () => api<OnboardingInfo>('/api/onboarding'),
    retry: false,
  });
  const localAccountIds = new Set(onboardingQuery.data?.local.accountIds ?? []);
  const canAdd = Boolean(onboardingQuery.data?.local.canAdd);

  const invalidate = () => invalidateBridgeQueries(queryClient);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/accounts/${id}`, { method: 'DELETE' }),
    onSuccess: (_result, id) => {
      toast.success('账号已删除');
      queryClient.setQueryData<{ accounts: AccountView[] }>(['accounts'], (old) => (
        old ? { ...old, accounts: old.accounts.filter((account) => account.id !== id) } : old
      ));
      void invalidate();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const logoutMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; remoteOutcome?: string | null }>(`/api/accounts/${id}/logout`, { method: 'POST' }),
    onSuccess: (result) => {
      const remoteConfirmed = !result.remoteOutcome
        || result.remoteOutcome === 'confirmed'
        || result.remoteOutcome === 'not_attempted';
      if (remoteConfirmed) toast.success('已退出登录，下次需重新扫码');
      else toast.warning('本地登录已清除，但微信端退出结果未确认，请检查手机端登录状态');
      void invalidateBridgeQueries(queryClient);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const enableMutation = useMutation({
    mutationFn: (id: string) => api(`/api/accounts/${id}/enable`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('账号已启用');
      void invalidateBridgeQueries(queryClient);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const disableMutation = useMutation({
    mutationFn: (id: string) => api(`/api/accounts/${id}/disable`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('账号已停用，聊天记录与登录态保留');
      void invalidateBridgeQueries(queryClient);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const beginLogin = (accountId: string, name: string) => {
    const sessionId = loginSessionRef.current + 1;
    loginSessionRef.current = sessionId;
    queryClient.setQueryData<LoginResponse>(['onboarding', 'login', accountId], startingLogin());
    setLoginAccountId(accountId);
    setLoginAccountName(name);
    setLoginSessionId(sessionId);
    setLoginOpen(true);
  };

  if (loading || onboardingQuery.isLoading) return <LoadingBlock rows={5} />;

  return (
    <>
      {canAdd && accounts.length > 0 ? (
        <PageActions>
          <BeButton type="primary" icon={<PlusOutlined />} onClick={() => setModalOpen(true)}>
            添加账号
          </BeButton>
        </PageActions>
      ) : null}

      {onboardingQuery.isError ? (
        <BeAlert
          type="warning"
          showIcon
          message="本机登录状态加载失败"
          description={errorMessage(onboardingQuery.error)}
          action={<BeButton size="small" onClick={() => void onboardingQuery.refetch()}>重试</BeButton>}
          style={{ marginBottom: 16 }}
        />
      ) : null}

      {accounts.length === 0 ? (
        <div className="wb-onboarding-simple">
          <div className="wb-onboarding-icon"><QrcodeOutlined /></div>
          <div className="wb-onboarding-title">添加你的微信</div>
          <div className="wb-onboarding-desc">
            输入一个账号名称，然后用手机微信扫码登录。
          </div>
          {canAdd ? (
            <BeButton type="primary" icon={<PlusOutlined />} onClick={() => setModalOpen(true)}>
              添加账号
            </BeButton>
          ) : null}
        </div>
      ) : (
        <div className="wb-account-grid">
          {accounts.map((account) => {
            const seniority = `接入于 ${formatDateTime(account.warmupStartedAt ?? account.createdAt)}`;
            const canLogin = localAccountIds.has(account.id) && account.enabled && account.status === 'offline';
            const canLogout = localAccountIds.has(account.id) && account.enabled && account.status !== 'offline';
            return (
              <div className="wb-account-card" key={account.id}>
                <div className="wb-account-top">
                  <div className="wb-account-id">
                    <EntityAvatar name={account.nickname || account.name} seed={account.id} size={44} accountId={account.id} kind="self" />
                    <div style={{ minWidth: 0 }}>
                      <div className="wb-account-name">{account.name}</div>
                      <div className="wb-account-meta">
                        {account.nickname || (account.wxid ? '微信账号' : '尚未登录微信')}
                      </div>
                    </div>
                  </div>
                  {account.enabled ? <StatusBadge status={account.status} /> : <BeTag>已停用</BeTag>}
                </div>

                <dl className="wb-kv">
                  <dt>接入时间</dt>
                  <dd>{seniority}</dd>
                  <dt>风控记录</dt>
                  <dd>
                    {account.riskStrikes > 0
                      ? `连续 ${account.riskStrikes} 次${account.riskReason ? ` · ${RISK_TYPE_LABEL[account.riskReason] ?? account.riskReason}` : ''}${account.riskUntil ? ` · 至 ${formatShort(account.riskUntil)}` : ''}`
                      : '暂无风控记录'}
                  </dd>
                </dl>

                <div className="wb-account-actions">
                  {!account.enabled ? (
                    <BeButton
                      size="small"
                      type="primary"
                      loading={enableMutation.isPending && enableMutation.variables === account.id}
                      onClick={() => enableMutation.mutate(account.id)}
                    >
                      启用账号
                    </BeButton>
                  ) : (
                    <BePopconfirm
                      title="停用这个账号？"
                      description="停用后会停止连接并取消待发任务，聊天记录与登录态保留，之后可重新启用。"
                      okText="停用"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => disableMutation.mutate(account.id)}
                    >
                      <BeButton
                        size="small"
                        loading={disableMutation.isPending && disableMutation.variables === account.id}
                      >
                        停用
                      </BeButton>
                    </BePopconfirm>
                  )}
                  {canLogin ? (
                    <BeButton
                      size="small"
                      type="primary"
                      icon={<QrcodeOutlined />}
                      onClick={() => beginLogin(account.id, account.name)}
                    >
                      扫码登录
                    </BeButton>
                  ) : null}
                  {canLogout ? (
                    <BePopconfirm
                      title="退出这个微信账号？"
                      description="登出后会清除登录态，下次需要重新扫码登录。"
                      okText="退出登录"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => logoutMutation.mutate(account.id)}
                    >
                      <BeButton
                        size="small"
                        icon={<LogoutOutlined />}
                        loading={logoutMutation.isPending && logoutMutation.variables === account.id}
                      >
                        登出
                      </BeButton>
                    </BePopconfirm>
                  ) : null}
                  <BeButton
                    size="small"
                    icon={<EditOutlined />}
                    onClick={() => setEditAccount(account)}
                  >
                    编辑
                  </BeButton>
                  <BePopconfirm
                    title="删除这个账号？"
                    description="会先退出本机微信登录并清除登录态，再删除聊天记录、发送队列与风控记录，且无法恢复。"
                    okText="删除账号"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => deleteMutation.mutate(account.id)}
                  >
                    <BeButton
                      size="small"
                      type="text"
                      danger
                      loading={deleteMutation.isPending && deleteMutation.variables === account.id}
                    >
                      删除
                    </BeButton>
                  </BePopconfirm>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <AccountModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        onSaved={(account) => {
          setModalOpen(false);
          if (account) {
            queryClient.setQueryData<{ accounts: AccountView[] }>(['accounts'], (old) => {
              if (!old) return old;
              const exists = old.accounts.some((item) => item.id === account.id);
              return {
                ...old,
                accounts: exists
                  ? old.accounts.map((item) => (item.id === account.id ? account : item))
                  : [...old.accounts, account],
              };
            });
            setSelectedId(account.id);
          }
          void invalidate();
          if (account) beginLogin(account.id, account.name || '微信');
        }}
      />

      <AccountEditModal
        account={editAccount}
        onClose={() => setEditAccount(null)}
        onSaved={() => {
          setEditAccount(null);
          void invalidate();
        }}
      />

      <LoginModal
        key={`${loginAccountId}:${loginSessionId}`}
        open={loginOpen}
        accountId={loginAccountId}
        accountName={loginAccountName}
        sessionId={loginSessionId}
        onClose={(sessionId) => {
          if (sessionId === loginSessionRef.current) setLoginOpen(false);
        }}
      />
    </>
  );
}

function LoginModal({
  open,
  accountId,
  accountName,
  sessionId,
  onClose,
}: {
  open: boolean;
  accountId: string;
  accountName: string;
  sessionId: number;
  onClose: (sessionId: number) => void;
}) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const queryKey = ['onboarding', 'login', accountId] as const;
  const accountQuery = accountId ? `accountId=${encodeURIComponent(accountId)}` : '';

  const loginQuery = useQuery({
    queryKey,
    queryFn: () => api<LoginResponse>(`/api/onboarding/login?${accountQuery}`),
    enabled: open && Boolean(accountId),
    retry: false,
    refetchInterval: (query) => {
      if (!open) return false;
      const status = (query.state.data as LoginResponse | undefined)?.login.status;
      return status === 'success' || status === 'failed' || status === 'cancelled' ? false : 1200;
    },
  });

  const startMutation = useMutation({
    mutationFn: () => api<LoginResponse>('/api/onboarding/login', { method: 'POST', body: { accountId, forceQr: true } }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
    },
    onError: (error) => {
      queryClient.setQueryData<LoginResponse>(queryKey, {
        login: { ...startingLogin().login, status: 'failed', message: errorMessage(error) },
      });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () => api<LoginResponse>(`/api/onboarding/login?${accountQuery}`, { method: 'DELETE' }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const start = () => {
    if (!accountId) return;
    queryClient.setQueryData<LoginResponse>(queryKey, startingLogin());
    startMutation.mutate();
  };

  useEffect(() => {
    if (!open || !accountId) return;
    start();
    // 仅在打开弹窗或切换账号时启动一轮新登录
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, accountId]);

  const login = loginQuery.data?.login;
  const status = login?.status ?? 'starting';

  useEffect(() => {
    if (!open || status !== 'success') return;
    toast.success('微信登录成功');
    void invalidateBridgeQueries(queryClient);
  }, [open, status, queryClient, toast]);

  const close = () => {
    if (open && (status === 'starting' || status === 'waiting' || startMutation.isPending)) {
      cancelMutation.mutate(undefined, {
        onSuccess: () => {
          onClose(sessionId);
          void queryClient.invalidateQueries({ queryKey });
        },
      });
      return;
    }
    onClose(sessionId);
  };

  return (
    <BeModal
      open={open}
      title={accountName ? `扫码登录 · ${accountName}` : '扫码登录'}
      footer={null}
      onCancel={close}
      maskClosable={false}
      width={420}
      destroyOnHidden
    >
      <div className="wb-login-panel">
        {status === 'success' ? (
          <div className="wb-login-success">
            <CheckCircleFilled className="wb-login-success-icon" />
            <div className="wb-login-success-title">登录成功</div>
            <div className="wb-login-status">微信账号已在线</div>
            <BeButton type="primary" onClick={() => onClose(sessionId)}>完成</BeButton>
          </div>
        ) : status === 'failed' || status === 'cancelled' ? (
          <div className="wb-login-fail">
            <div className="wb-login-fail-title">登录未完成</div>
            <div className="wb-login-status">{login?.message || '请重新获取二维码'}</div>
            <div className="wb-login-actions">
              <BeButton type="primary" loading={startMutation.isPending} onClick={start}>重新获取二维码</BeButton>
              <BeButton onClick={() => onClose(sessionId)}>取消</BeButton>
            </div>
          </div>
        ) : (
          <>
            <div className="wb-login-qr">
              {login?.authenticated ? (
                <BeSpin />
              ) : login?.qrReady ? (
                <QrCodeImage accountQuery={accountQuery} />
              ) : (
                <div className="wb-login-qr-placeholder">
                  <BeSpin />
                  <span>正在生成二维码…</span>
                </div>
              )}
            </div>
            <div className="wb-login-status">
              {login?.authenticated
                ? (login.message || '已扫码，正在完成登录…')
                : status === 'starting'
                  ? '正在启动登录服务…'
                  : '请使用手机微信扫一扫并确认登录'}
            </div>
            {!login?.authenticated ? <div className="wb-login-hint">打开手机微信 → 扫一扫</div> : null}
            <BeButton onClick={close} loading={cancelMutation.isPending}>取消</BeButton>
          </>
        )}
      </div>
    </BeModal>
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function QrCodeImage({ accountQuery }: { accountQuery: string }) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let currentUrl: string | null = null;
    let lastBytes: Uint8Array | null = null;
    const controller = new AbortController();

    const load = async () => {
      try {
        const response = await fetch(`/api/onboarding/login/qr.png?${accountQuery}&t=${Date.now()}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (response.ok) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (!cancelled && (!lastBytes || !sameBytes(lastBytes, bytes))) {
            lastBytes = bytes;
            const nextUrl = URL.createObjectURL(new Blob([bytes], { type: response.headers.get('content-type') || 'image/png' }));
            if (currentUrl) URL.revokeObjectURL(currentUrl);
            currentUrl = nextUrl;
            setSrc(nextUrl);
          }
        }
      } catch {
        // 网络抖动时保留上一张二维码，下一轮继续拉取
      }
      if (!cancelled) timer = window.setTimeout(load, 2000);
    };

    void load();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [accountQuery]);

  if (!src) {
    return (
      <div className="wb-login-qr-placeholder">
        <BeSpin />
        <span>正在加载二维码…</span>
      </div>
    );
  }
  return <img src={src} alt="微信登录二维码" draggable={false} />;
}

function AccountModal({
  open,
  onClose,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: (account?: AccountView) => void;
}) {
  const { message: toast } = App.useApp();
  const [form] = Form.useForm<AccountFormValues>();
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    form.resetFields();
  }, [open, form]);

  const mutation = useMutation({
    mutationFn: (values: AccountFormValues) => api<{ account: AccountView }>('/api/accounts', {
      method: 'POST',
      body: { name: values.name.trim() },
    }),
    onSuccess: (data) => {
      toast.success('账号已添加，请扫码登录');
      onSaved(data.account);
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => { submittingRef.current = false; },
  });

  const submit = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    try {
      const values = await form.validateFields();
      mutation.mutate(values);
    } catch {
      // 校验错误已展示在表单上
      submittingRef.current = false;
    }
  };

  return (
    <BeModal
      open={open}
      title="添加账号"
      okText="添加并登录"
      cancelText="取消"
      confirmLoading={mutation.isPending}
      onOk={() => void submit()}
      onCancel={() => { if (!submittingRef.current) onClose(); }}
      width={440}
      destroyOnHidden
      maskClosable={!mutation.isPending}
      closable={!mutation.isPending}
      keyboard={!mutation.isPending}
      cancelButtonProps={{ disabled: mutation.isPending }}
    >
      <Form<AccountFormValues> form={form} layout="vertical" requiredMark={false} style={{ marginTop: 12 }}>
        <Form.Item name="name" label="账号名称" rules={[{ required: true, whitespace: true, message: '请填写账号名称' }, { max: 60, message: '不超过 60 个字符' }]}>
          <BeInput placeholder="例如：我的微信" maxLength={60} autoComplete="off" onPressEnter={() => void submit()} />
        </Form.Item>

        <div className="wb-account-tip">
          <QrcodeOutlined />
          <span>下一步用手机微信扫码登录</span>
        </div>
      </Form>
    </BeModal>
  );
}

interface AccountEditValues {
  name: string;
}

function AccountEditModal({
  account,
  onClose,
  onSaved,
}: {
  account: AccountView | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { message: toast } = App.useApp();
  const [form] = Form.useForm<AccountEditValues>();
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!account) return;
    form.setFieldsValue({ name: account.name });
  }, [account, form]);

  const mutation = useMutation({
    mutationFn: async (values: AccountEditValues) => {
      if (!account) throw new Error('账号不存在');
      const name = values.name.trim();
      await api(`/api/accounts/${encodeURIComponent(account.id)}`, {
        method: 'PATCH',
        body: { name },
      });
    },
    onSuccess: () => {
      toast.success('账号已更新');
      onSaved();
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => { submittingRef.current = false; },
  });

  const submit = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    try {
      const values = await form.validateFields();
      mutation.mutate(values);
    } catch {
      // 校验错误已显示在表单中
      submittingRef.current = false;
    }
  };

  return (
    <BeModal
      open={Boolean(account)}
      title="编辑账号"
      okText="保存修改"
      cancelText="取消"
      confirmLoading={mutation.isPending}
      onOk={() => void submit()}
      onCancel={() => { if (!submittingRef.current) onClose(); }}
      width={440}
      destroyOnHidden
      maskClosable={!mutation.isPending}
      cancelButtonProps={{ disabled: mutation.isPending }}
      closable={!mutation.isPending}
      keyboard={!mutation.isPending}
    >
      <Form<AccountEditValues>
        form={form}
        layout="vertical"
        requiredMark={false}
        style={{ marginTop: 12 }}
        onFinish={() => void submit()}
      >
        <Form.Item
          name="name"
          label="账号名称"
          rules={[
            { required: true, whitespace: true, message: '请填写账号名称' },
            { max: 60, message: '不超过 60 个字符' },
          ]}
        >
          <BeInput placeholder="例如：我的微信" maxLength={60} autoComplete="off" />
        </Form.Item>
      </Form>
    </BeModal>
  );
}
