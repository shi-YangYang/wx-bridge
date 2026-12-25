import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Input, Segmented, Spin, Table, Tag, Tooltip } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  CheckCircleOutlined,
  GlobalOutlined,
  ReloadOutlined,
  SearchOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime, formatRelative } from '@/lib/format';
import type {
  AgentSettingsResponse,
  AgentToolsResponse,
  ConversationReplyMode,
  ConversationReplySetting,
  ConversationReplySettings,
} from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, EntityAvatar, ErrorState, NoAccountState, PageHeader } from '@/components/ui';

function effectiveFor(mode: ConversationReplyMode, globalDefault: boolean): boolean {
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return globalDefault;
}

export function ReplySettingsPage() {
  const { selectedId } = useAppState();
  if (!selectedId) {
    return (
      <>
        <PageHeader title="回复管理" description="按会话或群聊决定是否自动回复，单独设置优先于全局默认。" />
        <NoAccountState />
      </>
    );
  }
  return <ReplySettingsContent key={selectedId} accountId={selectedId} />;
}

function ReplySettingsContent({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [keyword, setKeyword] = useState('');
  const queryKey = ['agent', 'conversation-replies', accountId];

  const listQuery = useQuery({
    queryKey,
    queryFn: () => api<ConversationReplySettings>(`/api/agent/conversation-replies?accountId=${encodeURIComponent(accountId)}`),
  });
  const toolsQuery = useQuery({
    queryKey: ['agent', 'tools'],
    queryFn: () => api<AgentToolsResponse>('/api/agent/tools'),
  });

  const globalAutoReply = listQuery.data?.globalAutoReply ?? true;
  const items = listQuery.data?.items ?? [];
  const busy = listQuery.isFetching && !listQuery.data;

  const globalMutation = useMutation({
    mutationFn: (enabled: boolean) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: { autoReply: enabled },
    }),
    onMutate: async (enabled) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<ConversationReplySettings>(queryKey);
      if (previous) {
        queryClient.setQueryData<ConversationReplySettings>(queryKey, {
          globalAutoReply: enabled,
          items: previous.items.map((item) => ({ ...item, effective: effectiveFor(item.mode, enabled) })),
        });
      }
      return { previous };
    },
    onSuccess: (data) => {
      queryClient.setQueryData<AgentSettingsResponse>(['agent', 'settings'], data);
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (old) => (old ? { ...old, autoReply: data.autoReply } : old));
      toast.success(data.autoReply ? '全局默认已开启，跟随全局的会话将自动回复' : '全局默认已关闭，跟随全局的会话不再自动回复');
    },
    onError: (error, _enabled, context) => {
      if (context?.previous) queryClient.setQueryData(queryKey, context.previous);
      toast.error(errorMessage(error));
    },
    onSettled: () => { void queryClient.invalidateQueries({ queryKey }); },
  });

  const rowMutation = useMutation({
    mutationFn: (variables: { conversationId: string; mode: ConversationReplyMode }) =>
      api(`/api/agent/conversation-replies`, {
        method: 'PUT',
        body: { accountId, conversationId: variables.conversationId, mode: variables.mode },
      }),
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<ConversationReplySettings>(queryKey);
      if (previous) {
        queryClient.setQueryData<ConversationReplySettings>(queryKey, {
          ...previous,
          items: previous.items.map((item) => (
            item.conversationId === variables.conversationId
              ? { ...item, mode: variables.mode, effective: effectiveFor(variables.mode, previous.globalAutoReply) }
              : item
          )),
        });
      }
      return { previous };
    },
    onError: (error, _variables, context) => {
      if (context?.previous) queryClient.setQueryData(queryKey, context.previous);
      toast.error(errorMessage(error));
    },
    onSettled: () => { void queryClient.invalidateQueries({ queryKey }); },
  });

  const bulkMutation = useMutation({
    mutationFn: (mode: ConversationReplyMode) =>
      api<ConversationReplySettings>('/api/agent/conversation-replies/bulk', {
        method: 'PUT',
        body: { accountId, mode },
      }),
    onSuccess: (data, mode) => {
      queryClient.setQueryData<ConversationReplySettings>(queryKey, data);
      toast.success(mode === 'on' ? '已单独开启全部会话' : mode === 'off' ? '已单独关闭全部会话' : '已全部恢复跟随全局默认');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const stats = useMemo(() => ({
    effective: items.filter((item) => item.effective).length,
    on: items.filter((item) => item.mode === 'on').length,
    off: items.filter((item) => item.mode === 'off').length,
  }), [items]);

  const filtered = useMemo(() => {
    const needle = keyword.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) => item.name.toLowerCase().includes(needle));
  }, [items, keyword]);

  const controlsLocked = bulkMutation.isPending || globalMutation.isPending;

  const columns: ColumnsType<ConversationReplySetting> = [
    {
      title: '会话',
      key: 'conversation',
      width: 250,
      render: (_value, record) => (
        <div className="wb-reply-conversation">
          <EntityAvatar
            name={record.name}
            seed={record.conversationId}
            size={36}
            accountId={accountId}
            kind={record.conversationType === 'group' ? 'group' : 'contact'}
            target={record.conversationId}
          />
          <div className="wb-reply-conversation-info">
            <span className="wb-reply-conversation-name">{record.name}</span>
            <Tag bordered={false} color={record.conversationType === 'group' ? 'green' : 'default'} className="wb-reply-type-tag">
              {record.conversationType === 'group' ? '群聊' : '私聊'}
            </Tag>
          </div>
        </div>
      ),
    },
    {
      title: '最近消息',
      dataIndex: 'lastAt',
      width: 130,
      render: (value: number) => (
        value ? (
          <Tooltip title={formatDateTime(value, true)}>
            <span className="wb-reply-time">{formatRelative(value)}</span>
          </Tooltip>
        ) : <span className="wb-muted">暂无</span>
      ),
    },
    {
      title: '当前状态',
      key: 'effective',
      width: 124,
      render: (_value, record) => (
        <Tooltip title={record.mode === 'inherit' ? '跟随全局默认' : record.mode === 'on' ? '单独开启' : '单独关闭'}>
          <span className={`wb-reply-effective ${record.effective ? 'on' : 'off'}`}>
            <i />
            {record.effective ? '会回复' : '不回复'}
          </span>
        </Tooltip>
      ),
    },
    {
      title: '单独控制',
      key: 'mode',
      width: 264,
      render: (_value, record) => (
        <Segmented<ConversationReplyMode>
          className="wb-reply-mode"
          value={record.mode}
          disabled={controlsLocked}
          onChange={(mode) => rowMutation.mutate({ conversationId: record.conversationId, mode })}
          options={[
            { label: '跟随全局', value: 'inherit' },
            { label: '开启', value: 'on' },
            { label: '关闭', value: 'off' },
          ]}
        />
      ),
    },
  ];

  return (
    <>
      <PageHeader title="回复管理" description="按会话或群聊决定是否自动回复，单独设置优先于全局默认。" />

      {listQuery.isLoading ? (
        <div className="wb-card wb-card-pad" style={{ display: 'grid', placeItems: 'center', minHeight: 260 }}>
          <Spin />
        </div>
      ) : listQuery.isError ? (
        <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} />
      ) : (
        <div className="wb-stack">
          {toolsQuery.isSuccess && !toolsQuery.data.enabled ? (
            <div className="wb-agent-settings-warning">Agent 当前未启用；开启回复时，Agent 不可用的会话仍按旧规则（如满足触发条件）兜底。</div>
          ) : null}

          <div className="wb-card wb-reply-surface">
          <div className="wb-reply-global-card">
            <div className="wb-reply-global-left">
              <span className="wb-reply-global-icon"><GlobalOutlined /></span>
              <div>
                <div className="wb-reply-global-title">
                  <h2>全局默认</h2>
                  <span className={`wb-reply-default-pill ${globalAutoReply ? 'on' : ''}`}>
                    <i />
                    {globalAutoReply ? '默认自动回复' : '默认不自动回复'}
                  </span>
                </div>
                <p>没有单独设置的会话都按全局默认执行；为某个群聊或好友单独开启、关闭后，以单独设置为准。</p>
              </div>
            </div>
            <Button
              type={globalAutoReply ? 'primary' : 'default'}
              className={`wb-auto-reply-btn wb-agent-reply-toggle ${globalAutoReply ? 'on' : ''}`}
              icon={globalAutoReply ? <CheckCircleOutlined /> : <StopOutlined />}
              loading={globalMutation.isPending || busy}
              aria-pressed={globalAutoReply}
              onClick={() => globalMutation.mutate(!globalAutoReply)}
            >
              全局默认{globalAutoReply ? '已开启' : '已关闭'}
            </Button>
          </div>

          <div className="wb-reply-table-card">
            <div className="wb-reply-table-head">
              <div>
                <h3>会话与群聊</h3>
                <p>共 {items.length} 个会话 · 当前会回复 {stats.effective} 个 · 单独开启 {stats.on} 个 · 单独关闭 {stats.off} 个</p>
              </div>
              <div className="wb-reply-bulk-actions">
                <Button
                  size="small"
                  icon={<CheckCircleOutlined />}
                  loading={bulkMutation.isPending && bulkMutation.variables === 'on'}
                  disabled={!items.length || controlsLocked}
                  onClick={() => bulkMutation.mutate('on')}
                >
                  一键全部开启
                </Button>
                <Button
                  size="small"
                  icon={<StopOutlined />}
                  loading={bulkMutation.isPending && bulkMutation.variables === 'off'}
                  disabled={!items.length || controlsLocked}
                  onClick={() => bulkMutation.mutate('off')}
                >
                  一键全部关闭
                </Button>
                <Button
                  size="small"
                  icon={<ReloadOutlined />}
                  loading={bulkMutation.isPending && bulkMutation.variables === 'inherit'}
                  disabled={!items.length || controlsLocked}
                  onClick={() => bulkMutation.mutate('inherit')}
                >
                  全部跟随全局
                </Button>
              </div>
            </div>

            <div className="wb-reply-search">
              <Input
                allowClear
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索会话名称"
                prefix={<SearchOutlined style={{ color: '#9baca5' }} />}
              />
            </div>

            {items.length === 0 ? (
              <div className="wb-reply-empty">
                <EmptyState
                  icon={<GlobalOutlined />}
                  title="还没有会话记录"
                  description="收到或发出第一条消息后，会话会出现在这里，可单独控制是否自动回复。"
                />
              </div>
            ) : (
              <Table<ConversationReplySetting>
                rowKey="conversationId"
                size="middle"
                columns={columns}
                dataSource={filtered}
                scroll={{ x: 768 }}
                pagination={filtered.length > 12 ? { pageSize: 12, showSizeChanger: false, hideOnSinglePage: true } : false}
                locale={{ emptyText: '没有匹配的会话' }}
              />
            )}
          </div>
          </div>
        </div>
      )}
    </>
  );
}
