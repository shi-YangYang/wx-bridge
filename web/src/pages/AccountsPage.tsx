import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Checkbox, Form, Input, Modal, Popconfirm, Radio, Spin } from 'antd';
import { CheckCircleFilled, EditOutlined, PlusOutlined, QrcodeOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime, formatShort, PROFILE_LABEL, RISK_TYPE_LABEL } from '@/lib/format';
import type { AccountView, GovernorProfile } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EntityAvatar, LoadingBlock, StatusBadge } from '@/components/ui';
import { PageActions } from '@/components/PageChrome';

interface AccountFormValues {
  name: string;
  adapter?: 'sidecar' | 'mock';
  baseUrl?: string;
  apiKey?: string;
  skipWarmup?: boolean;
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
  const { accounts, loading, setSelectedId, overview } = useAppState();
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editAccount, setEditAccount] = useState<AccountView | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [loginAccountId, setLoginAccountId] = useState('');
  const [loginAccountName, setLoginAccountName] = useState('');

  const onboardingQuery = useQuery({
    queryKey: ['onboarding'],
    queryFn: () => api<OnboardingInfo>('/api/onboarding'),
    retry: false,
  });
  const localMode = Boolean(onboardingQuery.data?.local.available);
  const localAccountIds = new Set(onboardingQuery.data?.local.accountIds ?? []);
  const canAdd = onboardingQuery.data ? (!localMode || onboardingQuery.data.local.canAdd) : false;

  const invalidate = () => invalidateBridgeQueries(queryClient);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/accounts/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('账号已删除');
      void invalidate();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const beginLogin = (accountId: string, name: string) => {
    queryClient.setQueryData<LoginResponse>(['onboarding', 'login', accountId], startingLogin());
    setLoginAccountId(accountId);
    setLoginAccountName(name);
    setLoginOpen(true);
  };

  if (loading || onboardingQuery.isLoading) return <LoadingBlock rows={5} />;

  return (
    <>
      {canAdd && accounts.length > 0 ? (
        <PageActions>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setModalOpen(true)}>
            添加账号
          </Button>
        </PageActions>
      ) : null}

      {accounts.length === 0 ? (
        <div className="wb-onboarding-simple">
          <div className="wb-onboarding-icon"><QrcodeOutlined /></div>
          <div className="wb-onboarding-title">添加你的微信</div>
          <div className="wb-onboarding-desc">
            {localMode ? '输入一个账号名称，然后用手机微信扫码登录。' : '添加账号并连接微信，开始管理消息与自动回复。'}
          </div>
          {canAdd ? (
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setModalOpen(true)}>
              添加账号
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="wb-account-grid">
          {accounts.map((account) => {
            const seniority = account.warmupStartedAt ? `接入于 ${formatDateTime(account.warmupStartedAt)}` : '已跳过养号期';
            const canLogin = localAccountIds.has(account.id) && !account.connected;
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
                  <StatusBadge status={account.status} />
                </div>

                <dl className="wb-kv">
                  <dt>发送策略</dt>
                  <dd>{PROFILE_LABEL[account.profile as GovernorProfile]} · {seniority}</dd>
                  <dt>风控记录</dt>
                  <dd>
                    {account.riskStrikes > 0
                      ? `连续 ${account.riskStrikes} 次${account.riskReason ? ` · ${RISK_TYPE_LABEL[account.riskReason] ?? account.riskReason}` : ''}${account.riskUntil ? ` · 至 ${formatShort(account.riskUntil)}` : ''}`
                      : '暂无风控记录'}
                  </dd>
                </dl>

                <div className="wb-account-actions">
                  {canLogin ? (
                    <Button
                      size="small"
                      type="primary"
                      icon={<QrcodeOutlined />}
                      onClick={() => beginLogin(account.id, account.name)}
                    >
                      扫码登录
                    </Button>
                  ) : null}
                  <Button
                    size="small"
                    icon={<EditOutlined />}
                    onClick={() => setEditAccount(account)}
                  >
                    编辑
                  </Button>
                  <Popconfirm
                    title="删除这个账号？"
                    description="账号的聊天记录、发送队列与风控记录会一并删除，且无法恢复。"
                    okText="删除账号"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => deleteMutation.mutate(account.id)}
                  >
                    <Button
                      size="small"
                      type="text"
                      danger
                      loading={deleteMutation.isPending && deleteMutation.variables === account.id}
                    >
                      删除
                    </Button>
                  </Popconfirm>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <AccountModal
        open={modalOpen}
        localMode={localMode}
        mockAvailable={overview?.features.mock ?? false}
        onClose={() => setModalOpen(false)}
        onSaved={(account, startLogin) => {
          setModalOpen(false);
          if (account) setSelectedId(account.id);
          void invalidate();
          if (startLogin && account) beginLogin(account.id, account.name || '微信');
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
        open={loginOpen}
        accountId={loginAccountId}
        accountName={loginAccountName}
        onClose={() => setLoginOpen(false)}
      />
    </>
  );
}

function LoginModal({
  open,
  accountId,
  accountName,
  onClose,
}: {
  open: boolean;
  accountId: string;
  accountName: string;
  onClose: () => void;
}) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [qrTick, setQrTick] = useState(() => Date.now());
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
  });

  const start = () => {
    if (!accountId) return;
    queryClient.setQueryData<LoginResponse>(queryKey, startingLogin());
    startMutation.mutate();
  };

  useEffect(() => {
    if (!open || !accountId) return;
    start();
    setQrTick(Date.now());
    const timer = window.setInterval(() => setQrTick(Date.now()), 2000);
    return () => window.clearInterval(timer);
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
        onSettled: () => {
          onClose();
          void queryClient.invalidateQueries({ queryKey });
        },
      });
      return;
    }
    onClose();
  };

  return (
    <Modal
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
            <Button type="primary" onClick={onClose}>完成</Button>
          </div>
        ) : status === 'failed' || status === 'cancelled' ? (
          <div className="wb-login-fail">
            <div className="wb-login-fail-title">登录未完成</div>
            <div className="wb-login-status">{login?.message || '请重新获取二维码'}</div>
            <div className="wb-login-actions">
              <Button type="primary" loading={startMutation.isPending} onClick={start}>重新获取二维码</Button>
              <Button onClick={onClose}>取消</Button>
            </div>
          </div>
        ) : (
          <>
            <div className="wb-login-qr">
              {login?.authenticated ? (
                <Spin />
              ) : login?.qrReady ? (
                <img
                  key={qrTick}
                  src={`/api/onboarding/login/qr.png?${accountQuery}&t=${qrTick}`}
                  alt="微信登录二维码"
                  draggable={false}
                />
              ) : (
                <div className="wb-login-qr-placeholder">
                  <Spin />
                  <span>正在生成二维码…</span>
                </div>
              )}
            </div>
            <div className="wb-login-status">
              {login?.authenticated
                ? '已扫码，正在完成登录…'
                : status === 'starting'
                  ? '正在启动登录服务…'
                  : '请使用手机微信扫一扫并确认登录'}
            </div>
            {!login?.authenticated ? <div className="wb-login-hint">打开手机微信 → 扫一扫</div> : null}
            <Button onClick={close} loading={cancelMutation.isPending}>取消</Button>
          </>
        )}
      </div>
    </Modal>
  );
}

function AccountModal({
  open,
  localMode,
  mockAvailable,
  onClose,
  onSaved,
}: {
  open: boolean;
  localMode: boolean;
  mockAvailable: boolean;
  onClose: () => void;
  onSaved: (account?: { id: string; name?: string }, startLogin?: boolean) => void;
}) {
  const { message: toast } = App.useApp();
  const [form] = Form.useForm<AccountFormValues>();
  const adapter = Form.useWatch('adapter', form);

  useEffect(() => {
    if (!open) return;
    form.resetFields();
    if (!localMode) form.setFieldsValue({ adapter: 'sidecar', skipWarmup: false });
  }, [open, form, localMode]);

  const mutation = useMutation({
    mutationFn: (values: AccountFormValues) => {
      if (localMode) {
        return api<{ account: { id: string; name: string } }>('/api/accounts', {
          method: 'POST',
          body: { name: values.name.trim() },
        });
      }
      const targetAdapter = values.adapter ?? 'sidecar';
      const adapterConfig = targetAdapter === 'sidecar'
        ? { baseUrl: (values.baseUrl ?? '').trim(), ...(values.apiKey?.trim() ? { apiKey: values.apiKey.trim() } : {}) }
        : {};
      return api<{ account: { id: string; name: string } }>('/api/accounts', {
        method: 'POST',
        body: {
          name: values.name.trim(),
          adapter: targetAdapter,
          adapterConfig,
          profile: 'cautious',
          ...(values.skipWarmup ? { warmupStartedAt: null } : {}),
        },
      });
    },
    onSuccess: (data) => {
      toast.success(localMode ? '账号已添加，请扫码登录' : '账号已添加，正在连接');
      onSaved(data.account, localMode);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submit = async () => {
    try {
      const values = await form.validateFields();
      mutation.mutate(values);
    } catch {
      // 校验错误已展示在表单上
    }
  };

  return (
    <Modal
      open={open}
      title="添加账号"
      okText={localMode ? '添加并登录' : '添加并连接'}
      cancelText="取消"
      confirmLoading={mutation.isPending}
      onOk={() => void submit()}
      onCancel={onClose}
      width={localMode ? 440 : 560}
      destroyOnHidden
      maskClosable={!mutation.isPending}
    >
      <Form<AccountFormValues> form={form} layout="vertical" requiredMark={false} style={{ marginTop: 12 }}>
        <Form.Item name="name" label="账号名称" rules={[{ required: true, whitespace: true, message: '请填写账号名称' }, { max: 60, message: '不超过 60 个字符' }]}>
          <Input placeholder="例如：我的微信" maxLength={60} autoComplete="off" onPressEnter={() => void submit()} />
        </Form.Item>

        {localMode ? (
          <div className="wb-account-tip">
            <QrcodeOutlined />
            <span>下一步用手机微信扫码登录</span>
          </div>
        ) : (
          <>
            <Form.Item name="adapter" label="适配器类型">
              <Radio.Group optionType="button" buttonStyle="solid">
                <Radio.Button value="sidecar">Sidecar HTTP</Radio.Button>
                {mockAvailable || adapter === 'mock' ? <Radio.Button value="mock">本地模拟（开发测试）</Radio.Button> : null}
              </Radio.Group>
            </Form.Item>
            {adapter === 'sidecar' ? (
              <>
                <Form.Item
                  name="baseUrl"
                  label="Sidecar 地址"
                  rules={[
                    { required: true, message: '请填写 sidecar 地址' },
                    { pattern: /^https?:\/\/.+/i, message: '请填写以 http:// 或 https:// 开头的地址' },
                  ]}
                >
                  <Input placeholder="例如：http://192.168.1.10:8790" />
                </Form.Item>
                <Form.Item name="apiKey" label="API Key（可选）">
                  <Input.Password placeholder="sidecar 的 API Key" autoComplete="new-password" />
                </Form.Item>
              </>
            ) : (
              <div className="wb-tryout-result" style={{ marginTop: 0, marginBottom: 14 }}>
                本地模拟适配器不连接真实微信，用于开发与演示。
              </div>
            )}
            <Form.Item name="skipWarmup" valuePropName="checked" style={{ marginBottom: 0 }}>
              <Checkbox>跳过养号期</Checkbox>
            </Form.Item>
          </>
        )}
      </Form>
    </Modal>
  );
}

interface AccountEditValues {
  name: string;
  profile?: 'cautious' | 'balanced';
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

  useEffect(() => {
    if (!account) return;
    form.setFieldsValue({
      name: account.name,
      profile: account.profile === 'custom' ? undefined : account.profile,
    });
  }, [account, form]);

  const mutation = useMutation({
    mutationFn: async (values: AccountEditValues) => {
      if (!account) throw new Error('账号不存在');
      const name = values.name.trim();
      await api(`/api/accounts/${encodeURIComponent(account.id)}`, {
        method: 'PATCH',
        body: { name },
      });
      if (values.profile && values.profile !== account.profile) {
        await api(`/api/accounts/${encodeURIComponent(account.id)}/governor`, {
          method: 'PUT',
          body: { profile: values.profile },
        });
      }
    },
    onSuccess: () => {
      toast.success('账号已更新');
      onSaved();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submit = async () => {
    try {
      const values = await form.validateFields();
      mutation.mutate(values);
    } catch {
      // 校验错误已显示在表单中
    }
  };

  return (
    <Modal
      open={Boolean(account)}
      title="编辑账号"
      okText="保存修改"
      cancelText="取消"
      confirmLoading={mutation.isPending}
      onOk={() => void submit()}
      onCancel={onClose}
      width={440}
      destroyOnHidden
      maskClosable={!mutation.isPending}
      cancelButtonProps={{ disabled: mutation.isPending }}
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
          <Input placeholder="例如：我的微信" maxLength={60} autoComplete="off" />
        </Form.Item>
        {account?.profile === 'custom' ? (
          <div className="wb-account-tip">当前为自定义发送策略，如需调整请前往风控中心。</div>
        ) : (
          <Form.Item name="profile" label="发送策略" style={{ marginBottom: 0 }}>
            <Radio.Group optionType="button" buttonStyle="solid">
              <Radio.Button value="cautious">{PROFILE_LABEL.cautious}</Radio.Button>
              <Radio.Button value="balanced">{PROFILE_LABEL.balanced}</Radio.Button>
            </Radio.Group>
          </Form.Item>
        )}
      </Form>
    </Modal>
  );
}
