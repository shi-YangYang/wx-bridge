import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Input, Modal, Popconfirm, Segmented, Table, Tag, Tooltip } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { PictureOutlined, SendOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime, formatRelative, formatShort, OUTBOX_STATUS_META, reasonText, SOURCE_LABEL, truncate } from '@/lib/format';
import type { OutboxItem, OutboxStatus } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, ErrorState, LoadingBlock, NoAccountState, PageHeader } from '@/components/ui';

type FilterKey = 'all' | 'pending' | 'sent' | 'failed' | 'blocked' | 'expired' | 'cancelled';

const MEDIA_KIND_META: Record<Exclude<OutboxItem['kind'], 'text'>, { label: string; color: string }> = {
  image: { label: '图片', color: 'blue' },
  file: { label: '文件', color: 'purple' },
  voice: { label: '语音', color: 'orange' },
  video: { label: '视频', color: 'magenta' },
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
    return (
      <>
        <PageHeader title="发送队列" description="所有外发消息都会进入队列，由风控策略决定何时投递，并保留完整的决策原因。" />
        <NoAccountState />
      </>
    );
  }
  return <OutboxContent key={selectedId} accountId={selectedId} />;
}

function OutboxContent({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<FilterKey>('all');
  const [mediaOpen, setMediaOpen] = useState(false);
  const [mediaKind, setMediaKind] = useState<'image' | 'file' | 'voice' | 'video'>('image');
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaTarget, setMediaTarget] = useState('');
  const [mediaCaption, setMediaCaption] = useState('');

  const query = useQuery({
    queryKey: ['outbox', accountId, filter],
    queryFn: () => {
      const status = filter === 'all' || filter === 'pending' ? '' : `&status=${filter}`;
      return api<{ items: OutboxItem[]; counts: Record<OutboxStatus, number> }>(`/api/outbox?accountId=${accountId}&limit=200${status}`);
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => api(`/api/outbox/${id}/cancel`, { method: 'POST', body: {} }),
    onSuccess: () => {
      toast.success('已取消排队中的消息');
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
  const items = useMemo(() => {
    const all = query.data?.items ?? [];
    if (filter === 'pending') return all.filter((item) => item.status === 'pending' || item.status === 'sending');
    return all;
  }, [query.data, filter]);

  const total = counts ? Object.values(counts).reduce((sum, value) => sum + value, 0) : 0;

  const columns: ColumnsType<OutboxItem> = [
    {
      title: '内容',
      dataIndex: 'content',
      render: (value: string, item) => (
        <div>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%' }}>
            {item.kind === 'image' && item.mediaPath ? (
              <a
                href={`/api/outbox/${encodeURIComponent(item.id)}/media`}
                target="_blank"
                rel="noreferrer"
                title="查看图片预览"
                style={{ flex: '0 0 auto', lineHeight: 0 }}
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
              </a>
            ) : null}
            {item.kind !== 'text' ? (
              <Tag color={MEDIA_KIND_META[item.kind].color} bordered={false} style={{ marginInlineEnd: 0, flex: '0 0 auto' }}>
                {MEDIA_KIND_META[item.kind].label}
              </Tag>
            ) : null}
            <Tooltip title={<span style={{ whiteSpace: 'pre-wrap' }}>{value}</span>}>
              <span style={{ fontWeight: 500 }}>{truncate(value.replace(/\n/g, ' ↵ '), 42)}</span>
            </Tooltip>
          </span>
          {item.mediaPath ? (
            <div className="wb-muted wb-mono" style={{ marginTop: 2, wordBreak: 'break-all' }} title={item.mediaPath}>
              {truncate(item.mediaPath, 54)}
              {item.kind === 'file' ? (
                <>
                  {' · '}
                  <a href={`/api/outbox/${encodeURIComponent(item.id)}/file`} className="wb-link" style={{ fontFamily: 'inherit' }}>
                    下载文件
                  </a>
                </>
              ) : null}
            </div>
          ) : null}
          <div className="wb-muted wb-mono" style={{ marginTop: 2 }}>
            {item.id}
          </div>
        </div>
      ),
    },
    {
      title: '会话',
      dataIndex: 'conversationId',
      width: 168,
      render: (value: string) => (
        <span className="wb-mono" style={{ wordBreak: 'break-all' }} title={value}>
          {value}
        </span>
      ),
    },
    {
      title: '来源',
      dataIndex: 'source',
      width: 82,
      render: (value: OutboxItem['source']) => (
        <Tag bordered={false} style={{ marginInlineEnd: 0 }}>
          {SOURCE_LABEL[value]}
        </Tag>
      ),
    },
    {
      title: '状态',
      key: 'status',
      width: 176,
      render: (_value, item) => {
        const meta = OUTBOX_STATUS_META[item.status];
        const reason = reasonText(item);
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
            <Tag color={meta.color} bordered={false} style={{ marginInlineEnd: 0 }}>
              {meta.label}
            </Tag>
            {reason ? (
              <Tooltip title={item.lastError && item.status === 'failed' ? item.lastError : reason}>
                <span className="wb-muted" style={{ fontSize: 12, maxWidth: 160 }}>
                  {truncate(reason, 24)}
                </span>
              </Tooltip>
            ) : null}
          </div>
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
          <Tooltip title={`创建 ${formatDateTime(item.createdAt, true)}${item.sentAt ? ` · 发送 ${formatDateTime(item.sentAt, true)}` : ''}`}>
            <div style={{ fontSize: 12.5, color: '#354a43' }}>
              {item.status === 'sent' ? '已发送 ' : item.status === 'pending' || item.status === 'sending' ? '计划 ' : ''}
              {formatShort(when)}
            </div>
            <div className="wb-muted" style={{ fontSize: 11.5 }}>
              {formatRelative(when)}
            </div>
          </Tooltip>
        );
      },
    },
    {
      title: '尝试',
      dataIndex: 'attempts',
      width: 64,
      align: 'right',
      render: (value: number) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{value}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 96,
      render: (_value, item) => {
        if (item.status === 'pending') {
          return (
            <Popconfirm
              title="取消这条消息？"
              description="取消后不会发送，也不会被重试。"
              okText="取消发送"
              cancelText="保留"
              okButtonProps={{ danger: true }}
              onConfirm={() => cancelMutation.mutate(item.id)}
            >
              <button type="button" className="wb-link" style={{ color: '#c94141' }}>
                取消
              </button>
            </Popconfirm>
          );
        }
        if (item.status === 'failed') {
          return (
            <button type="button" className="wb-link" onClick={() => retryMutation.mutate(item.id)} disabled={retryMutation.isPending}>
              重试
            </button>
          );
        }
        return <span className="wb-muted">—</span>;
      },
    },
  ];

  return (
    <>
      <PageHeader
        title="发送队列"
        description="所有外发消息都会先进入队列，由风控策略决定立即发送、延迟还是拦截；这里保留每条消息的最终状态与原因。"
        actions={
          <Button type="primary" icon={<PictureOutlined />} onClick={() => setMediaOpen(true)}>
            发送图片/文件
          </Button>
        }
      />
      <div className="wb-stack">
        <div className="wb-card wb-card-pad" style={{ paddingBottom: 14 }}>
          <Segmented<FilterKey>
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: `全部 ${total}` },
              { value: 'pending', label: `排队中 ${counts ? counts.pending + counts.sending : 0}` },
              { value: 'sent', label: `已发送 ${counts?.sent ?? 0}` },
              { value: 'failed', label: `失败 ${counts?.failed ?? 0}` },
              { value: 'blocked', label: `已拦截 ${counts?.blocked ?? 0}` },
              { value: 'expired', label: `已过期 ${counts?.expired ?? 0}` },
              { value: 'cancelled', label: `已取消 ${counts?.cancelled ?? 0}` },
            ]}
            style={{ maxWidth: '100%', overflowX: 'auto' }}
          />
        </div>

        {query.isLoading ? (
          <LoadingBlock rows={6} />
        ) : query.error ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : total === 0 ? (
          <div className="wb-card">
            <EmptyState
              icon={<SendOutlined />}
              title="还没有发送记录"
              description="自动回复、Bot API 或控制台发出的消息都会先在这里排队并接受限流检查。"
            />
          </div>
        ) : (
          <div className="wb-card" style={{ padding: '6px 6px 2px' }}>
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
      <Modal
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
          <Segmented<'image' | 'file' | 'voice' | 'video'>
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
          <Input
            value={mediaTarget}
            onChange={(event) => setMediaTarget(event.target.value)}
            placeholder="目标会话 ID（wxid_… 或群 ID）"
            disabled={mediaSendMutation.isPending}
          />
          <input
            key={`${mediaKind}-${mediaOpen ? 'open' : 'closed'}`}
            type="file"
            accept={mediaKind === 'image' ? '.jpg,.jpeg,.png,.gif,.webp' : mediaKind === 'voice' ? '.silk,.amr,.mp3,.wav,.m4a,.ogg' : mediaKind === 'video' ? '.mp4' : undefined}
            onChange={(event) => setMediaFile(event.target.files?.[0] ?? null)}
            disabled={mediaSendMutation.isPending}
            aria-label={mediaKind === 'image' ? '选择图片' : mediaKind === 'voice' ? '选择语音' : mediaKind === 'video' ? '选择视频' : '选择文件'}
            style={{ fontSize: 13 }}
          />
          <div className="wb-muted" style={{ fontSize: 12 }}>
            {mediaKind === 'image'
              ? '图片仅支持 jpg/jpeg/png/gif/webp；默认单文件上限 25 MiB。'
              : mediaKind === 'voice'
                ? '语音仅支持 silk/amr/mp3/wav/m4a/ogg；默认单文件上限 25 MiB。'
                : mediaKind === 'video'
                  ? '视频仅支持 mp4；默认单文件上限 25 MiB。'
                  : '文件不能是 exe/bat/sh/js/py/app/dmg/apk/jar 等可执行或脚本类型；默认单文件上限 25 MiB。'}
            文件会上传到核心私有媒体目录，经 outbox 与发送 Governor 校验后发送。
          </div>
          <Input
            value={mediaCaption}
            onChange={(event) => setMediaCaption(event.target.value)}
            placeholder="说明（可选；会作为独立文本消息经 outbox 与 Governor 发送）"
            disabled={mediaSendMutation.isPending}
          />
          {mediaFile ? (
            <span className="wb-muted" style={{ fontSize: 12 }}>
              已选择：{mediaFile.name} · {Math.max(1, Math.round(mediaFile.size / 1024))} KB
            </span>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
