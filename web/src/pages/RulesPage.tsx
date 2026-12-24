import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Form, Input, InputNumber, Modal, Popconfirm, Select, Switch, Table, Tag, Tooltip } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { PlusOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { MATCH_TYPE_LABEL, SCOPE_LABEL, truncate } from '@/lib/format';
import type { ConversationSummary, Rule, RuleInput, RuleMatchType, RuleScope } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, ErrorState, LoadingBlock, PageHeader } from '@/components/ui';

interface RuleFormValues {
  name: string;
  matchType: RuleMatchType;
  pattern?: string;
  scope: RuleScope;
  scopeIds?: string[];
  replyText: string;
  cooldownSec: number;
  maxPerDay: number;
  priority: number;
  oncePerConversation: boolean;
  enabled: boolean;
}

function toRuleInput(rule: Rule, patch: Partial<RuleInput> = {}): RuleInput {
  return {
    name: rule.name,
    enabled: rule.enabled,
    priority: rule.priority,
    matchType: rule.matchType,
    pattern: rule.pattern,
    scope: rule.scope,
    scopeIds: rule.scopeIds,
    replyText: rule.replyText,
    cooldownSec: rule.cooldownSec,
    maxPerDay: rule.maxPerDay,
    oncePerConversation: rule.oncePerConversation,
    ...patch,
  };
}

export function RulesPage() {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const { selectedId } = useAppState();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Rule | null>(null);
  const [tryText, setTryText] = useState('');
  const [tryScope, setTryScope] = useState<'private' | 'group'>('private');
  const [tryConversationId, setTryConversationId] = useState<string | undefined>(undefined);
  const [tryResult, setTryResult] = useState<{ matched: Rule | null; reply: string | null; note?: string } | null>(null);

  const rulesQuery = useQuery({ queryKey: ['rules'], queryFn: () => api<{ rules: Rule[] }>('/api/rules') });
  const conversationsQuery = useQuery({
    queryKey: ['conversations', selectedId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${selectedId}&limit=200`),
    enabled: Boolean(selectedId),
  });
  const rules = rulesQuery.data?.rules ?? [];
  const conversationOptions = useMemo(
    () =>
      (conversationsQuery.data?.conversations ?? []).map((item) => ({
        value: item.conversationId,
        label: `${item.name} · ${item.conversationId}`,
      })),
    [conversationsQuery.data],
  );

  const toggleMutation = useMutation({
    mutationFn: ({ rule, enabled }: { rule: Rule; enabled: boolean }) =>
      api(`/api/rules/${rule.id}`, { method: 'PUT', body: toRuleInput(rule, { enabled }) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['rules'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/rules/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('规则已删除');
      void queryClient.invalidateQueries({ queryKey: ['rules'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const testMutation = useMutation({
    mutationFn: (body: { text: string; conversationType: 'private' | 'group'; accountId: string; conversationId?: string }) =>
      api<{ matched: Rule | null; reply: string | null; note?: string }>('/api/rules/test', { method: 'POST', body }),
    onSuccess: (data) => setTryResult(data),
    onError: (error) => {
      setTryResult(null);
      toast.error(errorMessage(error));
    },
  });

  const openCreate = () => {
    setEditing(null);
    setModalOpen(true);
  };
  const openEdit = (rule: Rule) => {
    setEditing(rule);
    setModalOpen(true);
  };
  // 账号切换后旧的试跑结果不再对应当前账号的昵称/策略，清空避免误读
  useEffect(() => {
    setTryResult(null);
  }, [selectedId]);

  const runTest = () => {
    if (!tryText.trim() || !selectedId) return;
    testMutation.mutate({
      text: tryText,
      conversationType: tryScope,
      accountId: selectedId,
      ...(tryConversationId ? { conversationId: tryConversationId } : {}),
    });
  };

  const columns: ColumnsType<Rule> = [
    {
      title: '规则',
      dataIndex: 'name',
      width: 210,
      render: (_value, rule) => (
        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
          <Switch
            size="small"
            checked={rule.enabled}
            loading={toggleMutation.isPending && toggleMutation.variables?.rule.id === rule.id}
            onChange={(checked) => toggleMutation.mutate({ rule, enabled: checked })}
            aria-label={`${rule.enabled ? '停用' : '启用'}规则 ${rule.name}`}
          />
          <span style={{ fontWeight: 550 }}>{rule.name}</span>
        </div>
      ),
    },
    {
      title: '匹配',
      key: 'match',
      width: 230,
      render: (_value, rule) => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
          <Tag bordered={false} style={{ marginInlineEnd: 0 }}>
            {MATCH_TYPE_LABEL[rule.matchType]}
          </Tag>
          {rule.matchType !== 'any' ? (
            <span className="wb-mono" style={{ color: '#50655e', wordBreak: 'break-all' }}>
              {rule.pattern}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      title: '范围',
      key: 'scope',
      width: 140,
      render: (_value, rule) => (
        <div style={{ fontSize: 12.5, color: '#50655e' }}>
          <div>{SCOPE_LABEL[rule.scope]}</div>
          {rule.scopeIds.length > 0 ? (
            <Tooltip title={rule.scopeIds.join('、')}>
              <span className="wb-muted">限定 {rule.scopeIds.length} 个会话</span>
            </Tooltip>
          ) : null}
        </div>
      ),
    },
    {
      title: '回复内容',
      dataIndex: 'replyText',
      render: (value: string) => (
        <Tooltip title={<span style={{ whiteSpace: 'pre-wrap' }}>{value}</span>}>
          <span style={{ color: '#354a43' }}>{truncate(value.replace(/\n/g, ' ↵ '), 34)}</span>
        </Tooltip>
      ),
    },
    {
      title: '触发限制',
      key: 'limits',
      width: 150,
      render: (_value, rule) => (
        <div style={{ fontSize: 12.5, color: '#50655e', lineHeight: 1.7 }}>
          <div>冷却 {rule.cooldownSec > 0 ? `${rule.cooldownSec} 秒` : '不限'}</div>
          <div>每日 {rule.maxPerDay > 0 ? `${rule.maxPerDay} 次` : '不限'}</div>
          {rule.oncePerConversation ? <Tag color="green" bordered={false} style={{ marginTop: 2 }}>每会话一次</Tag> : null}
        </div>
      ),
    },
    {
      title: '优先级',
      dataIndex: 'priority',
      width: 76,
      align: 'right',
      render: (value: number) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{value}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 112,
      render: (_value, rule) => (
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <button type="button" className="wb-link" onClick={() => openEdit(rule)}>
            编辑
          </button>
          <Popconfirm
            title="删除这条规则？"
            description="删除后不会再按该规则自动回复。"
            okText="删除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={() => deleteMutation.mutate(rule.id)}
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
    <>
      <PageHeader
        title="自动回复"
        description="收到匹配的消息时自动回复。多个规则按优先级从小到大依次尝试，被冷却或上限节流的规则会跳过，由下一条可回复规则接替。"
        actions={
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            新建规则
          </Button>
        }
      />

      <div className="wb-stack">
        <div className="wb-card wb-tryout">
          <div className="wb-card-head" style={{ marginBottom: 10 }}>
            <div>
              <div className="wb-card-title">规则试跑</div>
              <div className="wb-card-hint">
                复用当前账号的昵称、时区与策略模拟线上匹配：群聊默认需输入含 @机器人昵称 的完整消息，{'{{account}}'} 等模板变量按真实账号渲染；不发送、不计入冷却与上限。
              </div>
            </div>
          </div>
          <div className="wb-tryout-row">
            <Input
              style={{ flex: '1 1 320px' }}
              value={tryText}
              onChange={(event) => {
                setTryText(event.target.value);
                setTryResult(null);
              }}
              placeholder="输入一条消息，例如：在吗 或 @小桥 在吗"
              allowClear
              onPressEnter={runTest}
            />
            <Select
              value={tryScope}
              onChange={(value) => {
                setTryScope(value);
                setTryConversationId(undefined);
                setTryResult(null);
              }}
              style={{ width: 108 }}
              options={[
                { value: 'private', label: '私聊' },
                { value: 'group', label: '群聊' },
              ]}
            />
            <Select
              value={tryConversationId}
              onChange={(value) => {
                setTryConversationId(value);
                setTryResult(null);
              }}
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="不限会话（可选）"
              style={{ width: 208 }}
              options={conversationOptions}
              disabled={conversationOptions.length === 0}
            />
            <Button onClick={runTest} loading={testMutation.isPending} disabled={!tryText.trim() || !selectedId}>
              测试匹配
            </Button>
          </div>
          {!selectedId ? (
            <div className="wb-muted" style={{ fontSize: 12, marginTop: 8 }}>
              请先在「账号」页接入账号，再使用规则试跑（试跑需要账号昵称与策略上下文）。
            </div>
          ) : null}
          {tryResult ? (
            <div className={`wb-tryout-result ${tryResult.matched ? 'hit' : ''}`}>
              {tryResult.matched ? (
                <>
                  命中规则 <strong>{tryResult.matched.name}</strong>（{MATCH_TYPE_LABEL[tryResult.matched.matchType]}）→ 回复：
                  <strong>{tryResult.reply ?? '（渲染结果为空，不会发送）'}</strong>
                </>
              ) : (
                tryResult.note ?? '没有启用的规则命中这条消息。'
              )}
            </div>
          ) : null}
        </div>

        {rulesQuery.isLoading ? (
          <LoadingBlock rows={5} />
        ) : rulesQuery.error ? (
          <ErrorState error={rulesQuery.error} onRetry={() => void rulesQuery.refetch()} />
        ) : rules.length === 0 ? (
          <div className="wb-card">
            <EmptyState
              icon={<ThunderboltOutlined />}
              title="还没有自动回复规则"
              description="创建一条关键词规则，例如收到「在吗」时回复「在的，{{nickname}}」。回复会先进入发送队列，再按额度与间隔发送。"
              action={
                <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
                  新建规则
                </Button>
              }
            />
          </div>
        ) : (
          <div className="wb-card" style={{ padding: '6px 6px 2px' }}>
            <Table<Rule>
              rowKey="id"
              size="middle"
              columns={columns}
              dataSource={rules}
              pagination={false}
              scroll={{ x: 980 }}
            />
          </div>
        )}
      </div>

      <RuleModal
        open={modalOpen}
        editing={editing}
        conversationOptions={conversationOptions}
        onClose={() => setModalOpen(false)}
        onSaved={() => {
          setModalOpen(false);
          void queryClient.invalidateQueries({ queryKey: ['rules'] });
        }}
      />
    </>
  );
}

function RuleModal({
  open,
  editing,
  conversationOptions,
  onClose,
  onSaved,
}: {
  open: boolean;
  editing: Rule | null;
  conversationOptions: { value: string; label: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { message: toast } = App.useApp();
  const [form] = Form.useForm<RuleFormValues>();
  const matchType = Form.useWatch('matchType', form);
  const scope = Form.useWatch('scope', form);

  useEffect(() => {
    if (!open) return;
    if (editing) {
      form.setFieldsValue({
        name: editing.name,
        matchType: editing.matchType,
        pattern: editing.pattern,
        scope: editing.scope,
        scopeIds: editing.scopeIds,
        replyText: editing.replyText,
        cooldownSec: editing.cooldownSec,
        maxPerDay: editing.maxPerDay,
        priority: editing.priority,
        oncePerConversation: editing.oncePerConversation,
        enabled: editing.enabled,
      });
    } else {
      form.resetFields();
      form.setFieldsValue({
        matchType: 'contains',
        scope: 'all',
        scopeIds: [],
        cooldownSec: 300,
        maxPerDay: 50,
        priority: 100,
        oncePerConversation: false,
        enabled: true,
      });
    }
  }, [open, editing, form]);

  const mutation = useMutation({
    mutationFn: (payload: RuleInput) =>
      editing
        ? api(`/api/rules/${editing.id}`, { method: 'PUT', body: payload })
        : api('/api/rules', { method: 'POST', body: payload }),
    onSuccess: () => {
      toast.success(editing ? '规则已更新' : '规则已创建');
      onSaved();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submit = async () => {
    let values: RuleFormValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    const pattern = values.matchType === 'any' ? '' : (values.pattern ?? '').trim();
    if (values.matchType !== 'any' && !pattern) {
      form.setFields([{ name: 'pattern', errors: ['请填写关键词或正则表达式'] }]);
      return;
    }
    if (values.matchType === 'regex') {
      try {
        new RegExp(pattern);
      } catch (error) {
        form.setFields([{ name: 'pattern', errors: [`正则表达式无效：${(error as Error).message}`] }]);
        return;
      }
    }
    mutation.mutate({
      name: values.name.trim(),
      enabled: values.enabled,
      priority: values.priority,
      matchType: values.matchType,
      pattern,
      scope: values.scope,
      scopeIds: values.scopeIds ?? [],
      replyText: values.replyText,
      cooldownSec: values.cooldownSec,
      maxPerDay: values.maxPerDay,
      oncePerConversation: values.oncePerConversation,
    });
  };

  return (
    <Modal
      open={open}
      title={editing ? '编辑规则' : '新建规则'}
      okText="保存规则"
      cancelText="取消"
      confirmLoading={mutation.isPending}
      onOk={() => void submit()}
      onCancel={onClose}
      width={660}
      destroyOnHidden
      maskClosable={!mutation.isPending}
    >
      <Form<RuleFormValues> form={form} layout="vertical" requiredMark={false} style={{ marginTop: 14 }}>
        <Form.Item name="name" label="规则名称" rules={[{ required: true, whitespace: true, message: '请填写规则名称' }, { max: 80, message: '不超过 80 个字符' }]}>
          <Input placeholder="例如：被问在吗" maxLength={80} />
        </Form.Item>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <Form.Item name="matchType" label="匹配方式" rules={[{ required: true }]}>
            <Select
              options={(Object.keys(MATCH_TYPE_LABEL) as RuleMatchType[]).map((key) => ({ value: key, label: MATCH_TYPE_LABEL[key] }))}
            />
          </Form.Item>
          {matchType !== 'any' ? (
            <Form.Item
              name="pattern"
              label={matchType === 'regex' ? '正则表达式' : '关键词'}
              rules={[{ required: true, whitespace: true, message: '请填写关键词或正则表达式' }]}
            >
              <Input placeholder={matchType === 'regex' ? '^订单\\d+$' : '在吗'} maxLength={500} />
            </Form.Item>
          ) : (
            <Form.Item label="关键词">
              <Input disabled placeholder="任意消息无需填写" />
            </Form.Item>
          )}
        </div>
        {matchType === 'exact' || matchType === 'contains' || matchType === 'prefix' ? (
          <div className="wb-muted" style={{ fontSize: 12, margin: '-10px 0 14px' }}>
            {matchType === 'exact' ? '去除首尾空白后完全相等才命中，区分大小写。' : matchType === 'contains' ? '消息中包含该关键词即命中，区分大小写。' : '消息以该关键词开头即命中，区分大小写。'}
          </div>
        ) : null}

        <div style={{ display: 'grid', gridTemplateColumns: '160px 1fr', gap: 12 }}>
          <Form.Item name="scope" label="生效范围">
            <Select
              options={[
                { value: 'all', label: '全部会话' },
                { value: 'private', label: '仅私聊' },
                { value: 'group', label: '仅群聊' },
              ]}
            />
          </Form.Item>
          <Form.Item name="scopeIds" label="限定会话（可选）" extra="留空表示不限定；仅对列表中的会话生效。">
            <Select
              mode="multiple"
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="不限定会话"
              options={conversationOptions}
              maxTagCount="responsive"
            />
          </Form.Item>
        </div>
        {scope === 'group' ? (
          <div className="wb-muted" style={{ fontSize: 12, margin: '-10px 0 14px' }}>
            群聊默认只响应 @ 机器人昵称 的消息；@ 提及要求可在风控中心的限额设置里关闭。
          </div>
        ) : null}

        <Form.Item
          name="replyText"
          label="回复内容"
          rules={[{ required: true, whitespace: true, message: '请填写回复内容' }, { max: 2000, message: '回复内容不超过 2000 个字符' }]}
          extra="可用变量：{{nickname}} 对方昵称 · {{account}} 机器人昵称 · {{time}} 当前时间（HH:mm）"
        >
          <Input.TextArea rows={4} placeholder="例如：在的，{{nickname}}，有什么可以帮你？" maxLength={2000} showCount />
        </Form.Item>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
          <Form.Item name="cooldownSec" label="冷却时间（秒）" tooltip="同一规则对同一会话的两次回复最小间隔；0 表示不限制。">
            <InputNumber min={0} max={2592000} precision={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="maxPerDay" label="每日上限（次）" tooltip="同一规则在滚动 24 小时内的总回复次数；0 表示不限制。">
            <InputNumber min={0} max={1000000} precision={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="priority" label="优先级" tooltip="数值越小越先匹配。">
            <InputNumber min={0} max={100000} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <Form.Item name="oncePerConversation" label="每个会话仅回复一次" valuePropName="checked" style={{ marginBottom: 4 }}>
            <Switch />
          </Form.Item>
          <Form.Item name="enabled" label="启用规则" valuePropName="checked" style={{ marginBottom: 4 }}>
            <Switch />
          </Form.Item>
        </div>
      </Form>
    </Modal>
  );
}
