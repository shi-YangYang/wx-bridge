import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { App } from 'antd';
import {
  BellOutlined, CameraOutlined, CheckOutlined, DeleteOutlined, DownloadOutlined, EditOutlined, LikeFilled, LikeOutlined,
  LinkOutlined, PictureOutlined, PlusOutlined, PushpinOutlined, QrcodeOutlined, ReloadOutlined, SearchOutlined,
  SendOutlined, SettingOutlined, StarFilled, StarOutlined, TeamOutlined, UserAddOutlined, VideoCameraOutlined,
} from '@ant-design/icons';
import { api, errorMessage, responseErrorMessage } from '@/lib/api';
import { formatDateTime, formatShort, friendRequestStatus, friendRequestStatusMeta, linkHost, safeHttpUrl, truncate } from '@/lib/format';
import { useAppState } from '@/state/AppState';
import { EntityAvatar, ErrorState, LoadingBlock, NoAccountState } from '@/components/ui';
import { WriteOutcomeAlert, WriteOutcomeAlerts } from '@/components/WriteOutcomeAlert';
import { useImagePreview } from '@/components/ImagePreview';
import { VideoPlayer } from '@/components/VideoPlayer';
import { WeChatEmojiText } from '@/components/WeChatEmoji';
import { BeAlert, BeButton, BeFileInput, BeBadge, BeCheckbox, BeEmpty, BeInput, BeTextArea, BeModal, BePopconfirm, BeSegmented, BeSelect, BeSpin, BeSwitch, BeTag, BeTooltip } from '@/components/beui';
import { useWriteGuard, type UnknownWriteNotice } from '@/lib/hooks/use-write-guard';

export type SocialSection = 'requests' | 'contacts' | 'moments' | 'groups';
type JsonRecord = Record<string, any>;

const err = (e: unknown) => errorMessage(e);
const uniqId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

function asFileDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

async function uploadMedia(file: File, kind: 'image' | 'video'): Promise<string> {
  const contentBase64 = await asFileDataUrl(file);
  const res = await api<{ media: { mediaPath: string } }>('/api/media', {
    method: 'POST',
    body: { fileName: file.name, kind, contentBase64 },
  });
  return res.media.mediaPath;
}

function timestampOf(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 10_000_000_000 ? n * 1000 : n;
}

function formatSocialTime(value: unknown): string {
  const ms = timestampOf(value);
  if (!ms) return '';
  return ms > Date.now() - 36 * 3600_000 ? formatShort(ms) : formatDateTime(ms);
}

function personName(value: any): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '微信用户';
  return value.nickname || value.displayName || value.remark || value.authorName || value.username || value.wxid || '微信用户';
}

function contactRegionText(region: any): string {
  if (!region) return '';
  if (typeof region === 'string') return region;
  if (typeof region !== 'object') return '';
  return [region.country, region.province, region.city].filter(Boolean).join(' · ');
}

function contactLabelIds(contact: JsonRecord): number[] {
  if (!Array.isArray(contact.labels)) return [];
  return contact.labels
    .map((label: any) => typeof label === 'object' && label ? Number(label.id) : Number(label))
    .filter((id: number) => Number.isFinite(id));
}

function contactLabelNames(contact: JsonRecord, labels: JsonRecord[]): string[] {
  if (!Array.isArray(contact.labels)) return [];
  return contact.labels.map((label: any) => {
    if (label && typeof label === 'object') return String(label.name || label.id || '');
    const found = labels.find((item) => Number(item.id) === Number(label));
    return String(found?.name || label || '');
  }).filter(Boolean);
}

function contactDisplayName(contact: JsonRecord): string {
  return String(contact.remark || contact.displayName || contact.nickname || '').trim() || '微信联系人';
}

function groupDisplayName(group: JsonRecord): string {
  const raw = String(group.displayName || group.name || '').trim();
  if (!raw || raw.endsWith('@chatroom')) return '未命名群聊';
  return raw;
}

/** 轻量联系人备注目录（与联系人/朋友圈缓存共享），用于所有人物名称优先显示备注。 */
function useContactRemarkLookup(accountId: string): Map<string, string> {
  const query = useQuery({
    queryKey: ['social', accountId, 'contacts', ''],
    queryFn: () => api<JsonRecord>(`/api/contacts?accountId=${encodeURIComponent(accountId)}&limit=100`),
    staleTime: 60_000,
  });
  return useMemo(() => {
    const lookup = new Map<string, string>();
    for (const contact of query.data?.items ?? []) {
      const remark = String(contact.remark ?? '').trim();
      if (!remark) continue;
      for (const key of [contact.id, contact.username, contact.alias]) {
        const value = String(key ?? '').trim();
        if (value) lookup.set(value, remark);
      }
    }
    return lookup;
  }, [query.data]);
}

interface PromptState {
  requestId: string;
  scope: string;
  title: string;
  label: string;
  initial?: string;
  placeholder?: string;
  multiline?: boolean;
  okText?: string;
  onOk: (value: string) => Promise<boolean | void> | boolean | void;
}

function PromptModal({
  state,
  onClose,
  notice,
  error,
  onRefresh,
  onVerify,
}: {
  state: PromptState | null;
  onClose: (requestId?: string) => void;
  notice?: UnknownWriteNotice | null;
  error?: string | null;
  onRefresh?: () => void;
  onVerify?: () => void;
}) {
  if (!state) return null;
  return (
    <PromptModalDialog
      key={state.requestId}
      state={state}
      onClose={onClose}
      notice={notice ?? null}
      error={error ?? null}
      onRefresh={onRefresh}
      onVerify={onVerify}
    />
  );
}

function PromptModalDialog({
  state,
  onClose,
  notice,
  error,
  onRefresh,
  onVerify,
}: {
  state: PromptState;
  onClose: (requestId?: string) => void;
  notice: UnknownWriteNotice | null;
  error: string | null;
  onRefresh?: () => void;
  onVerify?: () => void;
}) {
  const [value, setValue] = useState(state.initial ?? '');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy || notice) return;
    setBusy(true);
    try {
      const result = await state.onOk(value);
      if (result !== false) onClose(state.requestId);
    } catch {
      // 提交方负责展示错误；失败时保留输入，允许用户修改后重试
    } finally { setBusy(false); }
  };
  const close = () => {
    if (!busy) onClose(state.requestId);
  };
  return (
    <BeModal open title={state.title} okText={state.okText ?? '确定'} cancelText="取消" confirmLoading={busy}
      okButtonProps={{ disabled: Boolean(notice) }}
      closable={!busy} maskClosable={!busy} keyboard={!busy}
      cancelButtonProps={{ disabled: busy }}
      onOk={() => void submit()} onCancel={close} destroyOnHidden width={480}>
      {notice && onRefresh && onVerify ? (
        <WriteOutcomeAlert notice={notice} onRefresh={onRefresh} onVerify={onVerify} />
      ) : null}
      {error ? <BeAlert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      <div className="wb-form-field" style={{ marginTop: 12 }}>
        <label>{state.label}</label>
        {state.multiline
          ? <BeTextArea autoFocus value={value} disabled={busy || Boolean(notice)} onChange={(e) => setValue(e.target.value)} placeholder={state.placeholder} rows={5} maxLength={4000} />
          : <BeInput autoFocus value={value} disabled={busy || Boolean(notice)} onChange={(e) => setValue(e.target.value)} placeholder={state.placeholder} onPressEnter={() => void submit()} maxLength={500} />}
      </div>
    </BeModal>
  );
}

export function SocialPage({ section }: { section: SocialSection }) {
  const { selectedId } = useAppState();
  if (!selectedId) return <NoAccountState />;
  return <SocialContent key={selectedId} accountId={selectedId} section={section} />;
}

function SocialContent({ accountId, section }: { accountId: string; section: SocialSection }) {
  const { accounts, selectedId } = useAppState();
  const account = accounts.find((item) => item.id === selectedId);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const capabilitiesQuery = useQuery({
    queryKey: ['social', accountId, 'capabilities'],
    queryFn: () => api<{ capabilities: JsonRecord }>(`/api/social/capabilities?accountId=${encodeURIComponent(accountId)}`),
  });
  const caps = capabilitiesQuery.data?.capabilities;
  if (capabilitiesQuery.isLoading) return <LoadingBlock rows={4} />;
  if (capabilitiesQuery.isError) return <ErrorState error={capabilitiesQuery.error} onRetry={() => void capabilitiesQuery.refetch()} />;
  const adapterSupported = caps?.adapter === 'native-api';
  const connected = caps?.connected === true;
  const sectionEnabled = section === 'requests'
    ? Boolean(caps?.friendRequests)
    : section === 'contacts'
      ? Boolean(caps?.contacts)
      : section === 'moments'
        ? Boolean(caps?.moments)
        : Boolean(caps?.groups);
  const authorId = section === 'moments' ? (searchParams.get('author') ?? '').trim() : '';
  const authorNameHint = authorId && typeof (location.state as { authorName?: unknown } | null)?.authorName === 'string'
    ? String((location.state as { authorName?: unknown } | null)?.authorName)
    : '';
  const clearAuthor = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('author');
    setSearchParams(next, { replace: true });
  };
  return (
    <div className="wb-social-page">
      {!adapterSupported ? <div className="wb-state"><BeEmpty description="当前账号适配器不支持该功能（仅 Native Worker）" /></div> : !connected ? (
        <div className="wb-state"><BeEmpty description="账号当前离线，请先扫码登录" /></div>
      ) : !sectionEnabled ? <div className="wb-state"><BeEmpty description="当前微信内核暂不支持该功能" /></div> : (
        <>
          {section === 'requests' && <FriendRequestsTab accountId={accountId} remoteReject={caps?.friendRequestRemoteReject === true} />}
          {section === 'contacts' && (
            <ContactsTab
              accountId={accountId}
              onViewMoments={caps?.moments ? (contact) => navigate(`/social/moments?author=${encodeURIComponent(String(contact.id))}`, { state: { authorName: contactDisplayName(contact) } }) : undefined}
            />
          )}
          {section === 'moments' && (
            <MomentsTab
              accountId={accountId}
              accountWxid={account?.wxid ?? ''}
              authorId={authorId}
              authorNameHint={authorNameHint}
              onClearAuthor={clearAuthor}
            />
          )}
          {section === 'groups' && <GroupsTab accountId={accountId} />}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 新的朋友
function FriendRequestsTab({ accountId, remoteReject }: { accountId: string; remoteReject: boolean }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const write = useWriteGuard();
  const remarkLookup = useContactRemarkLookup(accountId);
  const [direction, setDirection] = useState('all');
  const [onlyPending, setOnlyPending] = useState(false);
  const [query, setQuery] = useState('');
  const [accepting, setAccepting] = useState<JsonRecord | null>(null);
  const [privacy, setPrivacy] = useState({ chatsOnly: false, hideMyPosts: false, hideTheirPosts: false });
  const [addOpen, setAddOpen] = useState(false);
  const [discover, setDiscover] = useState('');
  const [searchResults, setSearchResults] = useState<JsonRecord[] | null>(null);
  const [sendTarget, setSendTarget] = useState<JsonRecord | null>(null);
  const [sendMessage, setSendMessage] = useState('');
  const [sendPrivacy, setSendPrivacy] = useState({ chatsOnly: false, hideMyPosts: false, hideTheirPosts: false });
  const [searching, setSearching] = useState(false);
  const searchSeqRef = useRef(0);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  const refreshAsync = async () => {
    await queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  };
  const refreshUnknown = async (scope: string) => {
    try {
      await write.refresh(scope, refreshAsync);
    } catch (e) {
      toast.error(err(e));
    }
  };
  const listQuery = useQuery({
    queryKey: ['social', accountId, 'friend-requests', direction, query],
    queryFn: () => api<JsonRecord>(`/api/friend-requests?accountId=${encodeURIComponent(accountId)}&limit=100${direction !== 'all' ? `&direction=${direction}` : ''}${query.trim() ? `&search=${encodeURIComponent(query.trim())}` : ''}`),
    refetchInterval: 30_000,
  });
  const requestScope = (action: string, itemId: unknown) => `friend-${action}:${accountId}:${String(itemId)}`;
  const reportWriteFailure = (result: { error: string; unknown: boolean }) => {
    if (result.unknown) toast.warning('上次操作结果未知，请先刷新并核对远端状态');
    else toast.error(result.error);
  };
  const acceptItem = async () => {
    if (!accepting) return;
    const item = accepting;
    const scope = requestScope('accept', item.id);
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ id: item.id, expectedVersion: item.version, ...privacy }),
      (key) => api(`/api/friend-requests/${encodeURIComponent(item.id)}/accept`, {
        method: 'POST',
        body: { accountId, expectedVersion: item.version, ...privacy, idempotencyKey: key },
      }),
    );
    if (result.ok) {
      toast.success('已同意申请');
      setAccepting(null);
      refresh();
    } else reportWriteFailure(result);
  };
  const rejectItem = async (item: JsonRecord) => {
    const scope = requestScope('reject', item.id);
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ id: item.id, expectedVersion: item.version }),
      (key) => api(`/api/friend-requests/${encodeURIComponent(item.id)}/reject`, {
        method: 'POST',
        body: { accountId, expectedVersion: item.version, idempotencyKey: key },
      }),
    );
    if (result.ok) {
      const res = result.value as JsonRecord;
      if (remoteReject && res?.remoteRejected === true) toast.success('已向微信提交拒绝，并清理本地申请');
      else toast.success('已拒绝并隐藏该申请（不会向对方发送通知）');
      refresh();
    } else reportWriteFailure(result);
  };
  const cancelItem = async (item: JsonRecord) => {
    const scope = requestScope('cancel', item.id);
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ id: item.id, expectedVersion: item.version }),
      (key) => api(`/api/friend-requests/${encodeURIComponent(item.id)}/cancel`, {
        method: 'POST',
        body: { accountId, expectedVersion: item.version, idempotencyKey: key },
      }),
    );
    if (result.ok) {
      toast.success('已取消跟踪这条申请（不会撤回已发出的申请）');
      refresh();
    } else reportWriteFailure(result);
  };
  const sendScope = sendTarget?.recipientRef ? requestScope('send', sendTarget.recipientRef) : '';
  const sendNotice = write.unknownFor(sendScope);
  const sendError = write.errorFor(sendScope);
  const sendBusy = write.isPending(sendScope);
  const sendRequest = async () => {
    if (!sendTarget?.recipientRef) return;
    const recipientRef = String(sendTarget.recipientRef);
    const message = sendMessage.trim();
    if (!message) return;
    const scope = requestScope('send', recipientRef);
    if (sendBusy) return;
    const result = await write.run(
      scope,
      JSON.stringify({ recipientRef, message, ...sendPrivacy }),
      (key) => api('/api/friend-requests/send', {
        method: 'POST',
        body: { accountId, recipientRef, message, ...sendPrivacy, idempotencyKey: key },
      }),
    );
    if (result.ok) {
      toast.success('申请已发送');
      setSendTarget(null);
      setSendMessage('');
      refresh();
    } else reportWriteFailure(result);
  };
  const runSearch = async () => {
    const keyword = discover.trim();
    if (!keyword) return;
    const seq = searchSeqRef.current + 1;
    searchSeqRef.current = seq;
    setSearching(true);
    try {
      const res = await api<{ items?: JsonRecord[] }>('/api/contacts/search', { method: 'POST', body: { accountId, query: keyword } });
      if (seq !== searchSeqRef.current) return;
      setSearchResults(res.items ?? []);
    } catch (e) {
      if (seq === searchSeqRef.current) toast.error(err(e));
    } finally {
      if (seq === searchSeqRef.current) setSearching(false);
    }
  };
  const openAdd = () => {
    searchSeqRef.current += 1;
    setSearching(false);
    setDiscover('');
    setSearchResults(null);
    setAddOpen(true);
  };
  const closeAdd = () => {
    searchSeqRef.current += 1;
    setSearching(false);
    setAddOpen(false);
  };
  const openSend = (item: JsonRecord) => {
    setSendTarget(item);
    setSendMessage('');
    setSendPrivacy({ chatsOnly: false, hideMyPosts: false, hideTheirPosts: false });
    const scope = requestScope('send', item.recipientRef);
    if (scope && !write.unknownFor(scope)) write.clearError(scope);
    setAddOpen(false);
  };
  const items: JsonRecord[] = listQuery.data?.items ?? [];
  const ordered = [...items]
    .filter((item) => !onlyPending || friendRequestStatus(item) === 'pending')
    .sort((a, b) => Number(Boolean(b.actionable)) - Number(Boolean(a.actionable)) || timestampOf(b.updatedAt) - timestampOf(a.updatedAt));
  const pendingCount = items.filter((item) => friendRequestStatus(item) === 'pending').length;
  const hasFilter = Boolean(query.trim()) || onlyPending || direction !== 'all';
  const requestName = (item: JsonRecord) => remarkLookup.get(String(item.peerId || item.id || '')) || item.displayName || '微信用户';
  const acceptScope = accepting ? requestScope('accept', accepting.id) : '';
  const acceptNotice = write.unknownFor(acceptScope);
  const acceptError = write.errorFor(acceptScope);
  const acceptBusy = write.isPending(acceptScope);
  return (
    <div className="wb-social-body">
      <WriteOutcomeAlerts
        className="wb-social-write-alerts"
        notices={write.unknownList}
        onRefresh={(scope) => void refreshUnknown(scope)}
        onVerify={(scope) => write.verify(scope)}
      />
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <BeInput allowClear className="wb-social-search" prefix={<SearchOutlined />} placeholder="搜索名字或验证消息" value={query} onChange={(e) => setQuery(e.target.value)} style={{ width: 260 }} />
          <BeSegmented
            value={direction}
            onChange={(value) => setDirection(String(value))}
            options={[{ value: 'all', label: '全部' }, { value: 'incoming', label: '收到的' }, { value: 'outgoing', label: '发出的' }]}
          />
          <BeCheckbox checked={onlyPending} onChange={(e) => setOnlyPending(e.target.checked)}>仅申请中</BeCheckbox>
        </div>
        <div className="wb-social-toolbar-right">
          {pendingCount > 0
            ? <span className="wb-request-pending-pill"><i />{pendingCount} 条申请中</span>
            : <span className="wb-social-count">{hasFilter ? `找到 ${ordered.length} 条` : `共 ${items.length} 条`}</span>}
          <BeButton type="primary" icon={<UserAddOutlined />} onClick={openAdd}>添加好友</BeButton>
        </div>
      </div>
      {listQuery.isLoading ? <div className="wb-center-pad"><BeSpin /></div> : listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} /> : ordered.length === 0 ? (
        <div className="wb-social-empty-state">
          <span className="wb-empty-icon"><UserAddOutlined /></span>
          <strong>{hasFilter ? '没有符合条件的记录' : '暂无新的朋友'}</strong>
          <span>{hasFilter ? '换一个关键词，或清除筛选条件再试。' : '可以搜索微信号或手机号，主动添加朋友。'}</span>
          {!hasFilter ? <BeButton type="primary" icon={<UserAddOutlined />} onClick={openAdd}>添加好友</BeButton> : null}
        </div>
      ) : (
        <div className="wb-social-list">
          {ordered.map((item) => {
            const incoming = item.direction === 'incoming';
            const message = String(item.message || '').trim();
            const statusMeta = friendRequestStatusMeta(item);
            const acceptRowScope = requestScope('accept', item.id);
            const rejectRowScope = requestScope('reject', item.id);
            const cancelRowScope = requestScope('cancel', item.id);
            return (
              <div className={`wb-social-row wb-request-row${item.actionable ? ' is-actionable' : ''}`} key={item.id}>
                <EntityAvatar name={requestName(item)} seed={String(item.peerId || item.id)} size={44} accountId={accountId} kind="contact" target={item.peerId || ''} />
                <div className="wb-social-row-main">
                  <div className="wb-social-row-title">
                    <span className="wb-request-name">{requestName(item)}</span>
                    <BeTag bordered={false} className={`wb-request-direction ${incoming ? 'in' : 'out'}`}>{incoming ? '收到' : '发出'}</BeTag>
                    <BeTag bordered={false} color={statusMeta.color}>{statusMeta.label}</BeTag>
                  </div>
                  {message
                    ? <div className="wb-request-message"><WeChatEmojiText text={message} /></div>
                    : <div className="wb-request-message is-empty">没有附言</div>}
                  <div className="wb-request-meta">{formatSocialTime(item.updatedAt)}</div>
                </div>
                <div className="wb-social-row-actions">
                  {incoming && item.actionable ? <BeButton type="primary" size="small" disabled={Boolean(write.unknownFor(acceptRowScope))} onClick={() => { if (!write.unknownFor(acceptRowScope)) write.clearError(acceptRowScope); setAccepting(item); setPrivacy({ chatsOnly: false, hideMyPosts: false, hideTheirPosts: false }); }}>同意</BeButton> : null}
                  {incoming && item.actionable ? (
                    <BePopconfirm title={remoteReject ? '拒绝这条申请？' : '拒绝这条申请？'} description={remoteReject ? '将在微信端拒绝这条申请，成功后从本地列表移除。' : '当前内核不支持远端拒绝，只会清除并隐藏本地申请。'} okText={remoteReject ? '拒绝' : '本地拒绝'} cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void rejectItem(item)}>
                      <BeButton size="small" className="wb-request-reject" loading={write.isPending(rejectRowScope)} disabled={Boolean(write.unknownFor(rejectRowScope))}>拒绝</BeButton>
                    </BePopconfirm>
                  ) : null}
                  {!incoming && item.actionable ? (
                    <BePopconfirm title="取消跟踪这条申请？" description="只清理本地记录，不会撤回微信端已发出的申请。" okText="取消跟踪" cancelText="保留" onConfirm={() => void cancelItem(item)}>
                      <BeButton size="small" loading={write.isPending(cancelRowScope)} disabled={Boolean(write.unknownFor(cancelRowScope))}>取消</BeButton>
                    </BePopconfirm>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <BeModal open={addOpen} title="添加好友" footer={null} onCancel={closeAdd} destroyOnHidden width={520}>
        <div className="wb-add-friend-intro">输入对方的微信号或绑定手机号，查找后即可发送申请。</div>
        <div className="wb-add-friend-search">
          <BeInput autoFocus allowClear prefix={<UserAddOutlined />} placeholder="微信号或手机号" value={discover} onChange={(e) => { setDiscover(e.target.value); searchSeqRef.current += 1; setSearching(false); setSearchResults(null); }} onPressEnter={() => void runSearch()} />
          <BeButton type="primary" icon={<SearchOutlined />} loading={searching} onClick={() => void runSearch()}>查找</BeButton>
        </div>
        {searchResults === null ? (
          <div className="wb-add-friend-hint"><SearchOutlined /><span>支持精确搜索微信号或绑定手机号；结果以微信返回为准。</span></div>
        ) : searchResults.length === 0 ? (
          <div className="wb-add-friend-empty"><BeEmpty description="没有找到可以添加的用户" /></div>
        ) : (
          <div className="wb-add-friend-results">
            <div className="wb-add-friend-result-head">找到 {searchResults.length} 位用户</div>
            {searchResults.map((item, index) => (
              <div className="wb-add-friend-result" key={item.recipientRef || item.id || index}>
                <EntityAvatar name={personName(item)} seed={String(item.username || item.recipientRef || index)} size={38} accountId={accountId} kind="contact" target={item.username || item.recipientRef || ''} />
                <div className="wb-social-row-main">
                  <div className="wb-social-row-title">{personName(item)}</div>
                  <div className="wb-social-row-sub">{contactRegionText(item.region) || item.username || '微信用户'}</div>
                </div>
                <BeButton type="primary" size="small" icon={<UserAddOutlined />} disabled={!item.recipientRef} onClick={() => openSend(item)}>发送申请</BeButton>
              </div>
            ))}
          </div>
        )}
      </BeModal>
      <BeModal open={Boolean(accepting)} title="同意申请" okText="确认同意" cancelText="取消" confirmLoading={acceptBusy}
        okButtonProps={{ disabled: Boolean(acceptNotice) }}
        cancelButtonProps={{ disabled: acceptBusy }}
        closable={!acceptBusy} maskClosable={!acceptBusy} keyboard={!acceptBusy}
        onCancel={() => { if (!acceptBusy) setAccepting(null); }} onOk={() => void acceptItem()} destroyOnHidden width={460}>
        {acceptNotice ? (
          <WriteOutcomeAlert
            notice={acceptNotice}
            onRefresh={() => void refreshUnknown(acceptScope)}
            onVerify={() => write.verify(acceptScope)}
          />
        ) : null}
        {acceptError ? <BeAlert type="error" showIcon message={acceptError} style={{ marginBottom: 12 }} /> : null}
        <div className="wb-social-note">同意“{accepting ? requestName(accepting) : '微信用户'}”的申请。可设置关系隐私：</div>
        <div className="wb-social-switch-list">
          <label><span>仅聊天（对方看不到朋友圈）</span><BeSwitch disabled={acceptBusy || Boolean(acceptNotice)} checked={privacy.chatsOnly} onChange={(v) => setPrivacy((p) => ({ ...p, chatsOnly: v }))} /></label>
          <label><span>不让对方看我的朋友圈</span><BeSwitch disabled={acceptBusy || Boolean(acceptNotice)} checked={privacy.hideMyPosts} onChange={(v) => setPrivacy((p) => ({ ...p, hideMyPosts: v }))} /></label>
          <label><span>不看对方的朋友圈</span><BeSwitch disabled={acceptBusy || Boolean(acceptNotice)} checked={privacy.hideTheirPosts} onChange={(v) => setPrivacy((p) => ({ ...p, hideTheirPosts: v }))} /></label>
        </div>
      </BeModal>
      <BeModal open={Boolean(sendTarget)} title="发送申请" okText="发送申请" cancelText="取消" confirmLoading={sendBusy}
        okButtonProps={{ disabled: !sendMessage.trim() || Boolean(sendNotice) }}
        cancelButtonProps={{ disabled: sendBusy }}
        closable={!sendBusy} maskClosable={!sendBusy} keyboard={!sendBusy}
        onCancel={() => {
          if (sendBusy) return;
          setSendTarget(null);
        }}
        onOk={() => void sendRequest()} destroyOnHidden width={480}>
        {sendNotice ? (
          <WriteOutcomeAlert
            notice={sendNotice}
            onRefresh={() => void refreshUnknown(sendScope)}
            onVerify={() => write.verify(sendScope)}
          />
        ) : null}
        {sendError ? <BeAlert type="error" showIcon message={sendError} style={{ marginBottom: 12 }} /> : null}
        <div className="wb-social-note">向 {sendTarget ? remarkLookup.get(String(sendTarget.id || sendTarget.username || '')) || personName(sendTarget) : '好友'} 发送申请</div>
        <div className="wb-form-field" style={{ margin: '12px 0' }}>
          <label>验证消息</label>
          <BeTextArea value={sendMessage} disabled={sendBusy || Boolean(sendNotice)} onChange={(e) => setSendMessage(e.target.value)} rows={3} maxLength={200} placeholder="介绍一下自己" />
        </div>
        <div className="wb-social-switch-list">
          <label><span>仅聊天</span><BeSwitch disabled={sendBusy || Boolean(sendNotice)} checked={sendPrivacy.chatsOnly} onChange={(v) => setSendPrivacy((p) => ({ ...p, chatsOnly: v }))} /></label>
          <label><span>不让对方看我的朋友圈</span><BeSwitch disabled={sendBusy || Boolean(sendNotice)} checked={sendPrivacy.hideMyPosts} onChange={(v) => setSendPrivacy((p) => ({ ...p, hideMyPosts: v }))} /></label>
          <label><span>不看对方的朋友圈</span><BeSwitch disabled={sendBusy || Boolean(sendNotice)} checked={sendPrivacy.hideTheirPosts} onChange={(v) => setSendPrivacy((p) => ({ ...p, hideTheirPosts: v }))} /></label>
        </div>
      </BeModal>
    </div>
  );
}

// ---------------------------------------------------------------- 联系人
function ContactsTab({ accountId, onViewMoments }: { accountId: string; onViewMoments?: (contact: JsonRecord) => void }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const write = useWriteGuard();
  const [search, setSearch] = useState('');
  const [starFilter, setStarFilter] = useState('all');
  const [labelFilter, setLabelFilter] = useState<number | undefined>(undefined);
  const [selectedId, setSelectedId] = useState('');
  const [editing, setEditing] = useState<JsonRecord | null>(null);
  const [remark, setRemark] = useState('');
  const [description, setDescription] = useState('');
  const [selectedLabels, setSelectedLabels] = useState<Array<string | number>>([]);
  const [starred, setStarred] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const [newTagName, setNewTagName] = useState('');
  const [tagEdit, setTagEdit] = useState<{ id: number; name: string } | null>(null);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  const refreshAsync = async () => {
    await queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  };
  const refreshUnknown = async (scope: string) => {
    try {
      await write.refresh(scope, refreshAsync);
    } catch (e) {
      toast.error(err(e));
    }
  };
  const reportWriteFailure = (result: { error: string; unknown: boolean }) => {
    if (result.unknown) toast.warning('上次操作结果未知，请先刷新并核对远端状态');
    else toast.error(result.error);
  };
  const contactScope = (action: string, id: unknown) => `contact-${action}:${accountId}:${String(id)}`;
  const saveContact = async () => {
    if (!editing) return;
    const contact = editing;
    const scope = contactScope('save', contact.id);
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ id: contact.id, remark, description, labels: selectedLabels, starred, blocked }),
      () => api(`/api/contacts/${encodeURIComponent(contact.id)}`, {
        method: 'PATCH',
        body: { accountId, remark, description, labels: selectedLabels, starred, blocked },
      }),
    );
    if (result.ok) {
      toast.success('联系人已更新');
      setEditing((current) => current && String(current.id) === String(contact.id) ? null : current);
      refresh();
    } else reportWriteFailure(result);
  };
  const removeContact = async (id: string) => {
    const scope = contactScope('remove', id);
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ id }),
      () => api(`/api/contacts/${encodeURIComponent(id)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }),
    );
    if (result.ok) {
      toast.success('联系人已删除');
      if (selectedId === String(id)) setSelectedId('');
      refresh();
    } else reportWriteFailure(result);
  };
  const syncContacts = async () => {
    const scope = `contact-sync:${accountId}`;
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ accountId }),
      () => api('/api/contacts/sync', { method: 'POST', body: { accountId } }),
    );
    if (result.ok) {
      toast.success('联系人已同步');
      refresh();
    } else reportWriteFailure(result);
  };
  const createLabel = async () => {
    const name = newTagName.trim();
    if (!name) return;
    const scope = `label-create:${accountId}`;
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ name }),
      () => api('/api/contact-labels', { method: 'POST', body: { accountId, name } }),
    );
    if (result.ok) {
      toast.success('标签已创建');
      setNewTagName('');
      refresh();
    } else reportWriteFailure(result);
  };
  const renameLabel = async () => {
    if (!tagEdit || !tagEdit.name.trim()) return;
    const target = tagEdit;
    const scope = `label-rename:${accountId}:${target.id}`;
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ id: target.id, name: target.name.trim() }),
      () => api(`/api/contact-labels/${target.id}`, { method: 'PATCH', body: { accountId, name: target.name.trim() } }),
    );
    if (result.ok) {
      toast.success('标签已重命名');
      setTagEdit((current) => current?.id === target.id ? null : current);
      refresh();
    } else reportWriteFailure(result);
  };
  const deleteLabel = async (id: number) => {
    const scope = `label-delete:${accountId}:${id}`;
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ id }),
      () => api(`/api/contact-labels/${id}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }),
    );
    if (result.ok) {
      toast.success('标签已删除');
      if (labelFilter === id) setLabelFilter(undefined);
      setTagEdit((current) => current?.id === id ? null : current);
      refresh();
    } else reportWriteFailure(result);
  };
  const refreshLabels = async () => {
    const scope = `label-refresh:${accountId}`;
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ accountId }),
      () => api('/api/contact-labels/refresh', { method: 'POST', body: { accountId } }),
    );
    if (result.ok) {
      toast.success('标签已同步');
      refresh();
    } else reportWriteFailure(result);
  };
  const listQuery = useQuery({
    queryKey: ['social', accountId, 'contacts', search],
    queryFn: () => api<JsonRecord>(`/api/contacts?accountId=${encodeURIComponent(accountId)}&limit=100${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''}`),
  });
  const labelsQuery = useQuery({
    queryKey: ['social', accountId, 'labels'],
    queryFn: () => api<JsonRecord>(`/api/contact-labels?accountId=${encodeURIComponent(accountId)}`),
  });
  const labels: JsonRecord[] = labelsQuery.data?.items ?? [];
  const items: JsonRecord[] = listQuery.data?.items ?? [];
  const labelUsage = new Map<number, number>();
  for (const contact of items) {
    for (const id of contactLabelIds(contact)) labelUsage.set(id, (labelUsage.get(id) || 0) + 1);
  }
  const filtered = items.filter((contact) => {
    if (starFilter === 'starred' && !contact.starred) return false;
    if (labelFilter !== undefined && !contactLabelIds(contact).includes(labelFilter)) return false;
    return true;
  });
  const selected = filtered.find((contact) => String(contact.id) === selectedId) ?? null;
  const editScope = editing ? contactScope('save', editing.id) : '';
  const editNotice = write.unknownFor(editScope);
  const editError = write.errorFor(editScope);
  const editBusy = write.isPending(editScope);
  const selectedRemoveScope = selected ? contactScope('remove', selected.id) : '';
  const syncScope = `contact-sync:${accountId}`;
  const createLabelScope = `label-create:${accountId}`;
  const createLabelNotice = write.unknownFor(createLabelScope);
  const createLabelError = write.errorFor(createLabelScope);
  const renameLabelScope = tagEdit ? `label-rename:${accountId}:${tagEdit.id}` : '';
  const labelNotices = write.unknownList.filter((notice) => notice.scope.startsWith('label-'));
  useEffect(() => {
    if (!window.matchMedia('(min-width: 861px)').matches) return;
    if (selectedId && !filtered.some((contact) => String(contact.id) === selectedId)) {
      setSelectedId(filtered[0] ? String(filtered[0].id) : '');
    } else if (!selectedId && filtered.length > 0) {
      setSelectedId(String(filtered[0].id));
    }
    // 仅在列表数据或筛选条件变化后修正选中项。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listQuery.data, starFilter, labelFilter]);
  const openEdit = (contact: JsonRecord) => {
    const scope = contactScope('save', contact.id);
    if (!write.unknownFor(scope)) write.clearError(scope);
    setEditing(contact);
    setRemark(contact.remark ?? '');
    setDescription(contact.description ?? '');
    setSelectedLabels(Array.isArray(contact.labels) ? contact.labels.map((l: any) => typeof l === 'object' ? l.id : l) : []);
    setStarred(Boolean(contact.starred));
    setBlocked(Boolean(contact.blocked));
  };
  const closeTagManager = () => {
    setTagManagerOpen(false);
    setTagEdit(null);
    setNewTagName('');
  };
  return (
    <div className="wb-social-body">
      <WriteOutcomeAlerts
        className="wb-social-write-alerts"
        notices={write.unknownList}
        onRefresh={(scope) => void refreshUnknown(scope)}
        onVerify={(scope) => write.verify(scope)}
      />
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <BeInput allowClear className="wb-social-search" prefix={<SearchOutlined />} placeholder="搜索联系人或备注" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 250 }} />
          <BeSegmented value={starFilter} onChange={(value) => setStarFilter(String(value))} options={[{ value: 'all', label: '全部' }, { value: 'starred', label: '星标' }]} />
          <BeSelect
            allowClear
            value={labelFilter}
            onChange={(value) => setLabelFilter(value === undefined || value === null ? undefined : Number(value))}
            placeholder="按标签筛选"
            style={{ width: 145 }}
            options={labels.map((label) => ({ value: Number(label.id), label: `${label.name}${labelUsage.get(Number(label.id)) ? ` · ${labelUsage.get(Number(label.id))}` : ''}` }))}
          />
          <span className="wb-social-count">{filtered.length === items.length ? `${items.length} 位联系人` : `${filtered.length} / ${items.length} 位`}</span>
        </div>
        <div className="wb-social-toolbar-right">
          <BeButton icon={<SettingOutlined />} onClick={() => { setTagEdit(null); setTagManagerOpen(true); }}>标签管理</BeButton>
          <BeButton icon={<ReloadOutlined />} loading={write.isPending(syncScope)} disabled={Boolean(write.unknownFor(syncScope))} onClick={() => void syncContacts()}>同步通讯录</BeButton>
        </div>
      </div>
      {listQuery.isLoading ? <div className="wb-center-pad"><BeSpin /></div> : listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} /> : (
        <div className={`wb-contact-workspace${selected ? ' has-detail' : ''}`}>
          <section className="wb-contact-list-panel" aria-label="联系人列表">
            <div className="wb-contact-list-head"><span>通讯录</span><span>{filtered.length}</span></div>
            {filtered.length === 0 ? (
              <div className="wb-contact-list-empty">
                <BeEmpty description={items.length === 0 ? '通讯录为空' : '没有符合条件的联系人'} />
                {items.length === 0 ? <BeButton size="small" icon={<ReloadOutlined />} loading={write.isPending(syncScope)} disabled={Boolean(write.unknownFor(syncScope))} onClick={() => void syncContacts()}>同步通讯录</BeButton> : null}
              </div>
            ) : (
              <div className="wb-contact-list">
                {filtered.map((item) => {
                  const active = selected && String(selected.id) === String(item.id);
                  const display = contactDisplayName(item);
                  return (
                    <BeButton type="text" key={item.id} className={`wb-contact-row${active ? ' active' : ''}`} onClick={() => setSelectedId(String(item.id))}>
                      <EntityAvatar name={contactDisplayName(item)} seed={item.id} size={38} accountId={accountId} kind="contact" target={item.id} />
                      <span className="wb-contact-row-main">
                        <span className="wb-contact-row-name">{display}</span>
                        <span className="wb-contact-row-sub">{item.signature || item.displayName || item.alias || '微信联系人'}</span>
                      </span>
                      <span className="wb-contact-row-flags">
                        {item.starred ? <StarFilled className="wb-contact-star" aria-label="星标" /> : null}
                        {item.blocked ? <span className="wb-contact-blocked">已拉黑</span> : null}
                      </span>
                    </BeButton>
                  );
                })}
              </div>
            )}
          </section>
          <aside className="wb-contact-detail-panel" aria-label="联系人资料">
            {selected ? (
              <div className="wb-contact-detail">
                <div className="wb-contact-card-head">
                  <EntityAvatar name={contactDisplayName(selected)} seed={selected.id} size={68} accountId={accountId} kind="contact" target={selected.id} />
                  <div className="wb-contact-card-title">
                    <h2>{contactDisplayName(selected)}</h2>
                    {selected.remark && selected.displayName ? <p className="wb-contact-alias">{selected.displayName}</p> : null}
                    <p>{selected.signature || '这个人很低调，还没有签名'}</p>
                  </div>
                </div>
                <div className="wb-contact-badges">
                  {selected.starred ? <span className="wb-profile-pill star"><StarFilled /> 星标朋友</span> : null}
                  {selected.blocked ? <span className="wb-profile-pill danger">已拉黑</span> : null}
                  {contactLabelNames(selected, labels).map((name) => <span className="wb-profile-pill" key={name}>{name}</span>)}
                  {!selected.starred && !selected.blocked && contactLabelNames(selected, labels).length === 0 ? <span className="wb-profile-pill quiet">未分组</span> : null}
                </div>
                <dl className="wb-contact-facts">
                  <div><dt>备注名</dt><dd>{selected.remark || '未设置'}</dd></div>
                  <div><dt>微信昵称</dt><dd>{selected.displayName || selected.nickname || '—'}</dd></div>
                  <div><dt>微信号</dt><dd>{selected.alias || (selected.username && !String(selected.username).startsWith('wxid_') ? selected.username : '') || '—'}</dd></div>
                  <div><dt>地区</dt><dd>{contactRegionText(selected.region) || '—'}</dd></div>
                  <div><dt>标签</dt><dd>{contactLabelNames(selected, labels).join('、') || '未设置标签'}</dd></div>
                  <div><dt>描述</dt><dd>{selected.description || '—'}</dd></div>
                </dl>
                <div className="wb-contact-detail-actions">
                  <BeButton type="primary" icon={<EditOutlined />} onClick={() => openEdit(selected)}>编辑资料</BeButton>
                  {onViewMoments ? <BeButton icon={<CameraOutlined />} onClick={() => onViewMoments(selected)}>朋友圈</BeButton> : null}
                  <BePopconfirm title="删除这个联系人？" description="将解除好友关系，聊天记录仍保留。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void removeContact(String(selected.id))}>
                    <BeButton danger loading={write.isPending(selectedRemoveScope)} disabled={Boolean(write.unknownFor(selectedRemoveScope))}>删除好友</BeButton>
                  </BePopconfirm>
                </div>
              </div>
            ) : (
              <div className="wb-contact-detail-empty"><TeamOutlined /><strong>选择一位联系人</strong><span>查看资料、标签与权限，或编辑备注。</span></div>
            )}
          </aside>
        </div>
      )}
      <BeModal open={tagManagerOpen} title="联系人标签" footer={null} onCancel={closeTagManager} destroyOnHidden width={500}>
        <WriteOutcomeAlerts
          notices={labelNotices}
          onRefresh={(scope) => void refreshUnknown(scope)}
          onVerify={(scope) => write.verify(scope)}
        />
        {createLabelError ? <BeAlert type="error" showIcon message={createLabelError} style={{ marginBottom: 12 }} /> : null}
        <div className="wb-tag-create">
          <BeInput allowClear value={newTagName} disabled={write.isPending(createLabelScope) || Boolean(createLabelNotice)} onChange={(e) => setNewTagName(e.target.value)} onPressEnter={() => void createLabel()} maxLength={36} placeholder="输入新标签名称" />
          <BeButton type="primary" icon={<PlusOutlined />} loading={write.isPending(createLabelScope)} disabled={!newTagName.trim() || Boolean(createLabelNotice)} onClick={() => void createLabel()}>新建标签</BeButton>
        </div>
        <div className="wb-tag-manager">
          {labels.length === 0 ? <BeEmpty description="还没有联系人标签" /> : labels.map((label) => {
            const id = Number(label.id);
            const editingTag = tagEdit?.id === id;
            return (
              <div className="wb-tag-manager-row" key={id}>
                {editingTag ? (
                  <BeInput autoFocus value={tagEdit?.name ?? ''} disabled={write.isPending(renameLabelScope) || Boolean(write.unknownFor(renameLabelScope))} onChange={(e) => setTagEdit((draft) => draft ? { ...draft, name: e.target.value } : draft)} onPressEnter={() => void renameLabel()} maxLength={28} />
                ) : (
                  <span className="wb-tag-manager-name"><strong>{label.name}</strong><small>{labelUsage.get(id) || 0} 位联系人</small></span>
                )}
                <div className="wb-tag-manager-actions">
                  {editingTag ? (
                    <>
                      <BeButton size="small" type="primary" loading={write.isPending(renameLabelScope)} disabled={!tagEdit?.name.trim() || Boolean(write.unknownFor(renameLabelScope))} onClick={() => void renameLabel()}>保存</BeButton>
                      <BeButton size="small" disabled={write.isPending(renameLabelScope)} onClick={() => setTagEdit(null)}>取消</BeButton>
                    </>
                  ) : (
                    <>
                      <BeTooltip title="重命名"><BeButton type="text" className="wb-icon-button" icon={<EditOutlined />} aria-label={`重命名标签 ${label.name}`} onClick={() => setTagEdit({ id, name: String(label.name) })} /></BeTooltip>
                      <BePopconfirm title={`删除标签“${label.name}”？`} description="标签会从所有联系人上移除。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void deleteLabel(id)}>
                        <BeButton type="text" className="wb-icon-button" danger loading={write.isPending(`label-delete:${accountId}:${id}`)} disabled={Boolean(write.unknownFor(`label-delete:${accountId}:${id}`))} icon={<DeleteOutlined />} aria-label={`删除标签 ${label.name}`} />
                      </BePopconfirm>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="wb-tag-manager-foot">
          <span>标签变更会同步到微信通讯录</span>
          <BeButton size="small" icon={<ReloadOutlined />} loading={write.isPending(`label-refresh:${accountId}`)} disabled={Boolean(write.unknownFor(`label-refresh:${accountId}`))} onClick={() => void refreshLabels()}>同步标签</BeButton>
        </div>
      </BeModal>
      <BeModal open={Boolean(editing)} title={`编辑联系人 · ${editing ? contactDisplayName(editing) : ''}`} okText="保存" cancelText="取消" confirmLoading={editBusy}
        okButtonProps={{ disabled: Boolean(editNotice) }}
        cancelButtonProps={{ disabled: editBusy }}
        closable={!editBusy} maskClosable={!editBusy} keyboard={!editBusy}
        onCancel={() => { if (!editBusy) setEditing(null); }} onOk={() => void saveContact()} destroyOnHidden width={500}>
        {editNotice ? (
          <WriteOutcomeAlert
            notice={editNotice}
            onRefresh={() => void refreshUnknown(editScope)}
            onVerify={() => write.verify(editScope)}
          />
        ) : null}
        {editError ? <BeAlert type="error" showIcon message={editError} style={{ marginBottom: 12 }} /> : null}
        <div className="wb-social-form-grid">
          <div className="wb-form-field"><label>备注名</label><BeInput value={remark} disabled={editBusy || Boolean(editNotice)} onChange={(e) => setRemark(e.target.value)} maxLength={200} placeholder="留空显示原昵称" /></div>
          <div className="wb-form-field"><label>描述</label><BeTextArea value={description} disabled={editBusy || Boolean(editNotice)} onChange={(e) => setDescription(e.target.value)} rows={3} maxLength={500} placeholder="仅自己可见的描述" /></div>
          <div className="wb-form-field"><label>标签</label><BeSelect mode="multiple" disabled={editBusy || Boolean(editNotice)} value={selectedLabels} onChange={setSelectedLabels} options={labels.map((l) => ({ value: l.id, label: l.name }))} placeholder="选择标签" allowClear /></div>
          <div className="wb-social-switch-list two-col">
            <label><span>星标朋友</span><BeSwitch disabled={editBusy || Boolean(editNotice)} checked={starred} onChange={setStarred} /></label>
            <label><span>加入黑名单</span><BeSwitch disabled={editBusy || Boolean(editNotice)} checked={blocked} onChange={setBlocked} /></label>
          </div>
        </div>
      </BeModal>
    </div>
  );
}

// ---------------------------------------------------------------- 朋友圈
function MomentMedia({
  momentId, accountId, media, index, single, onOpen,
}: {
  momentId: string;
  accountId: string;
  media: JsonRecord;
  index: number;
  single: boolean;
  onOpen: (url: string, media: JsonRecord) => void;
}) {
  const isVideo = String(media.kind || '').toLowerCase() === 'video';
  const mediaIndex = Number.isFinite(Number(media.index)) ? Number(media.index) : index;
  const sourceKey = `${momentId}:${mediaIndex}:${media.kind || ''}`;
  // full=false 表示原生只提供缩略图，直接请求 thumb 避免必然失败的 422/409。
  const hasFull = media.full !== false;
  const [stage, setStage] = useState<'full' | 'thumb' | 'waiting' | 'retry' | 'failed'>(hasFull ? 'full' : 'thumb');
  useEffect(() => { setStage(media.full === false ? 'thumb' : 'full'); }, [sourceKey, media.full]);
  useEffect(() => {
    if (stage !== 'waiting') return;
    const timer = window.setTimeout(() => setStage('retry'), 600);
    return () => window.clearTimeout(timer);
  }, [stage]);
  const baseUrl = `/api/moments/${encodeURIComponent(momentId)}/media/${mediaIndex}?accountId=${encodeURIComponent(accountId)}`;
  const useThumb = stage !== 'full';
  const url = `${baseUrl}${useThumb ? '&thumb=1' : ''}${stage === 'retry' ? '&retry=1' : ''}`;
  const fallback = (
    <div className={`wb-moment-media-fallback${single ? ' single' : ''}`} role="img" aria-label={isVideo ? '视频暂时无法显示' : '图片暂时无法显示'}>
      <PictureOutlined />
      <span>{isVideo ? '视频暂时无法播放' : '图片暂时无法显示'}</span>
    </div>
  );
  const handleImageError = () => {
    if (stage === 'full') { setStage('thumb'); return; }
    if (stage === 'thumb') { setStage('waiting'); return; }
    setStage('failed');
  };
  if (isVideo) {
    return (
      <VideoPlayer
        src={baseUrl}
        poster={`${baseUrl}&thumb=1`}
        className={single ? 'wb-moment-video-player single' : 'wb-moment-video-player'}
        ariaLabel="朋友圈视频"
        fallback={fallback}
      />
    );
  }
  if (stage === 'failed' || stage === 'waiting') return fallback;
  return (
    <BeButton
      type="text"
      className="wb-moment-media-button"
      title="查看大图"
      onClick={() => onOpen(url, media)}
    >
      <img
        src={url}
        alt=""
        loading="lazy"
        draggable={false}
        onError={handleImageError}
      />
    </BeButton>
  );
}

function MomentsTab({ accountId, accountWxid, authorId, authorNameHint, onClearAuthor }: {
  accountId: string;
  accountWxid: string;
  authorId: string;
  authorNameHint: string;
  onClearAuthor: () => void;
}) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const { openImage } = useImagePreview();
  const write = useWriteGuard();
  const [postOpen, setPostOpen] = useState(false);
  const [noticesOpen, setNoticesOpen] = useState(false);
  const [postText, setPostText] = useState('');
  const [postLink, setPostLink] = useState('');
  const [postArticle, setPostArticle] = useState('');
  const [postTitle, setPostTitle] = useState('');
  const [postVisibility, setPostVisibility] = useState('public');
  const [postAudience, setPostAudience] = useState<string[]>([]);
  const [postMentions, setPostMentions] = useState<string[]>([]);
  const [postImages, setPostImages] = useState<File[]>([]);
  const [postVideo, setPostVideo] = useState<File | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [publishUploadError, setPublishUploadError] = useState<string | null>(null);
  const [commenting, setCommenting] = useState<{ moment: JsonRecord; requestId: number } | null>(null);
  const [commentText, setCommentText] = useState('');
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const loadingMoreRef = useRef(false);
  const publishingRef = useRef(false);
  const commentRequestRef = useRef(0);
  const uploadedMediaRef = useRef<{ signature: string; images: string[]; video?: string }>({ signature: '', images: [] });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  const refreshAsync = async () => {
    await queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  };
  const refreshUnknown = async (scope: string) => {
    try {
      await write.refresh(scope, refreshAsync);
    } catch (e) {
      toast.error(err(e));
    }
  };
  const reportWriteFailure = (result: { error: string; unknown: boolean }) => {
    if (result.unknown) toast.warning('上次操作结果未知，请先刷新并核对远端状态');
    else toast.error(result.error);
  };
  const runMomentWrite = async (
    scope: string,
    signature: Record<string, unknown>,
    execute: () => Promise<unknown>,
    success: string,
  ) => {
    const result = await write.run(scope, JSON.stringify({ accountId, ...signature }), execute);
    if (result.ok) {
      toast.success(success);
      refresh();
    } else reportWriteFailure(result);
  };
  const contactsQuery = useQuery({
    queryKey: ['social', accountId, 'contacts', ''],
    queryFn: () => api<JsonRecord>(`/api/contacts?accountId=${encodeURIComponent(accountId)}&limit=100`),
    staleTime: 60_000,
  });
  const contactOptions = useMemo(() => (contactsQuery.data?.items ?? []).map((contact: JsonRecord) => ({
    value: String(contact.id),
    label: String(contact.remark || contact.displayName || contact.nickname || contact.id),
  })), [contactsQuery.data]);
  // 备注目录：朋友圈作者、评论、点赞、互动消息一律优先显示备注名，而不是真实昵称。
  const contactDirectory = useMemo(() => {
    const lookup = new Map<string, string>();
    for (const contact of contactsQuery.data?.items ?? []) {
      const remark = String(contact.remark ?? '').trim();
      if (!remark) continue;
      for (const key of [contact.id, contact.username, contact.alias]) {
        const value = String(key ?? '').trim();
        if (value) lookup.set(value, remark);
      }
    }
    return lookup;
  }, [contactsQuery.data]);
  const authorName = useMemo(() => {
    if (!authorId) return '';
    const contact = (contactsQuery.data?.items ?? []).find((item: JsonRecord) => String(item.id) === authorId);
    const resolved = contact ? String(contact.remark || contact.displayName || contact.nickname || '').trim() : '';
    return resolved || authorNameHint.trim() || '该好友';
  }, [authorId, authorNameHint, contactsQuery.data]);
  const displayPerson = (id: unknown, fallback?: unknown): string => {
    const key = String(id ?? '').trim();
    if (key && accountWxid && key === accountWxid) return '我';
    const remark = key ? contactDirectory.get(key) : '';
    if (remark) return remark;
    const fallbackName = String(fallback ?? '').trim();
    return fallbackName || key || '微信用户';
  };
  const statusQuery = useQuery({
    queryKey: ['social', accountId, 'moments-status'],
    queryFn: () => api<JsonRecord>(`/api/moments/status?accountId=${encodeURIComponent(accountId)}`),
    refetchInterval: 60_000,
  });
  const feedQuery = useInfiniteQuery({
    queryKey: ['social', accountId, 'moments', authorId],
    queryFn: ({ pageParam }) => api<JsonRecord>(`/api/moments?accountId=${encodeURIComponent(accountId)}&limit=12${authorId ? `&author=${encodeURIComponent(authorId)}` : ''}${pageParam ? `&before=${encodeURIComponent(String(pageParam))}` : ''}`),
    initialPageParam: '',
    getNextPageParam: (lastPage) => (typeof lastPage.next === 'string' && lastPage.next ? lastPage.next : undefined),
  });
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const node = loadMoreRef.current;
    if (!node || !feedQuery.hasNextPage) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && !feedQuery.isFetchingNextPage && !loadingMoreRef.current) {
        loadingMoreRef.current = true;
        void feedQuery.fetchNextPage().finally(() => { loadingMoreRef.current = false; });
      }
    }, { rootMargin: '320px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [feedQuery.hasNextPage, feedQuery.isFetchingNextPage, feedQuery.data?.pages.length, authorId]);
  const noticesQuery = useQuery({
    queryKey: ['social', accountId, 'moment-notices'],
    queryFn: () => api<JsonRecord>(`/api/moments/notices?accountId=${encodeURIComponent(accountId)}&limit=50`),
    enabled: noticesOpen,
  });
  const resetComposer = () => {
    setPostText(''); setPostLink(''); setPostArticle(''); setPostTitle('');
    setPostVisibility('public'); setPostAudience([]); setPostMentions([]);
    setPostImages([]); setPostVideo(null);
    setPublishUploadError(null);
    uploadedMediaRef.current = { signature: '', images: [] };
    write.clearError('moment-publish');
  };
  const publish = async () => {
    if (publishingRef.current || write.unknownFor('moment-publish')) {
      if (write.unknownFor('moment-publish')) toast.warning('发布结果未知，请先刷新并核对远端状态');
      return;
    }
    const text = postText.trim();
    const link = postLink.trim();
    const article = postArticle.trim();
    const title = postTitle.trim();
    const imagesInput = postImages.slice(0, 9);
    const videoInput = postVideo;
    const audience = [...postAudience];
    const mentions = [...postMentions];
    if (!text && imagesInput.length === 0 && !videoInput && !link && !article) {
      toast.warning('写点内容，或选择图片、视频、分享链接'); return;
    }
    if ((postVisibility === 'include' || postVisibility === 'exclude') && audience.length === 0) {
      toast.warning(postVisibility === 'include' ? '请选择可以看到这条动态的好友' : '请选择不可以看到这条动态的好友'); return;
    }
    const signature = JSON.stringify({
      text,
      link,
      article,
      title,
      visibility: postVisibility,
      audience,
      mentions,
      images: imagesInput.map((file) => `${file.name}:${file.size}:${file.lastModified}`),
      video: videoInput ? `${videoInput.name}:${videoInput.size}:${videoInput.lastModified}` : null,
    });
    publishingRef.current = true;
    setPublishing(true);
    setPublishUploadError(null);
    if (!write.unknownFor('moment-publish')) write.clearError('moment-publish');
    try {
      let uploaded = uploadedMediaRef.current.signature === signature
        ? uploadedMediaRef.current
        : { signature, images: [] as string[] };
      uploadedMediaRef.current = uploaded;
      const images: string[] = [];
      for (let index = 0; index < imagesInput.length; index += 1) {
        if (!uploaded.images[index]) uploaded.images[index] = await uploadMedia(imagesInput[index], 'image');
        images.push(uploaded.images[index]);
      }
      if (videoInput && !uploaded.video) uploaded.video = await uploadMedia(videoInput, 'video');
      const result = await write.run('moment-publish', signature, (key) => api('/api/moments', {
        method: 'POST',
        body: {
          accountId,
          text: text || undefined,
          link: link || undefined,
          article: article || undefined,
          title: title || undefined,
          images: images.length ? images : undefined,
          video: uploaded.video,
          onlyMe: postVisibility === 'private',
          visibleTo: postVisibility === 'include' ? audience : undefined,
          hiddenFrom: postVisibility === 'exclude' ? audience : undefined,
          mentions: mentions.slice(0, 10),
          idempotencyKey: key,
        },
      }));
      if (result.ok) {
        toast.success('朋友圈已发布');
        setPostOpen(false);
        resetComposer();
        refresh();
      } else reportWriteFailure(result);
    } catch (e) {
      const message = err(e);
      setPublishUploadError(message);
      toast.error(message);
    } finally {
      publishingRef.current = false;
      setPublishing(false);
    }
  };
  const commentScopeFor = (moment: JsonRecord | null) => (
    moment ? `moment-comment:${accountId}:${String(moment.id)}` : ''
  );
  const openComment = (moment: JsonRecord) => {
    const scope = commentScopeFor(moment);
    if (!write.unknownFor(scope)) write.clearError(scope);
    commentRequestRef.current += 1;
    setCommenting({ moment, requestId: commentRequestRef.current });
    setCommentText('');
  };
  const submitComment = async () => {
    if (!commenting || !commentText.trim()) return;
    const target = commenting;
    const text = commentText.trim();
    const scope = commentScopeFor(target.moment);
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ momentId: target.moment.id, text }),
      (key) => api(`/api/moments/${encodeURIComponent(String(target.moment.id))}/comments`, {
        method: 'POST',
        body: { accountId, text, idempotencyKey: key },
      }),
    );
    if (result.ok) {
      if (commentRequestRef.current === target.requestId) {
        setCommenting(null);
        setCommentText('');
      }
      toast.success('评论已发表');
      refresh();
    } else reportWriteFailure(result);
  };
  const markNoticesRead = async () => {
    const scope = `moment-notices-read:${accountId}`;
    if (write.isPending(scope)) return;
    const result = await write.run(
      scope,
      JSON.stringify({ accountId }),
      async () => {
        await api('/api/moments/notices/read', { method: 'POST', body: { accountId } });
        await api('/api/moments/read', { method: 'POST', body: { accountId } });
      },
    );
    if (result.ok) {
      toast.success('已全部标为已读');
      refresh();
      void noticesQuery.refetch();
    } else reportWriteFailure(result);
  };
  const feed: JsonRecord[] = useMemo(() => {
    const seen = new Set<string>();
    const items: JsonRecord[] = [];
    for (const page of feedQuery.data?.pages ?? []) {
      for (const item of Array.isArray(page.items) ? page.items as JsonRecord[] : []) {
        const id = String(item.id ?? '');
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        items.push(item);
      }
    }
    return items;
  }, [feedQuery.data]);
  const loadMoreMoments = () => {
    if (!feedQuery.hasNextPage || feedQuery.isFetchingNextPage || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    void feedQuery.fetchNextPage().finally(() => { loadingMoreRef.current = false; });
  };
  const unreadNotices = Number(statusQuery.data?.unreadNoticeCount ?? 0);
  const downloadMoment = async (id: string) => {
    try {
      const response = await fetch('/api/moments/download', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId, ids: [id] }),
      });
      if (!response.ok) throw new Error(await responseErrorMessage(response));
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = `moment-${id}.zip`; document.body.appendChild(link); link.click(); link.remove();
      URL.revokeObjectURL(url);
      toast.success('已开始下载');
    } catch (e) { toast.error(err(e)); }
  };
  const postScope = 'moment-publish';
  const postNotice = write.unknownFor(postScope);
  const postError = write.errorFor(postScope) ?? publishUploadError;
  const postBusy = publishing || write.isPending(postScope);
  const postLocked = postBusy || Boolean(postNotice);
  const commentScope = commenting ? commentScopeFor(commenting.moment) : '';
  const commentNotice = write.unknownFor(commentScope);
  const commentError = write.errorFor(commentScope);
  const commentBusy = write.isPending(commentScope);
  const noticesReadScope = `moment-notices-read:${accountId}`;
  const noticesReadNotice = write.unknownFor(noticesReadScope);
  const noticesReadError = write.errorFor(noticesReadScope);
  return (
    <div className="wb-social-body">
      <WriteOutcomeAlerts
        className="wb-social-write-alerts"
        notices={write.unknownList}
        onRefresh={(scope) => void refreshUnknown(scope)}
        onVerify={(scope) => write.verify(scope)}
      />
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          {authorId ? (
            <div className="wb-moment-author-scope">
              <span><strong>{authorName}</strong> 的朋友圈</span>
              <BeButton size="small" type="text" onClick={onClearAuthor}>查看全部</BeButton>
            </div>
          ) : null}
        </div>
        <div className="wb-social-toolbar-right">
          <BeBadge count={unreadNotices} size="small" overflowCount={99}>
            <BeButton icon={<BellOutlined />} onClick={() => setNoticesOpen(true)}>互动消息</BeButton>
          </BeBadge>
          <BeButton type="primary" icon={<CameraOutlined />} onClick={() => { resetComposer(); setPostOpen(true); }}>发朋友圈</BeButton>
        </div>
      </div>
      {feedQuery.isLoading ? <div className="wb-center-pad"><BeSpin /></div> : feedQuery.isError ? <ErrorState error={feedQuery.error} onRetry={() => void feedQuery.refetch()} /> : feed.length === 0 ? (
        <div className="wb-social-empty-state">
          <span className="wb-empty-icon"><CameraOutlined /></span>
          <strong>{authorId ? '这位好友还没有发布动态' : '朋友圈还是一张白纸'}</strong>
          <span>{authorId ? '可以返回查看其他人的动态。' : '记录这一刻，分享文字、照片和视频。'}</span>
          <BeButton type="primary" icon={<CameraOutlined />} onClick={() => { resetComposer(); setPostOpen(true); }}>发布第一条动态</BeButton>
        </div>
      ) : (
        <>
        <div className="wb-moments-grid">
          {feed.map((moment) => {
            const isOwn = Boolean(accountWxid && moment.author === accountWxid);
            const media: JsonRecord[] = Array.isArray(moment.media) ? moment.media : [];
            const comments: JsonRecord[] = Array.isArray(moment.comments) ? moment.comments : [];
            const likes: any[] = Array.isArray(moment.likes) ? moment.likes : [];
            const shareHref = safeHttpUrl(moment.share?.url);
            const likeScope = `moment-like:${accountId}:${String(moment.id)}`;
            const deleteMomentScope = `moment-delete:${accountId}:${String(moment.id)}`;
            return (
              <article className="wb-moment-card" key={moment.id}>
                <header className="wb-moment-head">
                  <EntityAvatar name={moment.authorName || moment.author || '微信好友'} seed={String(moment.author || moment.id)} size={40} accountId={accountId} kind="contact" target={String(moment.author || '')} />
                  <div className="wb-moment-byline">
                    <div className="wb-moment-author">{displayPerson(moment.author, moment.authorName)}</div>
                    <div className="wb-moment-time">{formatSocialTime(moment.createdAt)}</div>
                  </div>
                  {isOwn ? (
                    <div className="wb-moment-own-actions">
                      <BePopconfirm title="删除这条朋友圈？" description="删除后不可恢复。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void runMomentWrite(deleteMomentScope, { id: moment.id }, () => api(`/api/moments/${encodeURIComponent(moment.id)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }), '已删除')}>
                        <BeTooltip title="删除"><BeButton size="small" type="text" className="wb-icon-button" danger loading={write.isPending(deleteMomentScope)} disabled={Boolean(write.unknownFor(deleteMomentScope))} icon={<DeleteOutlined />} aria-label="删除朋友圈" /></BeTooltip>
                      </BePopconfirm>
                    </div>
                  ) : null}
                </header>
                {moment.text ? <div className="wb-moment-text"><WeChatEmojiText text={moment.text} /></div> : null}
                {moment.location ? <div className="wb-moment-location">{typeof moment.location === 'string' ? moment.location : personName(moment.location)}</div> : null}
                {media.length > 0 ? (
                  <div className={`wb-moment-media ${media.length === 1 ? 'single' : `grid count-${Math.min(media.length, 9)}`}`}>
                    {media.map((m, index) => (
                      <MomentMedia
                        key={`${moment.id}:${m.index ?? index}`}
                        momentId={String(moment.id)}
                        accountId={accountId}
                        media={m}
                        index={index}
                        single={media.length === 1}
                        onOpen={(url, item) => openImage(url, '朋友圈图片', { width: Number(item.width) || 1200, height: Number(item.height) || 1200 })}
                      />
                    ))}
                  </div>
                ) : null}
                {moment.share ? (
                  <div className="wb-moment-share">
                    <span><LinkOutlined /> {moment.share.title || moment.share.sourceName || '分享内容'}</span>
                    {shareHref ? (
                      <BeButton
                        size="small"
                        type="link"
                        href={shareHref}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        title={`打开 ${linkHost(shareHref) || '原链接'}`}
                      >
                        查看
                      </BeButton>
                    ) : null}
                  </div>
                ) : null}
                <div className="wb-moment-interactions">
                  <BeButton
                    size="small"
                    type="text"
                    icon={moment.likedByMe ? <LikeFilled /> : <LikeOutlined />}
                    loading={write.isPending(likeScope)}
                    disabled={Boolean(write.unknownFor(likeScope))}
                    onClick={() => void runMomentWrite(
                      likeScope,
                      { id: moment.id, action: moment.likedByMe ? 'unlike' : 'like' },
                      () => api(`/api/moments/${encodeURIComponent(moment.id)}/${moment.likedByMe ? 'unlike' : 'like'}`, { method: 'POST', body: { accountId } }),
                      moment.likedByMe ? '已取消点赞' : '已点赞',
                    )}
                  >
                    {moment.likedByMe ? '已赞' : '赞'}
                  </BeButton>
                  <BeButton size="small" type="text" onClick={() => openComment(moment)}>评论</BeButton>
                  <BeButton size="small" type="text" icon={<DownloadOutlined />} onClick={() => void downloadMoment(String(moment.id))}>下载</BeButton>
                  <span className="wb-moment-counts">{likes.length ? `赞 ${likes.length}` : ''}{likes.length && comments.length ? ' · ' : ''}{comments.length ? `评论 ${comments.length}` : ''}</span>
                </div>
                {likes.length > 0 ? <div className="wb-moment-likes"><LikeOutlined /> {likes.map((like, likeIndex) => {
                  const likeName = displayPerson(like?.user ?? like?.wxid ?? like?.author, like?.name ?? like?.nickname ?? personName(like));
                  return <span key={`${likeIndex}-${likeName}`}>{likeName}</span>;
                })}</div> : null}
                {comments.length > 0 ? (
                  <div className="wb-moment-comments">
                    {comments.map((comment, index) => {
                      const cid = comment.commentId || comment.id || '';
                      const commenterId = comment.user ?? comment.author ?? comment.fromUsername ?? '';
                      const own = Boolean(accountWxid && commenterId === accountWxid);
                      const commenterName = displayPerson(commenterId, comment.name ?? comment.authorName ?? comment.fromNickname);
                      const replyName = comment.replyTo ? displayPerson(comment.replyTo, comment.replyToName || comment.replyTo) : '';
                      return (
                        <div className="wb-moment-comment" key={cid || index}>
                          <span className="wb-moment-comment-author">{commenterName}{replyName ? ` 回复 ${replyName}` : ''}：</span>
                          <span><WeChatEmojiText text={String(comment.text || comment.content || '')} /></span>
                          {own && cid ? (() => {
                            const deleteCommentScope = `moment-comment-delete:${accountId}:${String(moment.id)}:${String(cid)}`;
                            return (
                              <BePopconfirm title="删除这条评论？" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void runMomentWrite(deleteCommentScope, { momentId: moment.id, commentId: cid }, () => api(`/api/moments/${encodeURIComponent(moment.id)}/comments/${encodeURIComponent(cid)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }), '评论已删除')}>
                                <BeButton type="text" size="small" danger loading={write.isPending(deleteCommentScope)} disabled={Boolean(write.unknownFor(deleteCommentScope))} icon={<DeleteOutlined />} aria-label="删除评论" />
                              </BePopconfirm>
                            );
                          })() : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
        <div ref={loadMoreRef} className="wb-moments-more">
          {feedQuery.isFetchNextPageError ? (
            <BeButton size="small" onClick={loadMoreMoments}>加载失败，点击重试</BeButton>
          ) : feedQuery.isFetchingNextPage ? (
            <span><BeSpin size="small" /> 正在加载更多动态…</span>
          ) : feedQuery.hasNextPage ? (
            <BeButton size="small" onClick={loadMoreMoments}>加载更多动态</BeButton>
          ) : (
            <span>已经到底了 · 共 {feed.length} 条</span>
          )}
        </div>
        </>
      )}
      <BeModal open={Boolean(commenting)} title="评论朋友圈" okText="发表评论" cancelText="取消" confirmLoading={commentBusy}
        okButtonProps={{ disabled: !commentText.trim() || Boolean(commentNotice) }}
        cancelButtonProps={{ disabled: commentBusy }}
        closable={!commentBusy} maskClosable={!commentBusy} keyboard={!commentBusy}
        onCancel={() => {
          if (commentBusy) return;
          commentRequestRef.current += 1;
          setCommenting(null);
          setCommentText('');
        }}
        onOk={() => void submitComment()} destroyOnHidden width={460}>
        {commentNotice ? (
          <WriteOutcomeAlert
            notice={commentNotice}
            onRefresh={() => void refreshUnknown(commentScope)}
            onVerify={() => write.verify(commentScope)}
          />
        ) : null}
        {commentError ? <BeAlert type="error" showIcon message={commentError} style={{ marginBottom: 12 }} /> : null}
        <BeTextArea autoFocus value={commentText} disabled={commentBusy || Boolean(commentNotice)} onChange={(e) => setCommentText(e.target.value)} rows={4} maxLength={1000} placeholder="写评论…" />
      </BeModal>
      <BeModal open={postOpen} title="发朋友圈" okText="发布" cancelText="取消" confirmLoading={postBusy}
        okButtonProps={{ disabled: Boolean(postNotice) }}
        cancelButtonProps={{ disabled: postLocked }}
        closable={!postLocked} maskClosable={!postLocked} keyboard={!postLocked}
        onCancel={() => { if (postLocked) return; setPostOpen(false); resetComposer(); }} onOk={() => void publish()} destroyOnHidden width={600}>
        {postNotice ? (
          <WriteOutcomeAlert
            notice={postNotice}
            onRefresh={() => void refreshUnknown(postScope)}
            onVerify={() => write.verify(postScope)}
          />
        ) : null}
        {postError ? <BeAlert type="error" showIcon message={postError} style={{ marginBottom: 12 }} /> : null}
        <div className="wb-compose">
          <BeTextArea className="wb-compose-text" autoFocus value={postText} disabled={postLocked} onChange={(e) => setPostText(e.target.value)} rows={4} maxLength={4000} placeholder="这一刻的想法…" />
          <div className="wb-compose-media">
            <BeFileInput ref={imageInputRef} accept="image/jpeg,image/png,image/bmp" multiple hidden disabled={postLocked} onChange={(e: ChangeEvent<HTMLInputElement>) => { setPostImages(Array.from(e.target.files ?? []).slice(0, 9)); e.target.value = ''; }} />
            <BeFileInput ref={videoInputRef} accept="video/mp4,video/quicktime,video/3gpp" hidden disabled={postLocked} onChange={(e: ChangeEvent<HTMLInputElement>) => { setPostVideo(e.target.files?.[0] ?? null); e.target.value = ''; }} />
            <div className="wb-compose-media-buttons">
              <BeButton type="text" className="wb-compose-media-tile" disabled={postLocked || Boolean(postVideo)} onClick={() => imageInputRef.current?.click()}>
                <PictureOutlined /><span>图片{postImages.length ? ` · ${postImages.length}/9` : ''}</span>
              </BeButton>
              <BeButton type="text" className="wb-compose-media-tile" disabled={postLocked || postImages.length > 0} onClick={() => videoInputRef.current?.click()}>
                <VideoCameraOutlined /><span>{postVideo ? '更换视频' : '视频'}</span>
              </BeButton>
            </div>
            {postImages.length > 0 || postVideo ? (
              <div className="wb-social-files">
                {postImages.map((file, index) => <BeTag key={`${file.name}-${index}`} closable={!postLocked} onClose={() => { if (!postLocked) setPostImages((arr) => arr.filter((_, i) => i !== index)); }}>{file.name}</BeTag>)}
                {postVideo ? <BeTag closable={!postLocked} onClose={() => { if (!postLocked) setPostVideo(null); }}>{postVideo.name}</BeTag> : null}
              </div>
            ) : null}
            <div className="wb-compose-hint">图片最多 9 张；视频支持 1–30 秒，与图片二选一。</div>
          </div>
          <div className="wb-compose-section">
            <div className="wb-compose-label">谁可以看</div>
            <BeSegmented
              block
              value={postVisibility}
              disabled={postLocked}
              onChange={(value) => { const next = String(value); setPostVisibility(next); if (next !== 'include' && next !== 'exclude') setPostAudience([]); }}
              options={[{ value: 'public', label: '公开' }, { value: 'private', label: '仅自己' }, { value: 'include', label: '部分可见' }, { value: 'exclude', label: '不给谁看' }]}
            />
            {postVisibility === 'include' || postVisibility === 'exclude' ? (
              <BeSelect
                mode="multiple"
                allowClear
                showSearch
                optionFilterProp="label"
                value={postAudience}
                onChange={(values) => setPostAudience(values.map(String))}
                options={contactOptions}
                loading={contactsQuery.isLoading}
                disabled={postLocked}
                placeholder={postVisibility === 'include' ? '选择可以看到的好友' : '选择不可以看到的好友'}
                style={{ width: '100%' }}
              />
            ) : null}
          </div>
          <div className="wb-compose-section wb-compose-inline">
            <div className="wb-compose-label">提醒谁看</div>
            <BeSelect
              mode="multiple"
              allowClear
              showSearch
              optionFilterProp="label"
              value={postMentions}
              onChange={(values) => setPostMentions(values.map(String).slice(0, 10))}
              options={contactOptions}
              loading={contactsQuery.isLoading}
              disabled={postLocked}
              placeholder="选择要提醒的好友（可选）"
              style={{ flex: 1 }}
            />
          </div>
          <details className="wb-compose-extra">
            <summary><span><LinkOutlined /> 添加分享链接或公众号文章</span><small>可选</small></summary>
            <div className="wb-social-form-grid">
              <div className="wb-form-field"><label>分享链接（与公众号文章二选一）</label><BeInput value={postLink} disabled={postLocked} onChange={(e) => { setPostLink(e.target.value); if (e.target.value) setPostArticle(''); }} placeholder="https://example.com/page" /></div>
              <div className="wb-form-field"><label>公众号文章链接（与分享链接二选一）</label><BeInput value={postArticle} disabled={postLocked} onChange={(e) => { setPostArticle(e.target.value); if (e.target.value) setPostLink(''); }} placeholder="https://mp.weixin.qq.com/s/..." /></div>
              <div className="wb-form-field"><label>链接/文章标题（可选）</label><BeInput value={postTitle} disabled={postLocked} onChange={(e) => setPostTitle(e.target.value)} maxLength={500} /></div>
            </div>
          </details>
        </div>
      </BeModal>
      <BeModal open={noticesOpen} title="朋友圈互动消息" footer={null} onCancel={() => setNoticesOpen(false)} destroyOnHidden width={520}>
        {noticesReadNotice ? (
          <WriteOutcomeAlert
            notice={noticesReadNotice}
            onRefresh={() => void refreshUnknown(noticesReadScope)}
            onVerify={() => write.verify(noticesReadScope)}
          />
        ) : null}
        {noticesReadError ? <BeAlert type="error" showIcon message={noticesReadError} style={{ marginBottom: 12 }} /> : null}
        <div className="wb-social-modal-tools">
          <BeButton size="small" loading={write.isPending(noticesReadScope)} disabled={Boolean(noticesReadNotice)} onClick={() => void markNoticesRead()}>全部标为已读</BeButton>
        </div>
        {noticesQuery.isLoading ? <BeSpin /> : noticesQuery.isError ? <ErrorState error={noticesQuery.error} onRetry={() => void noticesQuery.refetch()} /> : (noticesQuery.data?.items ?? []).length === 0 ? <BeEmpty description="暂无互动消息" /> : (
          <div className="wb-social-notice-list">
            {(noticesQuery.data?.items ?? []).map((notice: JsonRecord, index: number) => (
              <div className="wb-social-notice-row" key={notice.id || index}>
                <strong>{displayPerson(notice.user ?? notice.author ?? notice.fromUsername ?? notice.wxid, notice.name ?? notice.authorName ?? notice.fromNickname)}</strong>
                <span>{notice.text || notice.content || notice.kind || '互动了你的朋友圈'}</span>
                <span className="wb-social-row-sub">{formatSocialTime(notice.createdAt || notice.sentAt)}</span>
              </div>
            ))}
          </div>
        )}
      </BeModal>
    </div>
  );
}

// ---------------------------------------------------------------- 群组
function GroupsTab({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const { openImage } = useImagePreview();
  const write = useWriteGuard();
  const remarkLookup = useContactRemarkLookup(accountId);
  const [selectedGroup, setSelectedGroup] = useState<string>('');
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createMembers, setCreateMembers] = useState('');
  const [creatingGroup, setCreatingGroup] = useState(false);
  const creatingGroupRef = useRef(false);
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const settingsSavingRef = useRef(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsDraft, setSettingsDraft] = useState({ name: '', myName: '', remark: '', announcement: '', joinApproval: false, savedToContacts: false });
  const completedSettingsRef = useRef(new Set<string>());
  const currentIdRef = useRef('');
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  const refreshAsync = async () => {
    await queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  };
  const refreshUnknown = async (scope: string) => {
    try {
      await write.refresh(scope, refreshAsync);
    } catch (e) {
      toast.error(err(e));
    }
  };
  const reportWriteFailure = (result: { error: string; unknown: boolean }) => {
    if (result.unknown) toast.warning('上次操作结果未知，请先刷新并核对远端状态');
    else toast.error(result.error);
  };
  const groupScope = (suffix: string, groupId = currentId) => `group:${accountId}:${groupId}:${suffix}`;
  const openPrompt = (next: Omit<PromptState, 'requestId'>) => setPrompt({ ...next, requestId: uniqId() });
  const listQuery = useQuery({
    queryKey: ['social', accountId, 'groups', search],
    queryFn: () => api<JsonRecord>(`/api/groups?accountId=${encodeURIComponent(accountId)}&limit=100${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''}`),
  });
  const groups: JsonRecord[] = listQuery.data?.items ?? [];
  const currentId = selectedGroup || (groups[0]?.id ? String(groups[0].id) : '');
  currentIdRef.current = currentId;
  useEffect(() => {
    setSettingsOpen(false);
    setPrompt(null);
  }, [currentId]);
  const detailQuery = useQuery({
    queryKey: ['social', accountId, 'group', currentId],
    queryFn: () => api<JsonRecord>(`/api/groups/${encodeURIComponent(currentId)}?accountId=${encodeURIComponent(accountId)}`),
    enabled: Boolean(currentId),
  });
  const membersQuery = useQuery({
    queryKey: ['social', accountId, 'group-members', currentId],
    queryFn: () => api<JsonRecord>(`/api/groups/${encodeURIComponent(currentId)}/members?accountId=${encodeURIComponent(accountId)}&limit=200`),
    enabled: Boolean(currentId),
  });
  const pinsQuery = useQuery({
    queryKey: ['social', accountId, 'group-pins', currentId],
    queryFn: () => api<JsonRecord>(`/api/groups/${encodeURIComponent(currentId)}/pins?accountId=${encodeURIComponent(accountId)}`),
    enabled: Boolean(currentId),
  });
  const detail = detailQuery.data ?? {};
  const members: JsonRecord[] = membersQuery.data?.items ?? [];
  const pins: JsonRecord[] = pinsQuery.data?.items ?? [];
  const admins = new Set<string>(Array.isArray(detail.administratorIds) ? detail.administratorIds.map(String) : []);
  const approvalOn = detail.joinApproval === true || detail.joinApproval === 'on';
  const savedToContacts = detail.savedToContacts === true;
  const groupBasePath = currentId ? `/api/groups/${encodeURIComponent(currentId)}` : '';
  const runGroupWrite = async (
    suffix: string,
    signature: Record<string, unknown>,
    execute: (key: string) => Promise<unknown>,
    success?: string,
    groupId = currentId,
  ): Promise<boolean> => {
    if (!groupId) return false;
    const scope = groupScope(suffix, groupId);
    if (write.isPending(scope)) return false;
    const result = await write.run(scope, JSON.stringify({ accountId, groupId, ...signature }), execute);
    if (result.ok) {
      if (success) toast.success(success);
      refresh();
      return true;
    }
    reportWriteFailure(result);
    return false;
  };
  const openCreateGroup = () => {
    setCreateOpen(true);
  };
  const createScope = `group-create:${accountId}`;
  const createNotice = write.unknownFor(createScope);
  const createError = write.errorFor(createScope);
  const createBusy = creatingGroup || write.isPending(createScope);
  const createLocked = createBusy || Boolean(createNotice);
  const createGroup = async () => {
    if (creatingGroupRef.current || write.unknownFor(createScope)) return;
    const name = createName.trim();
    const membersList = createMembers.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean);
    if (membersList.length < 2) { toast.warning('至少填写 2 个初始成员 wxid'); return; }
    const signature = JSON.stringify({ accountId, name: name || null, members: membersList });
    creatingGroupRef.current = true;
    setCreatingGroup(true);
    try {
      const result = await write.run(
        createScope,
        signature,
        (key) => api<JsonRecord>('/api/groups', {
          method: 'POST',
          body: { accountId, name: name || undefined, members: membersList, idempotencyKey: key },
        }),
      );
      if (result.ok) {
        toast.success('群聊已创建');
        setCreateOpen(false);
        setCreateName('');
        setCreateMembers('');
        refresh();
        if (result.value.groupId) setSelectedGroup(String(result.value.groupId));
      } else reportWriteFailure(result);
    } finally {
      creatingGroupRef.current = false;
      setCreatingGroup(false);
    }
  };
  const openQr = async () => {
    if (!currentId) return;
    const groupId = currentId;
    try {
      const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/qr-code?accountId=${encodeURIComponent(accountId)}`);
      if (!response.ok) throw new Error(await responseErrorMessage(response));
      const blob = await response.blob();
      const dataUrl = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error('读取二维码失败')); reader.readAsDataURL(blob); });
      if (currentIdRef.current !== groupId) return;
      openImage(dataUrl, '群二维码', { width: 800, height: 800 });
    } catch (e) { if (currentIdRef.current === groupId) toast.error(err(e)); }
  };
  const openSettings = () => {
    setSettingsError(null);
    setSettingsDraft({
      name: String(detail.displayName || detail.name || ''),
      myName: String(detail.myDisplayName || detail.selfDisplayName || ''),
      remark: String(detail.remark || ''),
      announcement: String(detail.announcement || ''),
      joinApproval: approvalOn,
      savedToContacts,
    });
    setSettingsOpen(true);
  };
  const saveSettings = async () => {
    if (!currentId || !detailQuery.data || settingsSavingRef.current) return;
    const groupId = currentId;
    const currentDetail = detailQuery.data;
    const draft = { ...settingsDraft };
    const nextName = draft.name.trim();
    const currentName = String(currentDetail.displayName || currentDetail.name || '').trim();
    if (!nextName && currentName) { toast.warning('群名称不能为空'); return; }
    const groupPrefix = `group:${accountId}:${groupId}:`;
    if (write.unknownList.some((notice) => notice.scope.startsWith(groupPrefix))) {
      toast.warning('请先刷新并核对上次结果未知的群操作');
      return;
    }
    type SettingsStep = {
      suffix: string;
      signature: Record<string, unknown>;
      execute: (key: string) => Promise<unknown>;
    };
    const baseUrl = `/api/groups/${encodeURIComponent(groupId)}`;
    const steps: SettingsStep[] = [];
    if (nextName && nextName !== currentName) {
      steps.push({
        suffix: 'settings-rename',
        signature: { name: nextName },
        execute: (key) => api(`${baseUrl}/rename`, { method: 'POST', body: { accountId, name: nextName, idempotencyKey: key } }),
      });
    }
    const nextMyName = draft.myName.trim();
    const currentMyName = String(currentDetail.myDisplayName || currentDetail.selfDisplayName || '');
    if (nextMyName !== currentMyName) {
      steps.push({
        suffix: 'settings-my-name',
        signature: { displayName: nextMyName },
        execute: () => api(`${baseUrl}/my-name`, { method: 'PUT', body: { accountId, displayName: nextMyName } }),
      });
    }
    const nextRemark = draft.remark.trim();
    const currentRemark = String(currentDetail.remark || '').trim();
    if (nextRemark !== currentRemark) {
      steps.push({
        suffix: 'settings-remark',
        signature: { remark: nextRemark },
        execute: () => api(`${baseUrl}/remark`, {
          method: 'PUT',
          body: { accountId, ...(nextRemark ? { remark: nextRemark } : { clear: true }) },
        }),
      });
    }
    const nextAnnouncement = draft.announcement.trim();
    const currentAnnouncement = String(currentDetail.announcement || '').trim();
    if (nextAnnouncement !== currentAnnouncement) {
      steps.push(nextAnnouncement
        ? {
            suffix: 'settings-announcement',
            signature: { text: nextAnnouncement },
            execute: (key) => api(`${baseUrl}/announcement`, {
              method: 'POST',
              body: { accountId, text: nextAnnouncement, idempotencyKey: key },
            }),
          }
        : {
            suffix: 'settings-announcement',
            signature: { clear: true },
            execute: () => api(`${baseUrl}/announcement?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }),
          });
    }
    if (draft.joinApproval !== approvalOn) {
      const approval = draft.joinApproval ? 'on' : 'off';
      steps.push({
        suffix: 'settings-join-approval',
        signature: { approval },
        execute: () => api(`${baseUrl}/join-approval`, { method: 'PUT', body: { accountId, approval } }),
      });
    }
    if (draft.savedToContacts !== savedToContacts) {
      steps.push(draft.savedToContacts
        ? {
            suffix: 'settings-contacts',
            signature: { savedToContacts: true },
            execute: () => api(`${baseUrl}/save-to-contacts`, { method: 'POST', body: { accountId } }),
          }
        : {
            suffix: 'settings-contacts',
            signature: { savedToContacts: false },
            execute: () => api(`${baseUrl}/save-to-contacts?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }),
          });
    }
    if (steps.length === 0) { setSettingsOpen(false); toast.info('没有需要保存的改动'); return; }
    settingsSavingRef.current = true;
    setSavingSettings(true);
    setSettingsError(null);
    try {
      for (const step of steps) {
        const scope = groupScope(step.suffix, groupId);
        const signature = JSON.stringify({ accountId, groupId, ...step.signature });
        const completedKey = `${scope}\u0000${signature}`;
        if (completedSettingsRef.current.has(completedKey)) continue;
        const result = await write.run(scope, signature, step.execute);
        if (result.ok) {
          completedSettingsRef.current.add(completedKey);
          continue;
        }
        setSettingsError(result.error);
        reportWriteFailure(result);
        refresh();
        return;
      }
      toast.success('群设置已保存');
      for (const key of [...completedSettingsRef.current]) {
        if (key.startsWith(groupPrefix)) completedSettingsRef.current.delete(key);
      }
      setSettingsOpen(false);
      refresh();
    } finally {
      settingsSavingRef.current = false;
      setSavingSettings(false);
    }
  };
  const syncScope = `group-sync:${accountId}`;
  const currentGroupPrefix = currentId ? `group:${accountId}:${currentId}:` : '';
  const groupNotices = currentGroupPrefix
    ? write.unknownList.filter((notice) => notice.scope.startsWith(currentGroupPrefix))
    : [];
  const settingsLocked = savingSettings || groupNotices.length > 0;
  const promptNotice = prompt ? write.unknownFor(prompt.scope) : null;
  const promptError = prompt ? write.errorFor(prompt.scope) : null;
  return (
    <div className="wb-social-body">
      <WriteOutcomeAlerts
        className="wb-social-write-alerts"
        notices={write.unknownList}
        onRefresh={(scope) => void refreshUnknown(scope)}
        onVerify={(scope) => write.verify(scope)}
      />
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <BeInput allowClear className="wb-social-search" prefix={<SearchOutlined />} placeholder="搜索群名称" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 260 }} />
          <span className="wb-social-count">{groups.length} 个群聊</span>
        </div>
        <div className="wb-social-toolbar-right">
          <BeButton icon={<PlusOutlined />} onClick={openCreateGroup}>创建群聊</BeButton>
          <BeButton
            loading={write.isPending(syncScope)}
            disabled={Boolean(write.unknownFor(syncScope))}
            onClick={() => {
              void (async () => {
                const result = await write.run(
                  syncScope,
                  JSON.stringify({ accountId }),
                  () => api('/api/groups/sync', { method: 'POST', body: { accountId } }),
                );
                if (result.ok) {
                  toast.success('群列表已同步');
                  refresh();
                } else reportWriteFailure(result);
              })();
            }}
          >
            同步群组
          </BeButton>
        </div>
      </div>
      {listQuery.isLoading ? <div className="wb-center-pad"><BeSpin /></div> : listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} /> : groups.length === 0 ? (
        <div className="wb-social-empty-state">
          <span className="wb-empty-icon"><TeamOutlined /></span>
          <strong>还没有群聊</strong>
          <span>可以创建一个新群，或从微信同步已有群组。</span>
          <BeButton type="primary" icon={<PlusOutlined />} onClick={openCreateGroup}>创建群聊</BeButton>
        </div>
      ) : (
        <div className="wb-social-split">
          <div className="wb-social-side-list" aria-label="群聊列表">
            {groups.map((group) => (
              <BeButton type="text" key={group.id} className={`wb-social-side-item${currentId === String(group.id) ? ' active' : ''}`} onClick={() => { setSelectedGroup(String(group.id)); setSettingsOpen(false); setPrompt(null); }}>
                <EntityAvatar name={groupDisplayName(group)} seed={group.id} size={36} accountId={accountId} kind="group" target={group.id} />
                <span className="wb-social-side-main">
                  <strong>{groupDisplayName(group)}</strong>
                  <small>{group.announcement ? truncate(String(group.announcement), 26) : '微信群聊'}</small>
                </span>
              </BeButton>
            ))}
          </div>
          <div className="wb-social-detail">
            {!currentId ? <BeEmpty description="选择一个群聊" /> : detailQuery.isLoading ? <BeSpin /> : detailQuery.isError ? <ErrorState error={detailQuery.error} onRetry={() => void detailQuery.refetch()} /> : (
              <>
                <div className="wb-group-head">
                  <div className="wb-group-identity">
                    <EntityAvatar name={groupDisplayName(detail)} seed={currentId} size={48} accountId={accountId} kind="group" target={currentId} />
                    <div className="wb-group-title">
                      <h2>{groupDisplayName(detail)}</h2>
                      <div className="wb-group-meta">
                        <span>{members.length} 位成员</span>
                        <span>{approvalOn ? '入群需审批' : '自由入群'}</span>
                        {detail.muted ? <span>消息免打扰</span> : null}
                        {savedToContacts ? <span>已保存到通讯录</span> : null}
                      </div>
                    </div>
                  </div>
                  <div className="wb-social-row-actions">
                    <BeButton size="small" icon={<QrcodeOutlined />} onClick={() => void openQr()}>群二维码</BeButton>
                    <BeButton size="small" type="primary" icon={<SettingOutlined />} onClick={openSettings}>群设置</BeButton>
                  </div>
                </div>
                {detail.announcement ? <div className="wb-group-announcement"><strong>群公告</strong><div>{detail.announcement}</div></div> : null}
                <div className="wb-group-columns">
                  <section className="wb-group-section">
                    <div className="wb-group-section-head">
                      <div><strong>群成员</strong><span>{members.length}</span></div>
                      <BeButton size="small" icon={<PlusOutlined />} onClick={() => {
                        const groupId = currentId;
                        if (!groupId) return;
                        const scope = groupScope('members-add', groupId);
                        if (!write.unknownFor(scope)) write.clearError(scope);
                        openPrompt({
                          scope,
                          title: '添加群成员', label: '成员 wxid（多个用逗号或换行分隔）', placeholder: 'wxid_a, wxid_b', multiline: true, okText: '添加成员',
                          onOk: async (value) => {
                            const ids = value.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean);
                            if (!ids.length) { toast.warning('请输入成员 wxid'); return false; }
                            const result = await write.run(
                              scope,
                              JSON.stringify({ accountId, groupId, members: ids }),
                              (key) => api(`/api/groups/${encodeURIComponent(groupId)}/members`, {
                                method: 'POST',
                                body: { accountId, members: ids, idempotencyKey: key },
                              }),
                            );
                            if (result.ok) {
                              toast.success('成员已添加');
                              refresh();
                              return true;
                            }
                            reportWriteFailure(result);
                            return false;
                          },
                        });
                      }}>添加成员</BeButton>
                    </div>
                    {membersQuery.isLoading ? <div className="wb-inline-loading"><BeSpin size="small" /></div> : members.length === 0 ? <div className="wb-group-empty">暂无成员信息</div> : (
                      <div className="wb-group-member-list">
                        {members.map((member) => {
                          const uid = String(member.username || member.id || member.wxid || '');
                          const isOwner = Boolean(detail.ownerId && String(detail.ownerId) === uid);
                          const isAdmin = isOwner || admins.has(uid) || Boolean(member.isAdmin || member.isOwner);
                          const memberName = remarkLookup.get(uid) || member.displayName || member.roomDisplayName || member.nickname || uid;
                          const adminSuffix = `admins-${isAdmin ? 'remove' : 'add'}:${uid}`;
                          const adminScope = groupScope(adminSuffix);
                          const removeMemberSuffix = `member-remove:${uid}`;
                          const removeMemberScope = groupScope(removeMemberSuffix);
                          return (
                            <div className="wb-group-member" key={uid || member.id}>
                              <EntityAvatar name={memberName} seed={uid} size={30} accountId={accountId} kind="contact" target={uid} />
                              <span className="wb-group-member-name">{memberName}{isAdmin ? <BeTag bordered={false} color="gold">{isOwner ? '群主' : '管理员'}</BeTag> : null}</span>
                              <div className="wb-group-member-actions">
                                {!isOwner ? (isAdmin
                                  ? <BeButton size="small" type="text" loading={write.isPending(adminScope)} disabled={Boolean(write.unknownFor(adminScope))} onClick={() => void runGroupWrite(adminSuffix, { member: uid }, () => api(`${groupBasePath}/admins/${encodeURIComponent(uid)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }), '已取消管理员')}>取消管理员</BeButton>
                                  : <BeButton size="small" type="text" loading={write.isPending(adminScope)} disabled={Boolean(write.unknownFor(adminScope))} onClick={() => void runGroupWrite(adminSuffix, { member: uid }, () => api(`${groupBasePath}/admins`, { method: 'POST', body: { accountId, member: uid } }), '已设为管理员')}>设为管理员</BeButton>) : null}
                                {!isOwner ? (
                                  <BePopconfirm title="移出这个群成员？" okText="移出" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void runGroupWrite(removeMemberSuffix, { member: uid }, (key) => api(`${groupBasePath}/members/${encodeURIComponent(uid)}?accountId=${encodeURIComponent(accountId)}&idempotencyKey=${encodeURIComponent(key)}`, { method: 'DELETE' }), '成员已移出')}>
                                    <BeButton size="small" type="text" danger loading={write.isPending(removeMemberScope)} disabled={Boolean(write.unknownFor(removeMemberScope))}>移出</BeButton>
                                  </BePopconfirm>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                  <section className="wb-group-section">
                    <div className="wb-group-section-head">
                      <div><strong>置顶消息</strong><span>{pins.length}</span></div>
                      <BeButton size="small" icon={<PlusOutlined />} onClick={() => {
                        const groupId = currentId;
                        if (!groupId) return;
                        const scope = groupScope('pins-add', groupId);
                        if (!write.unknownFor(scope)) write.clearError(scope);
                        openPrompt({
                          scope,
                          title: '置顶一条消息', label: '消息 ID（可在消息页复制）', placeholder: '输入要置顶的消息 ID', okText: '置顶',
                          onOk: async (value) => {
                            const messageId = value.trim();
                            if (!messageId) { toast.warning('请输入消息 ID'); return false; }
                            const result = await write.run(
                              scope,
                              JSON.stringify({ accountId, groupId, messageId }),
                              () => api(`/api/groups/${encodeURIComponent(groupId)}/pins`, {
                                method: 'POST',
                                body: { accountId, messageId },
                              }),
                            );
                            if (result.ok) {
                              toast.success('消息已置顶');
                              refresh();
                              return true;
                            }
                            reportWriteFailure(result);
                            return false;
                          },
                        });
                      }}>添加置顶</BeButton>
                    </div>
                    {pinsQuery.isLoading ? <div className="wb-inline-loading"><BeSpin size="small" /></div> : pins.length === 0 ? (
                      <div className="wb-group-empty"><PushpinOutlined /><span>还没有置顶消息</span></div>
                    ) : pins.map((pin) => {
                      const pinId = String(pin.id || pin.pinId);
                      const pinScope = groupScope(`pins-remove:${pinId}`);
                      return (
                        <div className="wb-group-pin" key={pin.id || pin.pinId}>
                          <PushpinOutlined />
                          <span>{pin.text || pin.content || pin.messageId || pin.id || '置顶消息'}</span>
                          <BeButton size="small" type="text" danger loading={write.isPending(pinScope)} disabled={Boolean(write.unknownFor(pinScope))} onClick={() => void runGroupWrite(`pins-remove:${pinId}`, { pinId }, () => api(`${groupBasePath}/pins/${encodeURIComponent(pinId)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }), '已取消置顶')}>取消置顶</BeButton>
                        </div>
                      );
                    })}
                  </section>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      <BeModal
        open={createOpen}
        title="创建群聊"
        okText={createBusy ? '创建中…' : '创建'}
        cancelText="取消"
        confirmLoading={createBusy}
        okButtonProps={{ disabled: Boolean(createNotice) }}
        closable={!createBusy}
        maskClosable={!createBusy}
        keyboard={!createBusy}
        cancelButtonProps={{ disabled: createBusy }}
        onCancel={() => { if (!creatingGroupRef.current && !createBusy) setCreateOpen(false); }}
        onOk={() => void createGroup()}
        destroyOnHidden
        width={480}
      >
        {createNotice ? (
          <WriteOutcomeAlert
            notice={createNotice}
            onRefresh={() => void refreshUnknown(createScope)}
            onVerify={() => write.verify(createScope)}
          />
        ) : null}
        {createError ? <BeAlert type="error" showIcon message={createError} style={{ marginBottom: 12 }} /> : null}
        <div className="wb-social-form-grid">
          <div className="wb-form-field"><label>群名称（可选）</label><BeInput value={createName} disabled={createLocked} onChange={(e) => setCreateName(e.target.value)} maxLength={200} placeholder="给新群起个名字" /></div>
          <div className="wb-form-field"><label>初始成员 wxid（2–40 个，逗号或换行分隔）</label><BeTextArea value={createMembers} disabled={createLocked} onChange={(e) => setCreateMembers(e.target.value)} rows={4} placeholder="wxid_a, wxid_b" /></div>
        </div>
      </BeModal>
      <BeModal open={settingsOpen} title="群设置"
        onCancel={() => { if (!savingSettings) setSettingsOpen(false); }}
        closable={!savingSettings} maskClosable={!savingSettings} keyboard={!savingSettings}
        destroyOnHidden width={540}
        footer={(
          <div className="wb-group-settings-footer">
            <BePopconfirm title="退出这个群聊？" description="微信端会退出群聊，本地保留历史。" okText="退群" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => {
              void (async () => {
                const groupId = currentId;
                if (!groupId) return;
                const ok = await runGroupWrite(
                  'leave',
                  {},
                  (key) => api(`/api/groups/${encodeURIComponent(groupId)}/leave`, {
                    method: 'POST',
                    body: { accountId, idempotencyKey: key },
                  }),
                  '已退出群聊',
                  groupId,
                );
                if (ok) setSettingsOpen(false);
              })();
            }}>
              <BeButton danger loading={write.isPending(groupScope('leave'))} disabled={settingsLocked || write.isPending(groupScope('leave'))}>退出群聊</BeButton>
            </BePopconfirm>
            <span className="wb-group-settings-actions">
              <BeButton disabled={savingSettings} onClick={() => setSettingsOpen(false)}>取消</BeButton>
              <BeButton type="primary" loading={savingSettings} disabled={settingsLocked} onClick={() => void saveSettings()}>保存设置</BeButton>
            </span>
          </div>
        )}>
        <div className="wb-group-settings-body">
          <WriteOutcomeAlerts
            notices={groupNotices}
            onRefresh={(scope) => void refreshUnknown(scope)}
            onVerify={(scope) => { if (write.verify(scope)) setSettingsError(null); }}
          />
          {settingsError ? <BeAlert type="error" showIcon message={settingsError} style={{ marginBottom: 12 }} /> : null}
          <div className="wb-form-field"><label>群名称</label><BeInput value={settingsDraft.name} disabled={settingsLocked} onChange={(e) => setSettingsDraft((draft) => ({ ...draft, name: e.target.value }))} maxLength={200} placeholder="群聊名称" /></div>
          <div className="wb-group-settings-grid">
            <div className="wb-form-field"><label>我的群昵称</label><BeInput value={settingsDraft.myName} disabled={settingsLocked} onChange={(e) => setSettingsDraft((draft) => ({ ...draft, myName: e.target.value }))} maxLength={200} placeholder="在本群显示的名字" /></div>
            <div className="wb-form-field"><label>群备注</label><BeInput value={settingsDraft.remark} disabled={settingsLocked} onChange={(e) => setSettingsDraft((draft) => ({ ...draft, remark: e.target.value }))} maxLength={200} placeholder="仅自己可见" /></div>
          </div>
          <div className="wb-form-field"><label>群公告</label><BeTextArea value={settingsDraft.announcement} disabled={settingsLocked} onChange={(e) => setSettingsDraft((draft) => ({ ...draft, announcement: e.target.value }))} rows={3} maxLength={2000} placeholder="填写后会发布为新的群公告；清空保存则清除公告" /></div>
          <div className="wb-social-switch-list">
            <label><span><strong>入群审批</strong><small>新成员加入时需要管理员确认</small></span><BeSwitch disabled={settingsLocked} checked={settingsDraft.joinApproval} onChange={(value) => setSettingsDraft((draft) => ({ ...draft, joinApproval: value }))} /></label>
            <label><span><strong>保存到通讯录</strong><small>在通讯录的群聊中显示这个群</small></span><BeSwitch disabled={settingsLocked} checked={settingsDraft.savedToContacts} onChange={(value) => setSettingsDraft((draft) => ({ ...draft, savedToContacts: value }))} /></label>
          </div>
        </div>
      </BeModal>
      <PromptModal
        state={prompt}
        onClose={(requestId) => setPrompt((current) => (!requestId || current?.requestId === requestId ? null : current))}
        notice={promptNotice}
        error={promptError}
        onRefresh={() => { if (prompt) void refreshUnknown(prompt.scope); }}
        onVerify={() => { if (prompt) write.verify(prompt.scope); }}
      />
    </div>
  );
}
