import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Checkbox, Drawer, Form, Input, Modal, Popconfirm, Switch, Table, Tabs, Tag, Tooltip } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { CopyOutlined, PlusOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime, formatShort, truncate } from '@/lib/format';
import type { ApiToken, Webhook, WebhookDelivery } from '@/lib/types';
import { PageHeader } from '@/components/ui';

const EVENT_LABEL: Record<string, string> = {
  'message.inbound': '收到消息',
  'risk.triggered': '触发风控',
};

const DELIVERY_META: Record<string, { label: string; color: string }> = {
  pending: { label: '重试中', color: 'gold' },
  delivered: { label: '已送达', color: 'green' },
  failed: { label: '失败', color: 'red' },
};

export function IntegrationsPage() {
  const { message: toast } = App.useApp();
  const [tab, setTab] = useState('tokens');

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('已复制到剪贴板');
    } catch {
      toast.error('复制失败，请手动选择文本复制');
    }
  };

  return (
    <>
      <PageHeader
        title="接入"
        description="让外部机器人与脚本收发微信消息：Bot API 令牌用于主动调用，Webhook 用于接收入站消息与风控事件，Sidecar 负责连接真实微信。"
      />
      <div className="wb-card wb-card-pad">
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            { key: 'tokens', label: 'Bot API 令牌', children: <TokensPanel copy={copy} /> },
            { key: 'webhooks', label: 'Webhook 回调', children: <WebhooksPanel copy={copy} /> },
            { key: 'sidecar', label: 'Sidecar 接入', children: <SidecarPanel copy={copy} /> },
          ]}
        />
      </div>
    </>
  );
}

function TokensPanel({ copy }: { copy: (text: string) => Promise<void> }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [created, setCreated] = useState<{ name: string; secret: string } | null>(null);
  const [form] = Form.useForm<{ name: string }>();

  const tokensQuery = useQuery({ queryKey: ['tokens'], queryFn: () => api<{ tokens: ApiToken[] }>('/api/tokens') });
  const createMutation = useMutation({
    mutationFn: (name: string) => api<{ token: ApiToken; secret: string }>('/api/tokens', { method: 'POST', body: { name } }),
    onSuccess: (data, name) => {
      setCreated({ name, secret: data.secret });
      setModalOpen(false);
      form.resetFields();
      toast.success('令牌已创建，明文只显示这一次');
      void queryClient.invalidateQueries({ queryKey: ['tokens'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/tokens/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('令牌已删除，对应调用立即失效');
      void queryClient.invalidateQueries({ queryKey: ['tokens'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const base = typeof window !== 'undefined' ? window.location.origin : '';
  const curlSample = created
    ? `curl -X POST ${base}/api/v1/messages \\\n  -H "Authorization: Bearer ${created.secret}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"conversationId":"wxid_xxx","text":"你好，我是外部机器人"}'`
    : '';

  const columns: ColumnsType<ApiToken> = [
    {
      title: '名称',
      dataIndex: 'name',
      render: (value: string) => <span style={{ fontWeight: 550 }}>{value}</span>,
    },
    {
      title: '令牌前缀',
      dataIndex: 'prefix',
      render: (value: string) => <span className="wb-mono">{value}…</span>,
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      render: (value: number) => <span style={{ fontSize: 13.5, color: '#50655e' }}>{formatDateTime(value)}</span>,
    },
    {
      title: '最近使用',
      dataIndex: 'lastUsedAt',
      render: (value: number | null) => (
        <span style={{ fontSize: 13.5, color: '#50655e' }}>{value ? formatShort(value) : '从未使用'}</span>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 88,
      render: (_value, token) => (
        <Popconfirm
          title="删除这个令牌？"
          description="使用该令牌的机器人会立即收到 401。"
          okText="删除"
          cancelText="取消"
          okButtonProps={{ danger: true }}
          onConfirm={() => deleteMutation.mutate(token.id)}
        >
          <button type="button" className="wb-link" style={{ color: '#c94141' }}>
            删除
          </button>
        </Popconfirm>
      ),
    },
  ];

  return (
    <div>
      <div className="wb-card-head" style={{ marginBottom: 12 }}>
        <div>
          <div className="wb-card-title">Bot API 令牌</div>
          <div className="wb-card-hint" style={{ marginTop: 4 }}>
            外部机器人使用 <span className="wb-mono">Authorization: Bearer wxbr_…</span> 调用 <span className="wb-mono">/api/v1</span> 接口。令牌明文只在创建时显示一次，服务端仅保存哈希。
          </div>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setModalOpen(true)}>
          创建令牌
        </Button>
      </div>

      {created ? (
        <div className="wb-secret-box">
          <div style={{ flex: '1 1 100%', fontSize: 13.5, color: '#1c4a3a' }}>
            令牌「{created.name}」已创建。请立即复制保存，关闭后无法再次查看完整明文：
          </div>
          <span className="wb-secret-value">{created.secret}</span>
          <Button size="small" icon={<CopyOutlined />} onClick={() => void copy(created.secret)}>
            复制令牌
          </Button>
          <Button size="small" type="text" onClick={() => setCreated(null)}>
            我已保存
          </Button>
        </div>
      ) : null}

      <Table<ApiToken>
        rowKey="id"
        size="middle"
        columns={columns}
        dataSource={tokensQuery.data?.tokens ?? []}
        loading={tokensQuery.isLoading}
        pagination={false}
        locale={{ emptyText: '还没有 Bot API 令牌' }}
        scroll={{ x: 640 }}
      />

      {tokensQuery.data && tokensQuery.data.tokens.length === 0 ? (
        <pre className="wb-code" style={{ marginTop: 14 }}>
{`# 接口速览
POST /api/v1/messages        {"accountId?":"acc_…","conversationId":"wxid_…","text":"…","idempotencyKey?":"…"}
GET  /api/v1/messages?conversationId=wxid_…&since=1700000000000&limit=50
GET  /api/v1/accounts
GET  /api/v1/outbox/:id`}
        </pre>
      ) : null}

      {created ? (
        <>
          <div className="wb-muted" style={{ fontSize: 13.5, margin: '16px 0 6px' }}>
            发送示例（消息会先进入防封队列；账号暂停或内容命中守卫时返回 409 / 422 / 429）：
          </div>
          <pre className="wb-code">{curlSample}</pre>
        </>
      ) : null}

      <Modal
        open={modalOpen}
        title="创建 Bot API 令牌"
        okText="创建"
        cancelText="取消"
        confirmLoading={createMutation.isPending}
        onCancel={() => setModalOpen(false)}
        onOk={() => {
          void form
            .validateFields()
            .then((values) => createMutation.mutate(values.name.trim()))
            .catch(() => undefined);
        }}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" requiredMark={false} style={{ marginTop: 12 }}>
          <Form.Item name="name" label="用途名称" rules={[{ required: true, whitespace: true, message: '请填写令牌用途' }, { max: 60, message: '不超过 60 个字符' }]}>
            <Input placeholder="例如：报价机器人 / n8n 工作流" maxLength={60} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}

interface WebhookFormValues {
  url: string;
  events: string[];
  secret?: string;
  enabled: boolean;
}

function WebhooksPanel({ copy }: { copy: (text: string) => Promise<void> }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [drawerWebhook, setDrawerWebhook] = useState<Webhook | null>(null);
  const [form] = Form.useForm<WebhookFormValues>();

  const webhooksQuery = useQuery({ queryKey: ['webhooks'], queryFn: () => api<{ webhooks: Webhook[] }>('/api/webhooks') });
  const deliveriesQuery = useQuery({
    queryKey: ['webhook-deliveries', drawerWebhook?.id],
    queryFn: () => api<{ deliveries: WebhookDelivery[] }>(`/api/webhooks/${drawerWebhook!.id}/deliveries?limit=30`),
    enabled: Boolean(drawerWebhook),
  });

  const createMutation = useMutation({
    mutationFn: (values: WebhookFormValues) =>
      api('/api/webhooks', {
        method: 'POST',
        body: {
          url: values.url.trim(),
          events: values.events,
          ...(values.secret?.trim() ? { secret: values.secret.trim() } : {}),
          enabled: values.enabled,
        },
      }),
    onSuccess: () => {
      toast.success('Webhook 已添加');
      setModalOpen(false);
      form.resetFields();
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const updateMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/api/webhooks/${id}`, { method: 'PATCH', body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/webhooks/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Webhook 已删除');
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const columns: ColumnsType<Webhook> = [
    {
      title: '回调地址',
      dataIndex: 'url',
      render: (value: string) => (
        <Tooltip title={value}>
          <span className="wb-mono" style={{ wordBreak: 'break-all' }}>
            {truncate(value, 42)}
          </span>
        </Tooltip>
      ),
    },
    {
      title: '订阅事件',
      dataIndex: 'events',
      width: 130,
      render: (events: string[]) => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
          {events.map((event) => (
            <Tag key={event} bordered={false} color={event === 'risk.triggered' ? 'orange' : 'green'} style={{ marginInlineEnd: 0 }}>
              {EVENT_LABEL[event] ?? event}
            </Tag>
          ))}
        </div>
      ),
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      width: 68,
      render: (value: boolean, hook) => (
        <Switch
          size="small"
          checked={value}
          loading={updateMutation.isPending && updateMutation.variables?.id === hook.id}
          onChange={(checked) => updateMutation.mutate({ id: hook.id, body: { enabled: checked } })}
          aria-label={`${value ? '停用' : '启用'} Webhook`}
        />
      ),
    },
    {
      title: '签名密钥',
      dataIndex: 'secret',
      width: 150,
      render: (value: string) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span className="wb-mono">{value.slice(0, 10)}…</span>
          <Button type="text" size="small" icon={<CopyOutlined />} onClick={() => void copy(value)} aria-label="复制签名密钥" />
        </span>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 148,
      render: (_value, hook) => (
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <button type="button" className="wb-link" onClick={() => setDrawerWebhook(hook)}>
            投递记录
          </button>
          <Popconfirm
            title="删除这个 Webhook？"
            description="删除后不会再向该地址推送事件。"
            okText="删除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => deleteMutation.mutate(hook.id)}
          >
            <button type="button" className="wb-link" style={{ color: '#c94141' }}>
              删除
            </button>
          </Popconfirm>
        </div>
      ),
    },
  ];

  return (
    <div>
      <div className="wb-card-head" style={{ marginBottom: 12 }}>
        <div>
          <div className="wb-card-title">Webhook 回调</div>
          <div className="wb-card-hint" style={{ marginTop: 4 }}>
            消息入库后（以及风控触发时）异步 POST 到你的服务。请求头带 <span className="wb-mono">X-WxBridge-Signature: sha256=HMAC(secret, timestamp + "." + body)</span>；失败按 1s → 5s → 30s 重试，最多 3 次重试。
          </div>
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setModalOpen(true)}>
          添加 Webhook
        </Button>
      </div>

      <Table<Webhook>
        rowKey="id"
        size="middle"
        columns={columns}
        dataSource={webhooksQuery.data?.webhooks ?? []}
        loading={webhooksQuery.isLoading}
        pagination={false}
        locale={{ emptyText: '还没有 Webhook。添加一个地址即可把收到的消息推送给你的机器人服务。' }}
        scroll={{ x: 820 }}
      />

      <Modal
        open={modalOpen}
        title="添加 Webhook"
        okText="添加"
        cancelText="取消"
        confirmLoading={createMutation.isPending}
        onCancel={() => setModalOpen(false)}
        onOk={() => {
          void form
            .validateFields()
            .then((values) => createMutation.mutate(values))
            .catch(() => undefined);
        }}
        destroyOnHidden
      >
        <Form<WebhookFormValues>
          form={form}
          layout="vertical"
          requiredMark={false}
          style={{ marginTop: 12 }}
          initialValues={{ events: ['message.inbound'], enabled: true }}
        >
          <Form.Item
            name="url"
            label="回调地址"
            rules={[
              { required: true, message: '请填写回调地址' },
              { pattern: /^https?:\/\/.+/i, message: '请填写以 http:// 或 https:// 开头的地址' },
            ]}
          >
            <Input placeholder="https://bot.example.com/wx-bridge/hook" />
          </Form.Item>
          <Form.Item name="events" label="订阅事件" rules={[{ required: true, message: '至少选择一个事件' }]}>
            <Checkbox.Group
              options={[
                { label: '收到消息（message.inbound）', value: 'message.inbound' },
                { label: '触发风控（risk.triggered）', value: 'risk.triggered' },
              ]}
            />
          </Form.Item>
          <Form.Item name="secret" label="签名密钥（可选）" rules={[{ min: 8, message: '至少 8 个字符' }]} extra="留空自动生成 whsec_ 开头的随机密钥；也可以填写你自己的密钥（至少 8 个字符）。">
            <Input.Password placeholder="留空自动生成" autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="enabled" label="启用" valuePropName="checked" style={{ marginBottom: 0 }}>
            <Switch />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        open={Boolean(drawerWebhook)}
        title="Webhook 投递记录"
        width={620}
        onClose={() => setDrawerWebhook(null)}
      >
        {drawerWebhook ? (
          <>
            <div className="wb-muted wb-mono" style={{ fontSize: 13.5, wordBreak: 'break-all', marginBottom: 14 }}>
              {drawerWebhook.url}
            </div>
            {deliveriesQuery.isLoading ? (
              <div className="wb-muted" style={{ fontSize: 13.5 }}>加载中…</div>
            ) : deliveriesQuery.error ? (
              <div className="wb-muted" style={{ fontSize: 13.5 }}>加载失败：{errorMessage(deliveriesQuery.error)}</div>
            ) : (deliveriesQuery.data?.deliveries ?? []).length === 0 ? (
              <div className="wb-muted" style={{ fontSize: 13.5 }}>还没有投递记录。</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {(deliveriesQuery.data?.deliveries ?? []).map((delivery) => {
                  const meta = DELIVERY_META[delivery.status] ?? DELIVERY_META.pending;
                  return (
                    <div key={delivery.id} style={{ borderBottom: '1px dashed var(--wb-line)', paddingBottom: 14 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <Tag color={meta.color} bordered={false} style={{ marginInlineEnd: 0 }}>
                          {meta.label}
                        </Tag>
                        <span style={{ fontWeight: 600, fontSize: 13 }}>{EVENT_LABEL[delivery.event] ?? delivery.event}</span>
                        <span className="wb-muted" style={{ fontSize: 13.5 }}>
                          {formatDateTime(delivery.createdAt, true)}
                        </span>
                      </div>
                      <div className="wb-muted" style={{ fontSize: 13.5, margin: '5px 0 8px' }}>
                        尝试 {delivery.attempts} 次
                        {delivery.lastStatusCode ? ` · HTTP ${delivery.lastStatusCode}` : ''}
                        {delivery.lastError ? ` · ${delivery.lastError}` : ''}
                        {delivery.deliveredAt ? ` · 送达于 ${formatShort(delivery.deliveredAt)}` : ''}
                        {delivery.status === 'pending' && delivery.nextAttemptAt ? ` · 下次重试 ${formatShort(delivery.nextAttemptAt)}` : ''}
                      </div>
                      <pre className="wb-code" style={{ maxHeight: 190, overflow: 'auto', fontSize: 12.5 }}>
                        {JSON.stringify(delivery.payload, null, 2)}
                      </pre>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : null}
      </Drawer>
    </div>
  );
}

function SidecarPanel({ copy }: { copy: (text: string) => Promise<void> }) {
  const install = 'cd sidecars/wxauto\npip install -r requirements.txt';
  const run = 'python wxauto_sidecar.py --wxauto-module wxautox --chats "文件传输助手" --port 8790 --api-key <你的密钥>';
  return (
    <div>
      <div className="wb-card-title" style={{ marginBottom: 6 }}>
        Sidecar 接入
      </div>
      <div className="wb-card-hint" style={{ marginBottom: 16, lineHeight: 1.7 }}>
        wx-bridge 核心不直接接触微信协议。你在能登录微信的环境里运行一个 sidecar（例如 Windows 桌面微信 + wxauto），核心服务会作为客户端连接它，并通过统一的 Sidecar Protocol v1 收发消息、接收风控信号。任何语言实现的 sidecar 只要满足协议即可被接入。
      </div>

      <div className="wb-step-grid" style={{ marginBottom: 16 }}>
        <div className="wb-step">
          <div className="wb-step-num">1</div>
          <div className="wb-step-title">安装并启动 sidecar</div>
          <div className="wb-step-desc">在 Windows 机器上登录微信桌面客户端。安装并激活 wxauto（或 wxautox）后，在 <span className="wb-mono">sidecars/wxauto</span> 目录运行下方命令。</div>
        </div>
        <div className="wb-step">
          <div className="wb-step-num">2</div>
          <div className="wb-step-title">确认健康检查</div>
          <div className="wb-step-desc">
            在核心服务所在机器访问 <span className="wb-mono">GET /health</span>（若 sidecar 启用了 <span className="wb-mono">--api-key</span>，请求头带 <span className="wb-mono">Authorization: Bearer &lt;API Key&gt;</span>），应返回 <span className="wb-mono">{'{"ok":true,"account":{…}}'}</span>。
          </div>
        </div>
        <div className="wb-step">
          <div className="wb-step-num">3</div>
          <div className="wb-step-title">在「账号」页接入</div>
          <div className="wb-step-desc">添加账号，适配器选择 Sidecar HTTP，填写 sidecar 地址与相同的 API Key；连接成功后账号状态变为在线。</div>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12, marginBottom: 16 }}>
        <div>
          <div className="wb-muted" style={{ fontSize: 13.5, marginBottom: 6, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>安装依赖（Python 3.9+）</span>
            <Button size="small" type="text" icon={<CopyOutlined />} onClick={() => void copy(install)} aria-label="复制安装命令" />
          </div>
          <pre className="wb-code">{install}</pre>
        </div>
        <div>
          <div className="wb-muted" style={{ fontSize: 13.5, marginBottom: 6, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>启动 sidecar</span>
            <Button size="small" type="text" icon={<CopyOutlined />} onClick={() => void copy(run)} aria-label="复制启动命令" />
          </div>
          <pre className="wb-code">{run}</pre>
        </div>
      </div>

      <div className="wb-drawer-section-title">Sidecar Protocol v1 端点</div>
      <Table
        size="small"
        pagination={false}
        rowKey="path"
        dataSource={[
          { method: 'GET', path: '/health', desc: '健康检查；核心连接成功后账号上线，并在断开时下线。可返回 account.wxid / nickname。' },
          { method: 'GET', path: '/events', desc: 'SSE 事件流：message（入站消息）、risk（风控信号）、status（在线状态变化）。' },
          { method: 'POST', path: '/messages', desc: '发送文本 {conversationId, kind:"text", content, requestId}；成功返回 {ok:true, messageId}，失败返回 {ok:false, error:{code, message}}。' },
        ]}
        columns={[
          { title: '方法', dataIndex: 'method', width: 72, render: (value: string) => <Tag bordered={false}>{value}</Tag> },
          { title: '路径', dataIndex: 'path', width: 110, render: (value: string) => <span className="wb-mono">{value}</span> },
          { title: '说明', dataIndex: 'desc' },
        ]}
      />
      <div className="wb-muted" style={{ fontSize: 13.5, marginTop: 12, lineHeight: 1.7 }}>
        错误分类：<span className="wb-mono">risk</span> 触发风控熔断与暂停；<span className="wb-mono">transient</span> 与 <span className="wb-mono">offline</span> 退避重试；<span className="wb-mono">invalid</span> 与{' '}
        <span className="wb-mono">unsupported</span> 直接失败。完整报文格式与实现要点见仓库 <span className="wb-mono">docs/sidecar-protocol.md</span>。
      </div>
    </div>
  );
}
