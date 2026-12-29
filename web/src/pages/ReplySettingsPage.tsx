import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Table } from 'antd';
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
import { EmptyState, EntityAvatar, ErrorState, NoAccountState } from '@/components/ui';
import { BeButton, BeFlex, BeInput, BePanel, BeRow, BeSegmented, BeSpin, BeStack, BeSwitch, BeTag, BeText, BeTitle, BeTooltip } from '@/components/beui';

function effectiveFor(mode: ConversationReplyMode, globalDefault: boolean): boolean {
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return globalDefault;
}

export function ReplySettingsPage() {
  const { selectedId } = useAppState();
  if (!selectedId) {
    return <NoAccountState />;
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

  const items = listQuery.data?.items ?? [];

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

  const globalMutation = useMutation({
    mutationFn: (enabled: boolean) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: { autoReply: enabled },
    }),
    onSuccess: (next) => {
      queryClient.setQueryData<ConversationReplySettings>(queryKey, (previous) => (
        previous
          ? {
              ...previous,
              globalAutoReply: next.autoReply,
              items: previous.items.map((item) => ({ ...item, effective: effectiveFor(item.mode, next.autoReply) })),
            }
          : previous
      ));
      queryClient.setQueryData<AgentSettingsResponse>(['agent', 'settings'], next);
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (previous) => (
        previous ? { ...previous, autoReply: next.autoReply } : previous
      ));
      toast.success(next.autoReply ? '全局默认自动回复已开启' : '全局默认自动回复已关闭');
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

  const controlsLocked = bulkMutation.isPending || globalMutation.isPending || rowMutation.isPending;

  const columns: ColumnsType<ConversationReplySetting> = [
    {
      title: '会话',
      key: 'conversation',
      width: 250,
      render: (_value, record) => (
        <BeRow className="wb-reply-conversation" align="center" gap={10} wrap="nowrap">
          <EntityAvatar
            name={record.name}
            seed={record.conversationId}
            size={36}
            accountId={accountId}
            kind={record.conversationType === 'group' ? 'group' : 'contact'}
            target={record.conversationId}
          />
          <BeStack className="wb-reply-conversation-info" gap={3} align="start">
            <BeText as="span" strong className="wb-reply-conversation-name">{record.name}</BeText>
            <BeTag bordered={false} color={record.conversationType === 'group' ? 'green' : 'default'} className="wb-reply-type-tag">
              {record.conversationType === 'group' ? '群聊' : '私聊'}
            </BeTag>
          </BeStack>
        </BeRow>
      ),
    },
    {
      title: '最近消息',
      dataIndex: 'lastAt',
      width: 130,
      render: (value: number) => (
        value ? (
          <BeTooltip title={formatDateTime(value, true)}>
            <BeText as="span" className="wb-reply-time">{formatRelative(value)}</BeText>
          </BeTooltip>
        ) : <BeText as="span" className="wb-muted">暂无</BeText>
      ),
    },
    {
      title: '当前状态',
      key: 'effective',
      width: 124,
      render: (_value, record) => (
        <BeTooltip title={record.mode === 'inherit' ? '跟随全局默认' : record.mode === 'on' ? '单独开启' : '单独关闭'}>
          <BeText as="span" className={`wb-reply-effective ${record.effective ? 'on' : 'off'}`}>
            <i />
            {record.effective ? '会回复' : '不回复'}
          </BeText>
        </BeTooltip>
      ),
    },
    {
      title: '单独控制',
      key: 'mode',
      width: 264,
      render: (_value, record) => (
        <BeSegmented<ConversationReplyMode>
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
      {listQuery.isLoading ? (
        <BeFlex className="wb-loading-state" justify="center" align="center" style={{ minHeight: 260 }}>
          <BeSpin />
        </BeFlex>
      ) : listQuery.isError ? (
        <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} />
      ) : (
        <BeStack className="wb-stack wb-reply-page" gap={0}>
          {toolsQuery.isSuccess && !toolsQuery.data.enabled ? (
            <BePanel className="wb-agent-settings-warning">Agent 当前未启用；开启回复时，Agent 不可用的会话仍按旧规则（如满足触发条件）兜底。</BePanel>
          ) : null}

          <BePanel className="wb-reply-default-card">
            <div className="wb-reply-default-copy">
              <strong>全局默认自动回复</strong>
              <span>只影响「跟随全局」的会话；新会话首次出现时仍默认关闭，可在下方单独开启。</span>
            </div>
            <BeRow className="wb-reply-default-control" align="center" gap={10}>
              <span className={`wb-reply-global-state ${listQuery.data?.globalAutoReply ? 'on' : ''}`}>
                {listQuery.data?.globalAutoReply ? '已开启' : '已关闭'}
              </span>
              <BeSwitch
                checked={Boolean(listQuery.data?.globalAutoReply)}
                loading={globalMutation.isPending}
                disabled={controlsLocked}
                aria-label="全局默认自动回复"
                onChange={(checked) => globalMutation.mutate(checked)}
              />
            </BeRow>
          </BePanel>

          <BePanel className="wb-reply-surface">
          <BeStack className="wb-reply-table-card" gap={0}>
            <BeRow className="wb-reply-table-head" align="flex-start" justify="space-between" gap={16} wrap="wrap">
              <BeStack gap={2}>
                <BeTitle>会话与群聊</BeTitle>
                <BeText as="p" type="secondary" className="wb-reply-summary">共 {items.length} 个会话 · 当前会回复 {stats.effective} 个 · 单独开启 {stats.on} 个 · 单独关闭 {stats.off} 个</BeText>
              </BeStack>
              <BeRow className="wb-reply-bulk-actions" align="center" gap={7} wrap="wrap">
                <BeButton
                  size="small"
                  icon={<CheckCircleOutlined />}
                  loading={bulkMutation.isPending && bulkMutation.variables === 'on'}
                  disabled={!items.length || controlsLocked}
                  onClick={() => bulkMutation.mutate('on')}
                >
                  一键全部开启
                </BeButton>
                <BeButton
                  size="small"
                  icon={<StopOutlined />}
                  loading={bulkMutation.isPending && bulkMutation.variables === 'off'}
                  disabled={!items.length || controlsLocked}
                  onClick={() => bulkMutation.mutate('off')}
                >
                  一键全部关闭
                </BeButton>
                <BeButton
                  size="small"
                  icon={<ReloadOutlined />}
                  loading={bulkMutation.isPending && bulkMutation.variables === 'inherit'}
                  disabled={!items.length || controlsLocked}
                  onClick={() => bulkMutation.mutate('inherit')}
                >
                  全部跟随全局
                </BeButton>
              </BeRow>
            </BeRow>

            <BeFlex className="wb-reply-search" align="center">
              <BeInput
                allowClear
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索会话名称"
                prefix={<SearchOutlined style={{ color: '#94a3b8' }} />}
              />
            </BeFlex>

            {items.length === 0 ? (
              <BeStack className="wb-reply-empty">
                <EmptyState
                  icon={<GlobalOutlined />}
                  title="还没有会话记录"
                  description="收到或发出第一条消息后，会话会出现在这里，可单独控制是否自动回复。"
                />
              </BeStack>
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
          </BeStack>
          </BePanel>
        </BeStack>
      )}
    </>
  );
}
