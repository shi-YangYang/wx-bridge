import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { App, Button, Checkbox, Form, Input, Modal, Popconfirm, Radio } from 'antd';
import { PlusOutlined, RobotOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { ADAPTER_LABEL, formatDateTime, formatShort, PROFILE_LABEL, RISK_TYPE_LABEL } from '@/lib/format';
import type { AccountView, GovernorProfile } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { InitialAvatar, LoadingBlock, PageHeader, StatusBadge } from '@/components/ui';

interface AccountFormValues {
  name: string;
  adapter: 'sidecar' | 'mock';
  baseUrl?: string;
  apiKey?: string;
  skipWarmup?: boolean;
}

export function AccountsPage() {
  const { accounts, loading, selectedId, setSelectedId, overview } = useAppState();
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<AccountView | null>(null);

  const invalidate = () => queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] !== 'session' });

  const actionMutation = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'pause' | 'resume' | 'enable' | 'disable' }) =>
      api(`/api/accounts/${id}/${action}`, { method: 'POST', body: {} }),
    onSuccess: (_data, variables) => {
      const label = { pause: '已暂停发送', resume: '已恢复发送', enable: '账号已启用，正在连接适配器', disable: '账号已停用并断开连接' }[variables.action];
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

  if (loading) return <LoadingBlock rows={6} />;

  const openCreate = () => {
    setEditing(null);
    setModalOpen(true);
  };
  const openEdit = (account: AccountView) => {
    setEditing(account);
    setModalOpen(true);
  };

  return (
    <>
      <PageHeader
        title="账号"
        description="一个账号对应一个微信身份与一条传输连接。核心不直接接触微信协议，而是通过 Sidecar HTTP 适配器连接你选择的传输实现。"
        actions={
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            添加账号
          </Button>
        }
      />

      {accounts.length === 0 ? (
        <div className="wb-card wb-onboarding">
          <div className="wb-onboarding-head">
            <div className="wb-empty-icon" style={{ marginBottom: 0 }}>
              <RobotOutlined />
            </div>
            <div>
              <div className="wb-empty-title">接入第一个微信账号</div>
              <div className="wb-muted" style={{ fontSize: 13, marginTop: 2 }}>
                核心服务负责消息、规则、队列与风控；真正的微信收发由 sidecar 完成。
              </div>
            </div>
          </div>
          <div className="wb-step-grid">
            <div className="wb-step">
              <div className="wb-step-num">1</div>
              <div className="wb-step-title">启动 sidecar</div>
              <div className="wb-step-desc">
                在已登录微信桌面客户端的 Windows 机器上运行 <span className="wb-mono">sidecars/wxauto</span>，记下它监听的地址与 API Key。
              </div>
            </div>
            <div className="wb-step">
              <div className="wb-step-num">2</div>
              <div className="wb-step-title">添加账号</div>
              <div className="wb-step-desc">选择「Sidecar HTTP」，填写 sidecar 的地址与 API Key。连接成功后账号会显示为在线。</div>
            </div>
            <div className="wb-step">
              <div className="wb-step-num">3</div>
              <div className="wb-step-title">配置自动回复与接入</div>
              <div className="wb-step-desc">在「自动回复」里添加关键词规则，或在「接入」里创建 Bot API 令牌与 Webhook，让外部机器人收发消息。</div>
            </div>
          </div>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            添加账号
          </Button>
        </div>
      ) : (
        <div className="wb-account-grid">
          {accounts.map((account) => {
            const seniority = account.warmupStartedAt ? `接入于 ${formatDateTime(account.warmupStartedAt)}` : '已跳过养号期';
            return (
              <div className="wb-card wb-account-card" key={account.id}>
                <div className="wb-account-top">
                  <div className="wb-account-id">
                    <InitialAvatar name={account.name} seed={account.id} size={44} />
                    <div style={{ minWidth: 0 }}>
                      <div className="wb-account-name">{account.name}</div>
                      <div className="wb-account-meta">
                        {account.nickname || account.wxid ? `${account.nickname ?? '微信账号'} · ${account.wxid ?? '未获取 ID'}` : '尚未连接微信身份'}
                      </div>
                    </div>
                  </div>
                  <StatusBadge status={account.status} />
                </div>

                <dl className="wb-kv">
                  <dt>适配器</dt>
                  <dd>
                    {ADAPTER_LABEL[account.adapter]}
                    {account.adapter === 'sidecar' && account.adapterConfig.baseUrl ? <span className="wb-mono"> · {account.adapterConfig.baseUrl}</span> : null}
                    {!account.enabled ? ' · 已停用' : account.connected ? ' · 已连接' : ' · 未连接'}
                  </dd>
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
                      description="停用后适配器会断开，队列中的消息会保留到重新启用。"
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
                    description="将同时删除该账号的消息、联系人、发送队列、风控事件与相关规则命中记录，且无法恢复；全局规则和其它账号不受影响。"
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
                    <span className="wb-muted" style={{ marginLeft: 'auto', fontSize: 12 }}>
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
        mockAvailable={overview?.features.mock ?? false}
        onClose={() => setModalOpen(false)}
        onSaved={(account) => {
          setModalOpen(false);
          if (account) setSelectedId(account.id);
          void invalidate();
        }}
      />
    </>
  );
}

function AccountModal({
  open,
  editing,
  mockAvailable,
  onClose,
  onSaved,
}: {
  open: boolean;
  editing: AccountView | null;
  mockAvailable: boolean;
  onClose: () => void;
  onSaved: (account?: { id: string }) => void;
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
      form.setFieldsValue({ adapter: 'sidecar', skipWarmup: false });
    }
  }, [open, editing, form]);

  const mutation = useMutation({
    mutationFn: (values: AccountFormValues) => {
      const adapterConfig = values.adapter === 'sidecar'
        ? { baseUrl: (values.baseUrl ?? '').trim(), ...(values.apiKey?.trim() ? { apiKey: values.apiKey.trim() } : {}) }
        : {};
      if (editing) {
        return api<{ account: { id: string } }>(`/api/accounts/${editing.id}`, {
          method: 'PATCH',
          body: { name: values.name.trim(), adapterConfig },
        });
      }
      return api<{ account: { id: string } }>('/api/accounts', {
        method: 'POST',
        body: {
          name: values.name.trim(),
          adapter: values.adapter,
          adapterConfig,
          profile: 'cautious',
          ...(values.skipWarmup ? { warmupStartedAt: null } : {}),
        },
      });
    },
    onSuccess: (data) => {
      toast.success(editing ? '账号设置已保存' : '账号已添加，正在连接适配器');
      onSaved(data.account);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submit = async () => {
    try {
      const values = await form.validateFields();
      mutation.mutate(values);
    } catch {
      // 校验错误已由表单展示
    }
  };

  return (
    <Modal
      open={open}
      title={editing ? '编辑账号' : '添加账号'}
      okText={editing ? '保存' : '添加并连接'}
      cancelText="取消"
      confirmLoading={mutation.isPending}
      onOk={() => void submit()}
      onCancel={onClose}
      width={560}
      destroyOnHidden
      maskClosable={!mutation.isPending}
    >
      <Form<AccountFormValues> form={form} layout="vertical" requiredMark={false} style={{ marginTop: 12 }}>
        <Form.Item name="name" label="账号名称" rules={[{ required: true, whitespace: true, message: '请填写账号名称' }, { max: 60, message: '不超过 60 个字符' }]}>
          <Input placeholder="例如：我的微信" maxLength={60} />
        </Form.Item>
        <Form.Item name="adapter" label="适配器类型">
          <Radio.Group disabled={Boolean(editing)} optionType="button" buttonStyle="solid">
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
              extra="核心服务会主动连接该地址的 /health 与 /events；请确保网络可达。"
            >
              <Input placeholder="http://127.0.0.1:8790" />
            </Form.Item>
            <Form.Item name="apiKey" label="API Key（可选）" extra="与 sidecar 启动参数 --api-key 保持一致；留空表示 sidecar 未启用鉴权。">
              <Input.Password placeholder="sidecar 的 API Key" autoComplete="new-password" />
            </Form.Item>
          </>
        ) : (
          <div className="wb-tryout-result" style={{ marginTop: 0, marginBottom: 14 }}>
            本地模拟适配器不连接真实微信，用于开发与演示：账号会立即在线，可通过开发接口模拟入站消息、故障与风控信号。
          </div>
        )}
        {!editing ? (
          <Form.Item name="skipWarmup" valuePropName="checked" style={{ marginBottom: 0 }}>
            <Checkbox>跳过养号爬坡（新账号不建议勾选；跳过意味着从第一条消息起就使用 100% 额度）</Checkbox>
          </Form.Item>
        ) : null}
      </Form>
    </Modal>
  );
}

