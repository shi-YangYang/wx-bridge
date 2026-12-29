import { useMemo, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { PictureOutlined, SendOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime, formatRelative, formatShort, outboxDisplayStatus, outboxStatusMeta, reasonText, SOURCE_LABEL, truncate } from '@/lib/format';
import type { OutboxDisplayStatus } from '@/lib/format';
import type { ConversationSummary, OutboxItem, OutboxStatus } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, ErrorState, LoadingBlock, NoAccountState } from '@/components/ui';
import { WriteOutcomeAlert, WriteOutcomeAlerts } from '@/components/WriteOutcomeAlert';
import { PageActions } from '@/components/PageChrome';
import { OutboxListContent, OutboxRichContent } from '@/components/OutboxRichContent';
import { BeAlert, BeButton, BeFileInput, BeInput, BeLink, BeModal, BePanel, BePopconfirm, BeRow, BeSegmented, BeStack, BeTag, BeText, BeTitle, BeTooltip } from '@/components/beui';
import { useWriteGuard } from '@/lib/hooks/use-write-guard';

type FilterKey = 'all' | OutboxDisplayStatus;

const FILTER_STATUSES: Record<FilterKey, OutboxStatus[] | undefined> = {
  all: undefined,
  pending: ['pending', 'sending'],
  sent: ['sent'],
  failed: ['failed', 'cancelled', 'expired', 'blocked'],
};

interface OutboxPageResponse {
  items: OutboxItem[];
  counts: Record<OutboxStatus, number>;
  hasMore: boolean;
  nextCursor: { createdAt: number; id: string } | null;
}

const MEDIA_KIND_META: Record<Exclude<OutboxItem['kind'], 'text'>, { label: string; color: string }> = {
  image: { label: '图片', color: 'blue' },
  file: { label: '文件', color: 'purple' },
  voice: { label: '语音', color: 'orange' },
  video: { label: '视频', color: 'magenta' },
  sticker: { label: '表情', color: 'green' },
};

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取本地文件失败'));
    reader.readAsDataURL(file);
  });
}

export function OutboxPage() {
  const { selectedId, selectedAccount } = useAppState();
  if (!selectedId) {
    return <NoAccountState />;
  }
  return <OutboxContent key={selectedId} accountId={selectedId} accountEnabled={selectedAccount?.enabled !== false} />;
}

function OutboxContent({ accountId, accountEnabled }: { accountId: string; accountEnabled: boolean }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const write = useWriteGuard();
  const [filter, setFilter] = useState<FilterKey>('all');
  const [mediaOpen, setMediaOpen] = useState(false);
  const [mediaKind, setMediaKind] = useState<'image' | 'file' | 'voice' | 'video'>('image');
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaTarget, setMediaTarget] = useState('');
  const [mediaCaption, setMediaCaption] = useState('');
  const [detailItem, setDetailItem] = useState<OutboxItem | null>(null);
  const mediaScope = `outbox-media:${accountId}`;
  const mediaNotice = write.unknownFor(mediaScope);
  const mediaError = write.errorFor(mediaScope);
  const mediaBusy = write.isPending(mediaScope);

  const conversationsQuery = useQuery({
    queryKey: ['conversations', accountId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${accountId}&limit=200`),
  });
  const conversationNames = useMemo(
    () => new Map((conversationsQuery.data?.conversations ?? []).map((item) => [item.conversationId, item.name])),
    [conversationsQuery.data],
  );

  // 页签与分页都由服务端筛选，避免全库计数与固定切片列表不一致。
  const query = useInfiniteQuery({
    queryKey: ['outbox', accountId, filter],
    queryFn: ({ pageParam }: { pageParam: { createdAt: number; id: string } | null }) => {
      const params = new URLSearchParams({ accountId, limit: '50' });
      const statuses = FILTER_STATUSES[filter];
      if (statuses) params.set('statuses', statuses.join(','));
      if (pageParam) {
        params.set('beforeAt', String(pageParam.createdAt));
        params.set('beforeId', pageParam.id);
      }
      return api<OutboxPageResponse>(`/api/outbox?${params.toString()}`);
    },
    initialPageParam: null as { createdAt: number; id: string } | null,
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
    placeholderData: (previous) => previous,
  });

  const reportWriteFailure = (result: { error: string; unknown: boolean }) => {
    if (result.unknown) toast.warning('上次操作结果未知，请先刷新并核对发送队列');
    else toast.error(result.error);
  };
  const cancelOutbox = async (id: string) => {
    const scope = `outbox-cancel:${accountId}:${id}`;
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ id }),
      () => api(`/api/outbox/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
    );
    if (result.ok) {
      toast.success('已移除待发送消息');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
    } else reportWriteFailure(result);
  };
  const retryOutbox = async (id: string) => {
    const scope = `outbox-retry:${accountId}:${id}`;
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ id }),
      () => api(`/api/outbox/${encodeURIComponent(id)}/retry`, { method: 'POST', body: {} }),
    );
    if (result.ok) {
      toast.success('已重新加入发送队列');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
    } else reportWriteFailure(result);
  };
  const refreshUnknown = async (scope: string) => {
    try {
      await write.refresh(scope, async () => {
        await queryClient.invalidateQueries({ queryKey: ['outbox'] });
        await queryClient.invalidateQueries({ queryKey: ['overview'] });
      });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  const sendMedia = async () => {
    if (write.isPending(mediaScope) || mediaNotice) return;
    if (!mediaFile) { toast.warning('请选择要发送的文件'); return; }
    const target = mediaTarget.trim();
    if (!target) { toast.warning('请输入目标会话 ID'); return; }
    const file = mediaFile;
    const kind = mediaKind;
    const caption = mediaCaption.trim();
    const signature = JSON.stringify({
      kind,
      target,
      caption,
      file: `${file.name}:${file.size}:${file.lastModified}`,
    });
    try {
      const contentBase64 = await readFileAsDataUrl(file);
      const uploaded = await api<{ media: { mediaPath: string; name: string } }>('/api/media', {
        method: 'POST',
        body: { fileName: file.name, kind, contentBase64 },
      });
      const result = await write.run(
        mediaScope,
        signature,
        (key) => api('/api/messages/send', {
          method: 'POST',
          body: {
            accountId,
            conversationId: target,
            kind,
            mediaPath: uploaded.media.mediaPath,
            fileName: uploaded.media.name,
            idempotencyKey: key,
            ...(caption ? { text: caption } : {}),
          },
        }),
      );
      if (result.ok) {
        toast.success('媒体已上传并进入发送队列');
        setMediaOpen(false);
        setMediaFile(null);
        setMediaTarget('');
        setMediaCaption('');
        void queryClient.invalidateQueries({ queryKey: ['outbox'] });
        void queryClient.invalidateQueries({ queryKey: ['overview'] });
      } else if (result.unknown) {
        toast.warning('发送结果未知，请先刷新并核对发送队列');
      } else {
        toast.error(result.error);
      }
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const counts = query.data?.pages[0]?.counts;
  const groupedCounts = useMemo(() => {
    const result: Record<OutboxDisplayStatus, number> = { pending: 0, sent: 0, failed: 0 };
    for (const [status, count] of Object.entries(counts ?? {})) {
      result[outboxDisplayStatus(status as OutboxStatus)] += Number(count) || 0;
    }
    return result;
  }, [counts]);
  const items = useMemo(() => {
    const pages = query.data?.pages ?? [];
    return pages.flatMap((page) => page.items);
  }, [query.data]);

  const total = counts ? Object.values(counts).reduce((sum, value) => sum + value, 0) : 0;

  const columns: ColumnsType<OutboxItem> = [
    {
      title: '内容',
      dataIndex: 'content',
      render: (_value: string, item) => (
        <BeRow align="center" gap={6} wrap="nowrap" className="wb-outbox-content-cell">
          <BeButton
            type="text"
            className="wb-outbox-content-trigger"
            aria-label={`查看${item.kind === 'text' ? '消息' : MEDIA_KIND_META[item.kind].label}详情`}
            title="点击查看详细内容"
            onClick={() => setDetailItem(item)}
          >
            <OutboxListContent item={item} />
          </BeButton>
          {item.kind === 'file' && item.mediaPath ? (
            <BeLink href={`/api/outbox/${encodeURIComponent(item.id)}/file`} className="wb-link wb-outbox-download">
              下载
            </BeLink>
          ) : null}
        </BeRow>
      ),
    },
    {
      title: '会话',
      dataIndex: 'conversationId',
      width: 168,
      render: (value: string) => (
        <BeText as="span" strong title={value}>
          {conversationNames.get(value) || (value === 'filehelper' ? '文件传输助手' : value)}
        </BeText>
      ),
    },
    {
      title: '来源',
      dataIndex: 'source',
      width: 82,
      render: (value: OutboxItem['source']) => (
        <BeTag bordered={false} style={{ marginInlineEnd: 0 }}>
          {SOURCE_LABEL[value]}
        </BeTag>
      ),
    },
    {
      title: '状态',
      key: 'status',
      width: 176,
      render: (_value, item) => {
        const meta = outboxStatusMeta(item.status);
        const reason = reasonText(item);
        return (
          <BeStack gap={4} align="flex-start">
            <BeTag color={meta.color} bordered={false} style={{ marginInlineEnd: 0 }}>
              {meta.label}
            </BeTag>
            {reason ? (
              <BeTooltip title={item.lastError && item.status === 'failed' ? item.lastError : reason}>
                <BeText as="span" className="wb-outbox-reason">{truncate(reason, 24)}</BeText>
              </BeTooltip>
            ) : null}
          </BeStack>
        );
      },
    },
    {
      title: '时间',
      key: 'time',
      width: 156,
      render: (_value, item) => {
        const when = item.status === 'sent' ? item.sentAt ?? item.updatedAt : item.status === 'pending' || item.status === 'sending' ? item.nextAttemptAt : item.updatedAt;
        return (
          <BeTooltip title={`创建 ${formatDateTime(item.createdAt, true)}${item.sentAt ? ` · 发送 ${formatDateTime(item.sentAt, true)}` : ''}`}>
            <BeStack gap={1}>
              <BeText as="span" className="wb-outbox-time-main">
                {item.status === 'sent' ? '已发送 ' : item.status === 'pending' || item.status === 'sending' ? '计划 ' : ''}
                {formatShort(when)}
              </BeText>
              <BeText as="span" type="secondary">{formatRelative(when)}</BeText>
            </BeStack>
          </BeTooltip>
        );
      },
    },
    {
      title: '尝试',
      dataIndex: 'attempts',
      width: 64,
      align: 'right',
      render: (value: number) => <BeText as="span" className="wb-tabular">{value}</BeText>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 96,
      render: (_value, item) => {
        if (item.status === 'pending') {
          const cancelScope = `outbox-cancel:${accountId}:${item.id}`;
          return (
            <BePopconfirm
              title="取消这条消息？"
              description="取消后不会发送，也不会被重试。"
              okText="取消发送"
              cancelText="保留"
              okButtonProps={{ danger: true }}
              onConfirm={() => void cancelOutbox(item.id)}
            >
              <BeButton type="link" size="small" className="wb-link wb-outbox-action-danger" loading={write.isPending(cancelScope)} disabled={Boolean(write.unknownFor(cancelScope))}>取消</BeButton>
            </BePopconfirm>
          );
        }
        if (item.status === 'failed') {
          const retryScope = `outbox-retry:${accountId}:${item.id}`;
          return (
            <BeButton
              type="link"
              size="small"
              className="wb-link"
              disabled={!accountEnabled || Boolean(write.unknownFor(retryScope))}
              loading={write.isPending(retryScope)}
              onClick={() => void retryOutbox(item.id)}
            >
              重试
            </BeButton>
          );
        }
        return <BeText as="span" className="wb-muted">—</BeText>;
      },
    },
  ];

  return (
    <>
      <PageActions>
        <BeButton type="primary" icon={<PictureOutlined />} onClick={() => setMediaOpen(true)}>
          发送媒体
        </BeButton>
      </PageActions>
      <WriteOutcomeAlerts
        notices={write.unknownList}
        onRefresh={(scope) => void refreshUnknown(scope)}
        onVerify={(scope) => write.verify(scope)}
      />
      {query.isLoading ? (
        <LoadingBlock rows={6} />
      ) : query.error ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <div className="wb-table-surface">
          <div className="wb-table-surface-toolbar">
            <div className="wb-table-toolbar-title">发送记录</div>
            <BeSegmented<FilterKey>
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: `全部 ${total}` },
                { value: 'pending', label: `发送中 ${groupedCounts.pending}` },
                { value: 'sent', label: `已发送 ${groupedCounts.sent}` },
                { value: 'failed', label: `发送失败 ${groupedCounts.failed}` },
              ]}
              style={{ maxWidth: '100%', overflowX: 'auto' }}
            />
          </div>
          {total === 0 ? (
            <div className="wb-table-surface-empty">
              <EmptyState
                icon={<SendOutlined />}
                title="还没有发送记录"
                description="所有外发消息都会显示在这里。"
              />
            </div>
          ) : (
            <div className="wb-table-surface-body">
              <Table<OutboxItem>
                rowKey="id"
                size="middle"
                columns={columns}
                dataSource={items}
                pagination={false}
                scroll={{ x: 1040, y: 620 }}
                locale={{ emptyText: '当前筛选条件下没有记录' }}
              />
              {query.hasNextPage ? (
                <div className="wb-table-load-more">
                  <BeButton
                    loading={query.isFetchingNextPage}
                    disabled={query.isFetching}
                    onClick={() => void query.fetchNextPage()}
                  >
                    加载更早记录
                  </BeButton>
                </div>
              ) : items.length > 0 ? (
                <div className="wb-table-end-hint">已显示全部 {items.length} 条记录</div>
              ) : null}
            </div>
          )}
        </div>
      )}
      <BeModal
        open={mediaOpen}
        title="发送图片/文件/语音/视频"
        okText="上传并入队"
        cancelText="取消"
        confirmLoading={mediaBusy}
        okButtonProps={{ disabled: Boolean(mediaNotice) }}
        cancelButtonProps={{ disabled: mediaBusy }}
        closable={!mediaBusy}
        maskClosable={!mediaBusy}
        keyboard={!mediaBusy}
        onOk={() => void sendMedia()}
        onCancel={() => {
          if (!mediaBusy) setMediaOpen(false);
        }}
        destroyOnHidden
      >
        {mediaNotice ? (
          <WriteOutcomeAlert
            notice={mediaNotice}
            onRefresh={() => void refreshUnknown(mediaScope)}
            onVerify={() => write.verify(mediaScope)}
          />
        ) : null}
        {mediaError ? <BeAlert type="error" showIcon message={mediaError} style={{ marginBottom: 12 }} /> : null}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <BeSegmented<'image' | 'file' | 'voice' | 'video'>
            value={mediaKind}
            disabled={mediaBusy || Boolean(mediaNotice)}
            onChange={(value) => {
              setMediaKind(value);
              setMediaFile(null);
            }}
            options={[
              { label: '图片', value: 'image' },
              { label: '文件', value: 'file' },
              { label: '语音', value: 'voice' },
              { label: '视频', value: 'video' },
            ]}
          />
          <BeInput
            value={mediaTarget}
            disabled={mediaBusy || Boolean(mediaNotice)}
            onChange={(event) => setMediaTarget(event.target.value)}
            placeholder="目标会话 ID（wxid_… 或群 ID）"
          />
          <BeFileInput
            key={`${mediaKind}-${mediaOpen ? 'open' : 'closed'}`}
            type="file"
            accept={mediaKind === 'image' ? '.jpg,.jpeg,.png,.gif,.webp' : mediaKind === 'voice' ? '.silk,.amr,.mp3,.wav,.m4a,.ogg' : mediaKind === 'video' ? '.mp4' : undefined}
            onChange={(event) => setMediaFile(event.target.files?.[0] ?? null)}
            disabled={mediaBusy || Boolean(mediaNotice)}
            aria-label={mediaKind === 'image' ? '选择图片' : mediaKind === 'voice' ? '选择语音' : mediaKind === 'video' ? '选择视频' : '选择文件'}
            style={{ fontSize: 13 }}
          />
          <BeInput
            value={mediaCaption}
            disabled={mediaBusy || Boolean(mediaNotice)}
            onChange={(event) => setMediaCaption(event.target.value)}
            placeholder="添加说明（可选）"
          />
          {mediaFile ? (
            <span style={{ fontSize: 13.5, color: 'var(--wb-ink-2)' }}>
              已选择：{mediaFile.name} · {Math.max(1, Math.round(mediaFile.size / 1024))} KB
            </span>
          ) : null}
        </div>
      </BeModal>
      <BeModal
        open={Boolean(detailItem)}
        title="发送详情"
        onCancel={() => setDetailItem(null)}
        footer={<BeButton onClick={() => setDetailItem(null)}>关闭</BeButton>}
        width={640}
        destroyOnHidden
      >
        {detailItem ? (
          <BeStack gap={14} className="wb-outbox-detail">
            <BePanel className="wb-outbox-detail-content wb-outbox-detail-rich">
              <OutboxRichContent key={detailItem.id} item={detailItem} />
            </BePanel>
            <BeStack gap={8}>
              <BeRow justify="space-between" gap={14} align="flex-start">
                <BeText type="secondary">会话</BeText>
                <BeText strong>{conversationNames.get(detailItem.conversationId) || (detailItem.conversationId === 'filehelper' ? '文件传输助手' : detailItem.conversationId)}</BeText>
              </BeRow>
              <BeRow justify="space-between" gap={14} align="flex-start">
                <BeText type="secondary">状态</BeText>
                <BeRow gap={6} align="center" wrap="wrap">
                  <BeTag color={outboxStatusMeta(detailItem.status).color} bordered={false}>{outboxStatusMeta(detailItem.status).label}</BeTag>
                  {reasonText(detailItem) ? <BeText as="span" type="secondary">{reasonText(detailItem)}</BeText> : null}
                </BeRow>
              </BeRow>
              <BeRow justify="space-between" gap={14} align="flex-start">
                <BeText type="secondary">类型 / 来源</BeText>
                <BeRow gap={6} align="center">
                  <BeTag bordered={false}>{detailItem.kind === 'text' ? '文本' : MEDIA_KIND_META[detailItem.kind]?.label || detailItem.kind}</BeTag>
                  <BeTag bordered={false}>{SOURCE_LABEL[detailItem.source]}</BeTag>
                </BeRow>
              </BeRow>
              {detailItem.sentAt ? (
                <BeRow justify="space-between" gap={14} align="flex-start">
                  <BeText type="secondary">发送时间</BeText>
                  <BeText>{formatDateTime(detailItem.sentAt, true)}</BeText>
                </BeRow>
              ) : null}
              {detailItem.status === 'pending' || detailItem.status === 'sending' ? (
                <BeRow justify="space-between" gap={14} align="flex-start">
                  <BeText type="secondary">下次尝试</BeText>
                  <BeText>{formatDateTime(detailItem.nextAttemptAt, true)}</BeText>
                </BeRow>
              ) : null}
              {detailItem.lastError ? (
                <BeRow justify="space-between" gap={14} align="flex-start">
                  <BeText type="secondary">最近错误</BeText>
                  <BeText className="wb-outbox-detail-error">{detailItem.lastError}</BeText>
                </BeRow>
              ) : null}
            </BeStack>
          </BeStack>
        ) : null}
      </BeModal>
    </>
  );
}
