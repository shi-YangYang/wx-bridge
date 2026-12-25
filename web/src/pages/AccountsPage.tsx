import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Checkbox, Form, Input, Modal, Popconfirm, Radio, Spin } from 'antd';
import { CheckCircleFilled, PlusOutlined, QrcodeOutlined, RobotOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime, formatShort, PROFILE_LABEL, RISK_TYPE_LABEL } from '@/lib/format';
import type { AccountView, GovernorProfile } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EntityAvatar, LoadingBlock, PageHeader, StatusBadge } from '@/components/ui';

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
    accountId: string | null;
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

export function AccountsPage() {
  const { accounts, loading, selectedId, setSelectedId, overview } = useAppState();
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<AccountView | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [loginAccountName, setLoginAccountName] = useState('');

  const onboardingQuery = useQuery({
    queryKey: ['onboarding'],
    queryFn: () => api<OnboardingInfo>('/api/onboarding'),
    retry: false,
  });
  const localMode = Boolean(onboardingQuery.data?.local.available);
  const localAccountId = onboardingQuery.data?.local.accountId ?? null;
  const addAllowed = !localMode || !localAccountId;

  const invalidate = () => invalidateBridgeQueries(queryClient);

  const actionMutation = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'pause' | 'resume' | 'enable' | 'disable' }) =>
      api(`/api/accounts/${id}/${action}`, { method: 'POST', body: {} }),
    onSuccess: (_data, variables) => {
      const label = { pause: '已暂停发送', resume: '已恢复发送', enable: '账号已启用，正在连接', disable: '账号已停用并断开连接' }[variables.action];
      toast.success(label);
      void invalidate();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/accounts/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('账号已删除');
      void invalidate();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const openCreate = () => {
    setEditing(null);
    setModalOpen(true);
  };
  const openEdit = (account: AccountView) => {
    setEditing(account);
    setModalOpen(true);
  };
  const beginLogin = (name: string) => {
    queryClient.setQueryData<LoginResponse>(['onboarding', 'login'], {
      login: {
        available: true,
        status: 'starting',
        message: '正在启动登录服务…',
        authenticated: false,
        qrReady: false,
        updatedAt: Date.now(),
      },
    });
    setLoginAccountName(name);
    setLoginOpen(true);
  };

  if (loading || onboardingQuery.isLoading) return <LoadingBlock rows={5} />;

  return (
    <>
      <PageHeader
        title="账号"
        actions={
          addAllowed && accounts.length > 0 ? (
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              添加账号
            </Button>
          ) : undefined
        }
      />

      {accounts.length === 0 ? (
        <div className="wb-card wb-onboarding-simple">
          <div className="wb-onboarding-icon"><QrcodeOutlined /></div>
          <div className="wb-onboarding-title">添加你的微信</div>
          <div className="wb-onboarding-desc">
            {localMode ? '输入一个账号名称，然后用手机微信扫码登录。' : '添加账号并连接微信，开始管理消息与自动回复。'}
          </div>
          {addAllowed ? (
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              添加账号
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="wb-account-grid">
          {accounts.map((account) => {
            const seniority = account.warmupStartedAt ? `接入于 ${formatDateTime(account.warmupStartedAt)}` : '已跳过养号期';
            const isLocalAccount = localMode && localAccountId === account.id;
            return (
              <div className="wb-card wb-account-card" key={account.id}>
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
                  <dd>
                    {PROFILE_LABEL[account.profile as GovernorProfile]} · {seniority}
                  </dd>
                  <dt>风控记录</dt>
                  <dd>
                    {account.riskStrikes > 0
                      ? `连续 ${account.riskStrikes} 次${account.riskReason ? ` · ${RISK_TYPE_LABEL[account.riskReason] ?? account.riskReason}` : ''}${account.riskUntil ? ` · 至 ${formatShort(account.riskUntil)}` : ''}`
                      : '暂无风控记录'}
                  </dd>
                </dl>

                <div className="wb-account-actions">
                  {isLocalAccount && account.status === 'offline' ? (
                    <Button
                      size="small"
                      type="primary"
                      icon={<QrcodeOutlined />}
                      onClick={() => beginLogin(account.name)}
                    >
                      扫码登录
                    </Button>
                  ) : null}
                  <Button size="small" onClick={() => openEdit(account)}>
                    编辑
                  </Button>
                  {account.status === 'paused' || account.status === 'risk_paused' ? (
                    <Button
                      size="small"
                      type="primary"
                      loading={actionMutation.isPending && actionMutation.variables?.id === account.id}
                      onClick={() => actionMutation.mutate({ id: account.id, action: 'resume' })}
                    >
                      恢复
                    </Button>
                  ) : (
                    <Button
                      size="small"
                      loading={actionMutation.isPending && actionMutation.variables?.id === account.id}
                      onClick={() => actionMutation.mutate({ id: account.id, action: 'pause' })}
                    >
                      暂停
                    </Button>
                  )}
                  {account.enabled ? (
                    <Popconfirm
                      title="停用这个账号？"
                      description="停用后连接会断开，队列中的消息会保留到重新启用。"
                      okText="停用"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => actionMutation.mutate({ id: account.id, action: 'disable' })}
                    >
                      <Button size="small" danger>
                        停用
                      </Button>
                    </Popconfirm>
                  ) : (
                    <Button size="small" onClick={() => actionMutation.mutate({ id: account.id, action: 'enable' })}>
                      启用
                    </Button>
                  )}
                  <Popconfirm
                    title="删除这个账号？"
                    description="将同时删除该账号的消息、联系人、发送队列与风控记录，且无法恢复。"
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
                  {selectedId !== account.id ? (
                    <button type="button" className="wb-link" style={{ marginLeft: 'auto' }} onClick={() => setSelectedId(account.id)}>
                      切换为当前账号
                    </button>
                  ) : (
                    <span style={{ marginLeft: 'auto', fontSize: 13.5, color: 'var(--wb-ink-2)' }}>
                      当前账号
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <AccountModal
        open={modalOpen}
        editing={editing}
        localMode={localMode}
        mockAvailable={overview?.features.mock ?? false}
        onClose={() => setModalOpen(false)}
        onSaved={(account, startLogin) => {
          setModalOpen(false);
          if (account) setSelectedId(account.id);
          void invalidate();
          if (startLogin && account) beginLogin(account.name || '微信');
        }}
      />

      <LoginModal
        open={loginOpen}
        accountName={loginAccountName}
        onClose={() => setLoginOpen(false)}
      />
    </>
  );
}

function LoginModal({ open, accountName, onClose }: { open: boolean; accountName: string; onClose: () => void }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [qrTick, setQrTick] = useState(() => Date.now());

  const loginQuery = useQuery({
    queryKey: ['onboarding', 'login'],
    queryFn: () => api<LoginResponse>('/api/onboarding/login'),
    enabled: open,
    retry: false,
    refetchInterval: (query) => {
      if (!open) return false;
      const status = (query.state.data as LoginResponse | undefined)?.login.status;
      return status === 'success' || status === 'failed' || status === 'cancelled' ? false : 1200;
    },
  });

  const startMutation = useMutation({
    mutationFn: () => api<LoginResponse>('/api/onboarding/login', { method: 'POST', body: { forceQr: true } }),
    onSuccess: (data) => {
      queryClient.setQueryData(['onboarding', 'login'], data);
    },
    onError: (error) => {
      queryClient.setQueryData<LoginResponse>(['onboarding', 'login'], {
        login: {
          available: true,
          status: 'failed',
          message: errorMessage(error),
          authenticated: false,
          qrReady: false,
          updatedAt: Date.now(),
        },
      });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () => api<LoginResponse>('/api/onboarding/login', { method: 'DELETE' }),
    onSuccess: (data) => {
      queryClient.setQueryData(['onboarding', 'login'], data);
    },
  });

  const start = () => {
    queryClient.setQueryData<LoginResponse>(['onboarding', 'login'], {
      login: {
        available: true,
        status: 'starting',
        message: '正在启动登录服务…',
        authenticated: false,
        qrReady: false,
        updatedAt: Date.now(),
      },
    });
    startMutation.mutate();
  };

  useEffect(() => {
    if (!open) return;
    start();
    setQrTick(Date.now());
    const timer = window.setInterval(() => setQrTick(Date.now()), 2000);
    return () => window.clearInterval(timer);
    // 仅在打开弹窗时启动一轮新登录
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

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
          void queryClient.invalidateQueries({ queryKey: ['onboarding', 'login'] });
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
                  src={`/api/onboarding/login/qr.png?t=${qrTick}`}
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
  editing,
  localMode,
  mockAvailable,
  onClose,
  onSaved,
}: {
  open: boolean;
  editing: AccountView | null;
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
    if (editing) {
      form.setFieldsValue({
        name: editing.name,
        adapter: editing.adapter,
        baseUrl: editing.adapter === 'sidecar' ? editing.adapterConfig.baseUrl ?? '' : '',
        apiKey: editing.adapter === 'sidecar' ? editing.adapterConfig.apiKey ?? '' : '',
      });
    } else {
      form.resetFields();
      if (!localMode) form.setFieldsValue({ adapter: 'sidecar', skipWarmup: false });
    }
  }, [open, editing, form, localMode]);

  const mutation = useMutation({
    mutationFn: (values: AccountFormValues) => {
      if (localMode) {
        if (editing) {
          return api<{ account: { id: string; name: string } }>(`/api/accounts/${editing.id}`, {
            method: 'PATCH',
            body: { name: values.name.trim() },
          });
        }
        return api<{ account: { id: string; name: string } }>('/api/accounts', {
          method: 'POST',
          body: { name: values.name.trim() },
        });
      }
      const targetAdapter = values.adapter ?? 'sidecar';
      const adapterConfig = targetAdapter === 'sidecar'
        ? { baseUrl: (values.baseUrl ?? '').trim(), ...(values.apiKey?.trim() ? { apiKey: values.apiKey.trim() } : {}) }
        : {};
      if (editing) {
        return api<{ account: { id: string; name: string } }>(`/api/accounts/${editing.id}`, {
          method: 'PATCH',
          body: { name: values.name.trim(), adapterConfig },
        });
      }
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
      toast.success(editing ? '账号名称已保存' : localMode ? '账号已添加，请扫码登录' : '账号已添加，正在连接');
      onSaved(data.account, localMode && !editing);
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
      title={editing ? '编辑账号' : '添加账号'}
      okText={editing ? '保存' : localMode ? '添加并登录' : '添加并连接'}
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
          !editing ? (
            <div className="wb-account-tip">
              <QrcodeOutlined />
              <span>下一步用手机微信扫码登录</span>
            </div>
          ) : null
        ) : (
          <>
            <Form.Item name="adapter" label="适配器类型">
              <Radio.Group disabled={Boolean(editing)} optionType="button" buttonStyle="solid">
                <Radio.Button value="sidecar">Sidecar HTTP</Radio.Button>
                {mockAvailable || adapter === 'mock' ? <Radio.Button value="mock">本地模拟（开发测试）</Radio.Button> : null}
              </Radio.Group>
            </Form.Item>
            {adapter === 'sidecar' || editing ? (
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
            {!editing ? (
              <Form.Item name="skipWarmup" valuePropName="checked" style={{ marginBottom: 0 }}>
                <Checkbox>跳过养号期</Checkbox>
              </Form.Item>
            ) : null}
          </>
        )}
      </Form>
    </Modal>
  );
}
