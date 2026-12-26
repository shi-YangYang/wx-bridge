import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { PictureOutlined, SendOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime, formatRelative, formatShort, outboxDisplayStatus, outboxStatusMeta, reasonText, SOURCE_LABEL, truncate } from '@/lib/format';
import type { OutboxDisplayStatus } from '@/lib/format';
import type { ConversationSummary, OutboxItem, OutboxStatus } from '@/lib/types';
import { useImagePreview } from '@/components/ImagePreview';
import { useAppState } from '@/state/AppState';
import { EmptyState, ErrorState, LoadingBlock, NoAccountState } from '@/components/ui';
import { PageActions } from '@/components/PageChrome';
import { BeButton, BeFileInput, BeInput, BeLink, BeModal, BePanel, BePopconfirm, BeRow, BeSegmented, BeStack, BeTag, BeText, BeTitle, BeTooltip } from '@/components/beui';

type FilterKey = 'all' | OutboxDisplayStatus;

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
  const { selectedId } = useAppState();
  if (!selectedId) {
    return <NoAccountState />;
  }
  return <OutboxContent key={selectedId} accountId={selectedId} />;
}

function OutboxContent({ accountId }: { accountId: string }) {
  const { openImage } = useImagePreview();
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<FilterKey>('all');
  const [mediaOpen, setMediaOpen] = useState(false);
  const [mediaKind, setMediaKind] = useState<'image' | 'file' | 'voice' | 'video'>('image');
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaTarget, setMediaTarget] = useState('');
  const [mediaCaption, setMediaCaption] = useState('');
  const [detailItem, setDetailItem] = useState<OutboxItem | null>(null);

  const conversationsQuery = useQuery({
    queryKey: ['conversations', accountId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${accountId}&limit=200`),
  });
  const conversationNames = useMemo(
    () => new Map((conversationsQuery.data?.conversations ?? []).map((item) => [item.conversationId, item.name])),
    [conversationsQuery.data],
  );

  // 一次加载账号最近的完整队列，页签切换只做本地 useMemo 过滤：不重新请求、不闪现 LoadingBlock。
  const query = useQuery({
    queryKey: ['outbox', accountId],
    queryFn: () => api<{ items: OutboxItem[]; counts: Record<OutboxStatus, number> }>(`/api/outbox?accountId=${accountId}&limit=200`),
    placeholderData: (previous) => previous,
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => api(`/api/outbox/${id}/cancel`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('已移除待发送消息');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const retryMutation = useMutation({
    mutationFn: (id: string) => api(`/api/outbox/${id}/retry`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('已重新加入发送队列');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const mediaSendMutation = useMutation({
    mutationFn: async () => {
      if (!mediaFile) throw new Error('请选择要发送的文件');
      const target = mediaTarget.trim();
      if (!target) throw new Error('请输入目标会话 ID');
      const contentBase64 = await readFileAsDataUrl(mediaFile);
      const uploaded = await api<{ media: { mediaPath: string; name: string } }>('/api/media', {
        method: 'POST',
        body: { fileName: mediaFile.name, kind: mediaKind, contentBase64 },
      });
      return api('/api/messages/send', {
        method: 'POST',
        body: {
          accountId,
          conversationId: target,
          kind: mediaKind,
          mediaPath: uploaded.media.mediaPath,
          fileName: uploaded.media.name,
          ...(mediaCaption.trim() ? { text: mediaCaption.trim() } : {}),
        },
      });
    },
    onSuccess: () => {
      toast.success('媒体已上传并进入发送队列');
      setMediaOpen(false);
      setMediaFile(null);
      setMediaTarget('');
      setMediaCaption('');
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const counts = query.data?.counts;
  const groupedCounts = useMemo(() => {
    const result: Record<OutboxDisplayStatus, number> = { pending: 0, sent: 0, failed: 0 };
    for (const [status, count] of Object.entries(counts ?? {})) {
      result[outboxDisplayStatus(status as OutboxStatus)] += Number(count) || 0;
    }
    return result;
  }, [counts]);
  const items = useMemo(() => {
    const all = query.data?.items ?? [];
    if (filter === 'all') return all;
    return all.filter((item) => outboxDisplayStatus(item.status) === filter);
  }, [query.data, filter]);

  const total = counts ? Object.values(counts).reduce((sum, value) => sum + value, 0) : 0;

  const columns: ColumnsType<OutboxItem> = [
    {
      title: '内容',
      dataIndex: 'content',
      render: (value: string, item) => (
        <BeRow align="center" gap={6} wrap="nowrap" className="wb-outbox-content-cell">
          {item.kind === 'image' && item.mediaPath ? (
            <BeButton
              type="text"
              title="查看图片预览"
              aria-label="查看图片大图"
              className="wb-outbox-image-trigger"
              onClick={(event) => {
                const image = event.currentTarget.querySelector('img');
                openImage(
                  `/api/outbox/${encodeURIComponent(item.id)}/media`,
                  '图片预览',
                  { width: image?.naturalWidth, height: image?.naturalHeight },
                );
              }}
            >
              <img
                src={`/api/outbox/${encodeURIComponent(item.id)}/media`}
                alt="图片预览"
                loading="lazy"
                style={{ width: 44, height: 44, objectFit: 'cover', borderRadius: 8, border: '1px solid rgba(127,127,127,0.2)' }}
                onError={(event) => {
                  const image = event.currentTarget as HTMLImageElement;
                  image.style.display = 'none';
                  image.parentElement?.style.setProperty('display', 'none');
                }}
              />
            </BeButton>
          ) : null}
          {item.kind !== 'text' ? (
            <BeTag color={MEDIA_KIND_META[item.kind].color} bordered={false} className="wb-outbox-kind-tag">
              {MEDIA_KIND_META[item.kind].label}
            </BeTag>
          ) : null}
          <BeButton
            type="text"
            className="wb-outbox-content-trigger"
            aria-label={`查看详细内容：${truncate(value.replace(/\n/g, ' '), 36)}`}
            title="点击查看详细内容"
            onClick={() => setDetailItem(item)}
          >
            <BeText as="span" strong className="wb-outbox-content-text">{truncate(value.replace(/\n/g, ' ↵ '), 46)}</BeText>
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
          return (
            <BePopconfirm
              title="取消这条消息？"
              description="取消后不会发送，也不会被重试。"
              okText="取消发送"
              cancelText="保留"
              okButtonProps={{ danger: true }}
              onConfirm={() => cancelMutation.mutate(item.id)}
            >
              <BeButton type="link" size="small" className="wb-link wb-outbox-action-danger">取消</BeButton>
            </BePopconfirm>
          );
        }
        if (item.status === 'failed') {
          return (
            <BeButton type="link" size="small" className="wb-link" loading={retryMutation.isPending} onClick={() => retryMutation.mutate(item.id)}>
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
            </div>
          )}
        </div>
      )}
      <BeModal
        open={mediaOpen}
        title="发送图片/文件/语音/视频"
        okText="上传并入队"
        cancelText="取消"
        confirmLoading={mediaSendMutation.isPending}
        onOk={() => mediaSendMutation.mutate()}
        onCancel={() => {
          if (!mediaSendMutation.isPending) setMediaOpen(false);
        }}
        destroyOnHidden
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <BeSegmented<'image' | 'file' | 'voice' | 'video'>
            value={mediaKind}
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
            onChange={(event) => setMediaTarget(event.target.value)}
            placeholder="目标会话 ID（wxid_… 或群 ID）"
            disabled={mediaSendMutation.isPending}
          />
          <BeFileInput
            key={`${mediaKind}-${mediaOpen ? 'open' : 'closed'}`}
            type="file"
            accept={mediaKind === 'image' ? '.jpg,.jpeg,.png,.gif,.webp' : mediaKind === 'voice' ? '.silk,.amr,.mp3,.wav,.m4a,.ogg' : mediaKind === 'video' ? '.mp4' : undefined}
            onChange={(event) => setMediaFile(event.target.files?.[0] ?? null)}
            disabled={mediaSendMutation.isPending}
            aria-label={mediaKind === 'image' ? '选择图片' : mediaKind === 'voice' ? '选择语音' : mediaKind === 'video' ? '选择视频' : '选择文件'}
            style={{ fontSize: 13 }}
          />
          <BeInput
            value={mediaCaption}
            onChange={(event) => setMediaCaption(event.target.value)}
            placeholder="添加说明（可选）"
            disabled={mediaSendMutation.isPending}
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
            <BePanel className="wb-outbox-detail-content">
              <BeText as="span" type="secondary">完整内容</BeText>
              <BeText as="p" className="wb-outbox-detail-fulltext">{detailItem.content || '（无文本内容）'}</BeText>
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
              <BeRow justify="space-between" gap={14} align="flex-start">
                <BeText type="secondary">创建时间</BeText>
                <BeText>{formatDateTime(detailItem.createdAt, true)}</BeText>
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
              <BeRow justify="space-between" gap={14} align="flex-start">
                <BeText type="secondary">尝试次数</BeText>
                <BeText>{detailItem.attempts}</BeText>
              </BeRow>
              {detailItem.lastError ? (
                <BeRow justify="space-between" gap={14} align="flex-start">
                  <BeText type="secondary">最近错误</BeText>
                  <BeText className="wb-outbox-detail-error">{detailItem.lastError}</BeText>
                </BeRow>
              ) : null}
            </BeStack>
            {detailItem.mediaPath ? (
              <BeRow gap={8} align="center" wrap="wrap">
                {detailItem.kind === 'file' ? <BeLink href={`/api/outbox/${encodeURIComponent(detailItem.id)}/file`}>下载文件</BeLink> : null}
                {detailItem.kind === 'image' ? (
                  <BeButton onClick={() => { const target = detailItem; setDetailItem(null); openImage(`/api/outbox/${encodeURIComponent(target.id)}/media`, '图片预览'); }}>查看图片预览</BeButton>
                ) : null}
              </BeRow>
            ) : null}
          </BeStack>
        ) : null}
      </BeModal>
    </>
  );
}
