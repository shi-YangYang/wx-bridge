import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Badge, Button, Checkbox, Empty, Input, Modal, Popconfirm, Segmented, Select, Spin, Switch, Tag, Tooltip } from 'antd';
import {
  BellOutlined, CameraOutlined, CheckOutlined, DeleteOutlined, DownloadOutlined, EditOutlined, LikeFilled, LikeOutlined,
  LinkOutlined, PictureOutlined, PlusOutlined, PushpinOutlined, QrcodeOutlined, ReloadOutlined, SearchOutlined,
  SendOutlined, SettingOutlined, StarFilled, StarOutlined, TeamOutlined, UserAddOutlined, VideoCameraOutlined,
} from '@ant-design/icons';
import { api, errorMessage, responseErrorMessage } from '@/lib/api';
import { formatDateTime, formatShort, linkHost, safeHttpUrl, truncate } from '@/lib/format';
import { useAppState } from '@/state/AppState';
import { EntityAvatar, ErrorState, LoadingBlock, NoAccountState } from '@/components/ui';
import { useImagePreview } from '@/components/ImagePreview';
import { VideoPlayer } from '@/components/VideoPlayer';
import { WeChatEmojiText } from '@/components/WeChatEmoji';

type TabKey = 'requests' | 'contacts' | 'moments' | 'groups';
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

const REQUEST_STATE_LABEL: Record<string, string> = {
  contact: '已是好友',
  pending: '等待通过',
  accepted: '已通过',
  rejected: '已拒绝',
  ignored: '已忽略',
  canceled: '已取消',
  expired: '已过期',
  sent: '已发送',
};

function requestStateLabel(item: JsonRecord): string {
  const state = String(item.state || '').trim();
  if (!state) return item.isContact ? '已是好友' : '已处理';
  return REQUEST_STATE_LABEL[state] || state;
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

interface PromptState { title: string; label: string; initial?: string; placeholder?: string; multiline?: boolean; okText?: string; onOk: (value: string) => Promise<void> | void }

function PromptModal({ state, onClose }: { state: PromptState | null; onClose: () => void }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  if (state && opened !== `${state.title}:${state.label}:${state.initial ?? ''}`) {
    setOpened(`${state.title}:${state.label}:${state.initial ?? ''}`);
    setValue(state.initial ?? '');
  }
  if (!state) return null;
  const submit = async () => {
    setBusy(true);
    try { await state.onOk(value); onClose(); } finally { setBusy(false); }
  };
  return (
    <Modal open title={state.title} okText={state.okText ?? '确定'} cancelText="取消" confirmLoading={busy}
      onOk={() => void submit()} onCancel={onClose} destroyOnHidden width={480}>
      <div className="wb-form-field" style={{ marginTop: 12 }}>
        <label>{state.label}</label>
        {state.multiline
          ? <Input.TextArea autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder={state.placeholder} rows={5} maxLength={4000} />
          : <Input autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder={state.placeholder} onPressEnter={() => void submit()} maxLength={500} />}
      </div>
    </Modal>
  );
}

export function SocialPage() {
  const { selectedId } = useAppState();
  if (!selectedId) return <NoAccountState />;
  return <SocialContent key={selectedId} accountId={selectedId} />;
}

function SocialContent({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const { accounts, selectedId } = useAppState();
  const account = accounts.find((item) => item.id === selectedId);
  const [tab, setTab] = useState<TabKey>('requests');
  const capabilitiesQuery = useQuery({
    queryKey: ['social', accountId, 'capabilities'],
    queryFn: () => api<{ capabilities: JsonRecord }>(`/api/social/capabilities?accountId=${encodeURIComponent(accountId)}`),
  });
  const caps = capabilitiesQuery.data?.capabilities;
  if (capabilitiesQuery.isLoading) return <LoadingBlock rows={4} />;
  if (capabilitiesQuery.isError) return <ErrorState error={capabilitiesQuery.error} onRetry={() => void capabilitiesQuery.refetch()} />;
  const unsupported = caps && !caps.friendRequests && !caps.moments && !caps.contacts && !caps.groups;
  const tabs: Array<{ key: TabKey; label: string; icon: React.ReactNode; enabled: boolean }> = [
    { key: 'requests', label: '好友申请', icon: <UserAddOutlined />, enabled: Boolean(caps?.friendRequests) },
    { key: 'contacts', label: '联系人', icon: <TeamOutlined />, enabled: Boolean(caps?.contacts) },
    { key: 'moments', label: '朋友圈', icon: <CameraOutlined />, enabled: Boolean(caps?.moments) },
    { key: 'groups', label: '群组', icon: <TeamOutlined />, enabled: Boolean(caps?.groups) },
  ];
  return (
    <div className="wb-social-page">
      <div className="wb-social-head">
        <div className="wb-social-tabs" role="tablist" aria-label="社交功能">
          {tabs.map((item) => (
            <button key={item.key} type="button" role="tab" aria-selected={tab === item.key} disabled={!item.enabled}
              className={`wb-social-tab${tab === item.key ? ' active' : ''}`}
              onClick={() => setTab(item.key)}>
              {item.icon}<span>{item.label}</span>
            </button>
          ))}
        </div>
        <div className="wb-social-account">
          <i className={account?.status === 'online' ? 'on' : ''} />
          {account?.status === 'online' ? '账号在线' : '账号离线'}
        </div>
      </div>
      {unsupported ? <div className="wb-state"><Empty description="当前账号适配器不支持社交扩展（仅 sidecar）" /></div> : (
        <>
          {tab === 'requests' && <FriendRequestsTab accountId={accountId} remoteReject={caps?.friendRequestRemoteReject === true} />}
          {tab === 'contacts' && <ContactsTab accountId={accountId} />}
          {tab === 'moments' && <MomentsTab accountId={accountId} accountWxid={account?.wxid ?? ''} />}
          {tab === 'groups' && <GroupsTab accountId={accountId} />}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 好友申请
function FriendRequestsTab({ accountId, remoteReject }: { accountId: string; remoteReject: boolean }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const remarkLookup = useContactRemarkLookup(accountId);
  const [direction, setDirection] = useState('all');
  const [actionable, setActionable] = useState(false);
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
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  const listQuery = useQuery({
    queryKey: ['social', accountId, 'friend-requests', direction, actionable, query],
    queryFn: () => api<JsonRecord>(`/api/friend-requests?accountId=${encodeURIComponent(accountId)}&limit=100${direction !== 'all' ? `&direction=${direction}` : ''}${actionable ? '&actionable=1' : ''}${query.trim() ? `&search=${encodeURIComponent(query.trim())}` : ''}`),
    refetchInterval: 30_000,
  });
  const acceptMutation = useMutation({
    mutationFn: async (item: JsonRecord) => api(`/api/friend-requests/${encodeURIComponent(item.id)}/accept`, {
      method: 'POST', body: { accountId, expectedVersion: item.version, ...privacy, idempotencyKey: uniqId() },
    }),
    onSuccess: () => { toast.success('已同意好友申请'); setAccepting(null); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const rejectMutation = useMutation({
    mutationFn: (item: JsonRecord) => api(`/api/friend-requests/${encodeURIComponent(item.id)}/reject`, {
      method: 'POST', body: { accountId, expectedVersion: item.version, idempotencyKey: uniqId() },
    }),
    onSuccess: (res: any) => {
      if (remoteReject && res?.remoteRejected === true) toast.success('已向微信提交拒绝，并清理本地申请');
      else toast.success('已拒绝并隐藏该申请（不会向对方发送通知）');
      refresh();
    },
    onError: (e) => toast.error(err(e)),
  });
  const cancelMutation = useMutation({
    mutationFn: (item: JsonRecord) => api(`/api/friend-requests/${encodeURIComponent(item.id)}/cancel`, {
      method: 'POST', body: { accountId, expectedVersion: item.version, idempotencyKey: uniqId() },
    }),
    onSuccess: () => { toast.success('已取消跟踪这条申请（不会撤回已发出的申请）'); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const sendMutation = useMutation({
    mutationFn: async () => {
      if (!sendTarget?.recipientRef) throw new Error('缺少 recipientRef');
      await api('/api/friend-requests/send', {
        method: 'POST',
        body: { accountId, recipientRef: sendTarget.recipientRef, message: sendMessage.trim(), ...sendPrivacy, idempotencyKey: uniqId() },
      });
    },
    onSuccess: () => { toast.success('好友申请已发送'); setSendTarget(null); setSendMessage(''); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const runSearch = async () => {
    if (!discover.trim()) return;
    setSearching(true);
    try {
      const res = await api<{ items?: JsonRecord[] }>('/api/contacts/search', { method: 'POST', body: { accountId, query: discover.trim() } });
      setSearchResults(res.items ?? []);
    } catch (e) { toast.error(err(e)); } finally { setSearching(false); }
  };
  const openAdd = () => {
    setDiscover('');
    setSearchResults(null);
    setAddOpen(true);
  };
  const openSend = (item: JsonRecord) => {
    setSendTarget(item);
    setSendMessage('');
    setSendPrivacy({ chatsOnly: false, hideMyPosts: false, hideTheirPosts: false });
    setAddOpen(false);
  };
  const items: JsonRecord[] = listQuery.data?.items ?? [];
  const ordered = [...items].sort((a, b) => Number(Boolean(b.actionable)) - Number(Boolean(a.actionable)) || timestampOf(b.updatedAt) - timestampOf(a.updatedAt));
  const pendingIncoming = Number(listQuery.data?.pendingIncomingCount ?? 0);
  const hasFilter = Boolean(query.trim()) || actionable || direction !== 'all';
  const requestName = (item: JsonRecord) => remarkLookup.get(String(item.peerId || item.id || '')) || item.displayName || '微信用户';
  return (
    <div className="wb-social-body">
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <Input allowClear className="wb-social-search" prefix={<SearchOutlined />} placeholder="搜索名字或验证消息" value={query} onChange={(e) => setQuery(e.target.value)} style={{ width: 260 }} />
          <Segmented
            value={direction}
            onChange={(value) => setDirection(String(value))}
            options={[{ value: 'all', label: '全部' }, { value: 'incoming', label: '收到的' }, { value: 'outgoing', label: '发出的' }]}
          />
          <Checkbox checked={actionable} onChange={(e) => setActionable(e.target.checked)}>仅待处理</Checkbox>
        </div>
        <div className="wb-social-toolbar-right">
          {pendingIncoming > 0
            ? <span className="wb-request-pending-pill"><i />{pendingIncoming} 条待处理</span>
            : <span className="wb-social-count">{hasFilter ? `找到 ${items.length} 条` : '暂无待处理'}</span>}
          <Button type="primary" icon={<UserAddOutlined />} onClick={openAdd}>添加好友</Button>
        </div>
      </div>
      {listQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} /> : ordered.length === 0 ? (
        <div className="wb-social-empty-state">
          <span className="wb-empty-icon"><UserAddOutlined /></span>
          <strong>{hasFilter ? '没有符合条件的申请' : '还没有好友申请'}</strong>
          <span>{hasFilter ? '换一个关键词，或清除筛选条件再试。' : '可以搜索微信号或手机号，主动添加想联系的人。'}</span>
          {!hasFilter ? <Button type="primary" icon={<UserAddOutlined />} onClick={openAdd}>添加好友</Button> : null}
        </div>
      ) : (
        <div className="wb-social-list">
          {ordered.map((item) => {
            const incoming = item.direction === 'incoming';
            const message = String(item.message || '').trim();
            return (
              <div className={`wb-social-row wb-request-row${item.actionable ? ' is-actionable' : ''}`} key={item.id}>
                <EntityAvatar name={requestName(item)} seed={String(item.peerId || item.id)} size={44} accountId={accountId} kind="contact" target={item.peerId || ''} />
                <div className="wb-social-row-main">
                  <div className="wb-social-row-title">
                    <span className="wb-request-name">{requestName(item)}</span>
                    <Tag bordered={false} className={`wb-request-direction ${incoming ? 'in' : 'out'}`}>{incoming ? '收到' : '发出'}</Tag>
                    {item.actionable
                      ? <Tag bordered={false} color="orange">待处理</Tag>
                      : <Tag bordered={false} className="wb-soft-tag">{requestStateLabel(item)}</Tag>}
                  </div>
                  {message
                    ? <div className="wb-request-message"><WeChatEmojiText text={message} /></div>
                    : <div className="wb-request-message is-empty">没有附言</div>}
                  <div className="wb-request-meta">{formatSocialTime(item.updatedAt)}</div>
                </div>
                <div className="wb-social-row-actions">
                  {incoming && item.actionable ? <Button type="primary" size="small" onClick={() => { setAccepting(item); setPrivacy({ chatsOnly: false, hideMyPosts: false, hideTheirPosts: false }); }}>同意</Button> : null}
                  {incoming && item.actionable ? (
                    <Popconfirm title={remoteReject ? '拒绝这条好友申请？' : '拒绝这条好友申请？'} description={remoteReject ? '将在微信端拒绝这条申请，成功后从本地列表移除。' : '当前内核不支持远端拒绝，只会清除并隐藏本地申请。'} okText={remoteReject ? '拒绝' : '本地拒绝'} cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => rejectMutation.mutateAsync(item)}>
                      <Button size="small" className="wb-request-reject" loading={rejectMutation.isPending}>拒绝</Button>
                    </Popconfirm>
                  ) : null}
                  {!incoming && item.actionable ? (
                    <Popconfirm title="取消跟踪这条申请？" description="只清理本地记录，不会撤回微信端已发出的申请。" okText="取消跟踪" cancelText="保留" onConfirm={() => cancelMutation.mutateAsync(item)}>
                      <Button size="small" loading={cancelMutation.isPending}>取消</Button>
                    </Popconfirm>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <Modal open={addOpen} title="添加好友" footer={null} onCancel={() => setAddOpen(false)} destroyOnHidden width={520}>
        <div className="wb-add-friend-intro">输入对方的微信号或绑定手机号，查找后即可发送好友申请。</div>
        <div className="wb-add-friend-search">
          <Input autoFocus allowClear prefix={<UserAddOutlined />} placeholder="微信号或手机号" value={discover} onChange={(e) => setDiscover(e.target.value)} onPressEnter={() => void runSearch()} />
          <Button type="primary" icon={<SearchOutlined />} loading={searching} onClick={() => void runSearch()}>查找</Button>
        </div>
        {searchResults === null ? (
          <div className="wb-add-friend-hint"><SearchOutlined /><span>支持精确搜索微信号或绑定手机号；结果以微信返回为准。</span></div>
        ) : searchResults.length === 0 ? (
          <div className="wb-add-friend-empty"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有找到可以添加的用户" /></div>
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
                <Button type="primary" size="small" icon={<UserAddOutlined />} disabled={!item.recipientRef} onClick={() => openSend(item)}>发送申请</Button>
              </div>
            ))}
          </div>
        )}
      </Modal>
      <Modal open={Boolean(accepting)} title="同意好友申请" okText="确认同意" cancelText="取消" confirmLoading={acceptMutation.isPending}
        onCancel={() => setAccepting(null)} onOk={() => accepting && acceptMutation.mutate(accepting)} destroyOnHidden width={460}>
        <div className="wb-social-note">同意“{accepting ? requestName(accepting) : '微信用户'}”的好友申请。可设置关系隐私：</div>
        <div className="wb-social-switch-list">
          <label><span>仅聊天（对方看不到朋友圈）</span><Switch checked={privacy.chatsOnly} onChange={(v) => setPrivacy((p) => ({ ...p, chatsOnly: v }))} /></label>
          <label><span>不让对方看我的朋友圈</span><Switch checked={privacy.hideMyPosts} onChange={(v) => setPrivacy((p) => ({ ...p, hideMyPosts: v }))} /></label>
          <label><span>不看对方的朋友圈</span><Switch checked={privacy.hideTheirPosts} onChange={(v) => setPrivacy((p) => ({ ...p, hideTheirPosts: v }))} /></label>
        </div>
      </Modal>
      <Modal open={Boolean(sendTarget)} title="发送好友申请" okText="发送申请" cancelText="取消" confirmLoading={sendMutation.isPending}
        okButtonProps={{ disabled: !sendMessage.trim() }} onCancel={() => setSendTarget(null)} onOk={() => sendMutation.mutate()} destroyOnHidden width={480}>
        <div className="wb-social-note">向 {sendTarget ? remarkLookup.get(String(sendTarget.id || sendTarget.username || '')) || personName(sendTarget) : '好友'} 发送好友申请</div>
        <div className="wb-form-field" style={{ margin: '12px 0' }}>
          <label>验证消息</label>
          <Input.TextArea value={sendMessage} onChange={(e) => setSendMessage(e.target.value)} rows={3} maxLength={200} placeholder="介绍一下自己" />
        </div>
        <div className="wb-social-switch-list">
          <label><span>仅聊天</span><Switch checked={sendPrivacy.chatsOnly} onChange={(v) => setSendPrivacy((p) => ({ ...p, chatsOnly: v }))} /></label>
          <label><span>不让对方看我的朋友圈</span><Switch checked={sendPrivacy.hideMyPosts} onChange={(v) => setSendPrivacy((p) => ({ ...p, hideMyPosts: v }))} /></label>
          <label><span>不看对方的朋友圈</span><Switch checked={sendPrivacy.hideTheirPosts} onChange={(v) => setSendPrivacy((p) => ({ ...p, hideTheirPosts: v }))} /></label>
        </div>
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------- 联系人
function ContactsTab({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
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
  const listQuery = useQuery({
    queryKey: ['social', accountId, 'contacts', search],
    queryFn: () => api<JsonRecord>(`/api/contacts?accountId=${encodeURIComponent(accountId)}&limit=100${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''}`),
  });
  const labelsQuery = useQuery({
    queryKey: ['social', accountId, 'labels'],
    queryFn: () => api<JsonRecord>(`/api/contact-labels?accountId=${encodeURIComponent(accountId)}`),
  });
  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!editing) throw new Error('未选择联系人');
      await api(`/api/contacts/${encodeURIComponent(editing.id)}`, {
        method: 'PATCH',
        body: { accountId, remark, description, labels: selectedLabels, starred, blocked },
      });
    },
    onSuccess: () => { toast.success('联系人已更新'); setEditing(null); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const removeMutation = useMutation({
    mutationFn: (id: string) => api(`/api/contacts/${encodeURIComponent(id)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }),
    onSuccess: (_data, id) => { toast.success('联系人已删除'); if (selectedId === String(id)) setSelectedId(''); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const syncMutation = useMutation({
    mutationFn: () => api('/api/contacts/sync', { method: 'POST', body: { accountId } }),
    onSuccess: () => { toast.success('联系人已同步'); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const createLabelMutation = useMutation({
    mutationFn: () => api('/api/contact-labels', { method: 'POST', body: { accountId, name: newTagName.trim() } }),
    onSuccess: () => { toast.success('标签已创建'); setNewTagName(''); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const renameLabelMutation = useMutation({
    mutationFn: async () => {
      if (!tagEdit || !tagEdit.name.trim()) return;
      await api(`/api/contact-labels/${tagEdit.id}`, { method: 'PATCH', body: { accountId, name: tagEdit.name.trim() } });
    },
    onSuccess: () => { toast.success('标签已重命名'); setTagEdit(null); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const deleteLabelMutation = useMutation({
    mutationFn: (id: number) => api(`/api/contact-labels/${id}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }),
    onSuccess: (_data, id) => { toast.success('标签已删除'); if (labelFilter === id) setLabelFilter(undefined); if (tagEdit?.id === id) setTagEdit(null); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const refreshLabelMutation = useMutation({
    mutationFn: () => api('/api/contact-labels/refresh', { method: 'POST', body: { accountId } }),
    onSuccess: () => { toast.success('标签已同步'); refresh(); },
    onError: (e) => toast.error(err(e)),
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
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <Input allowClear className="wb-social-search" prefix={<SearchOutlined />} placeholder="搜索联系人或备注" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 250 }} />
          <Segmented value={starFilter} onChange={(value) => setStarFilter(String(value))} options={[{ value: 'all', label: '全部' }, { value: 'starred', label: '星标' }]} />
          <Select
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
          <Button icon={<SettingOutlined />} onClick={() => { setTagEdit(null); setTagManagerOpen(true); }}>标签管理</Button>
          <Button icon={<ReloadOutlined />} loading={syncMutation.isPending} onClick={() => syncMutation.mutate()}>同步通讯录</Button>
        </div>
      </div>
      {listQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} /> : (
        <div className={`wb-contact-workspace${selected ? ' has-detail' : ''}`}>
          <section className="wb-contact-list-panel" aria-label="联系人列表">
            <div className="wb-contact-list-head"><span>通讯录</span><span>{filtered.length}</span></div>
            {filtered.length === 0 ? (
              <div className="wb-contact-list-empty">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={items.length === 0 ? '通讯录为空' : '没有符合条件的联系人'} />
                {items.length === 0 ? <Button size="small" icon={<ReloadOutlined />} loading={syncMutation.isPending} onClick={() => syncMutation.mutate()}>同步通讯录</Button> : null}
              </div>
            ) : (
              <div className="wb-contact-list">
                {filtered.map((item) => {
                  const active = selected && String(selected.id) === String(item.id);
                  const display = contactDisplayName(item);
                  return (
                    <button type="button" key={item.id} className={`wb-contact-row${active ? ' active' : ''}`} onClick={() => setSelectedId(String(item.id))}>
                      <EntityAvatar name={contactDisplayName(item)} seed={item.id} size={38} accountId={accountId} kind="contact" target={item.id} />
                      <span className="wb-contact-row-main">
                        <span className="wb-contact-row-name">{display}</span>
                        <span className="wb-contact-row-sub">{item.signature || item.displayName || item.alias || '微信联系人'}</span>
                      </span>
                      <span className="wb-contact-row-flags">
                        {item.starred ? <StarFilled className="wb-contact-star" aria-label="星标" /> : null}
                        {item.blocked ? <span className="wb-contact-blocked">已拉黑</span> : null}
                      </span>
                    </button>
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
                  <Button type="primary" icon={<EditOutlined />} onClick={() => openEdit(selected)}>编辑资料</Button>
                  <Popconfirm title="删除这个联系人？" description="将解除好友关系，聊天记录仍保留。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => removeMutation.mutateAsync(String(selected.id))}>
                    <Button danger loading={removeMutation.isPending}>删除好友</Button>
                  </Popconfirm>
                </div>
              </div>
            ) : (
              <div className="wb-contact-detail-empty"><TeamOutlined /><strong>选择一位联系人</strong><span>查看资料、标签与权限，或编辑备注。</span></div>
            )}
          </aside>
        </div>
      )}
      <Modal open={tagManagerOpen} title="联系人标签" footer={null} onCancel={closeTagManager} destroyOnHidden width={500}>
        <div className="wb-tag-create">
          <Input allowClear value={newTagName} onChange={(e) => setNewTagName(e.target.value)} onPressEnter={() => { if (newTagName.trim()) createLabelMutation.mutate(); }} maxLength={36} placeholder="输入新标签名称" />
          <Button type="primary" icon={<PlusOutlined />} loading={createLabelMutation.isPending} disabled={!newTagName.trim()} onClick={() => createLabelMutation.mutate()}>新建标签</Button>
        </div>
        <div className="wb-tag-manager">
          {labels.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有联系人标签" /> : labels.map((label) => {
            const id = Number(label.id);
            const editingTag = tagEdit?.id === id;
            return (
              <div className="wb-tag-manager-row" key={id}>
                {editingTag ? (
                  <Input autoFocus value={tagEdit?.name ?? ''} onChange={(e) => setTagEdit((draft) => draft ? { ...draft, name: e.target.value } : draft)} onPressEnter={() => renameLabelMutation.mutate()} maxLength={28} />
                ) : (
                  <span className="wb-tag-manager-name"><strong>{label.name}</strong><small>{labelUsage.get(id) || 0} 位联系人</small></span>
                )}
                <div className="wb-tag-manager-actions">
                  {editingTag ? (
                    <>
                      <Button size="small" type="primary" loading={renameLabelMutation.isPending} disabled={!tagEdit?.name.trim()} onClick={() => renameLabelMutation.mutate()}>保存</Button>
                      <Button size="small" onClick={() => setTagEdit(null)}>取消</Button>
                    </>
                  ) : (
                    <>
                      <Tooltip title="重命名"><Button type="text" className="wb-icon-button" icon={<EditOutlined />} aria-label={`重命名标签 ${label.name}`} onClick={() => setTagEdit({ id, name: String(label.name) })} /></Tooltip>
                      <Popconfirm title={`删除标签“${label.name}”？`} description="标签会从所有联系人上移除。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => deleteLabelMutation.mutateAsync(id)}>
                        <Button type="text" className="wb-icon-button" danger icon={<DeleteOutlined />} aria-label={`删除标签 ${label.name}`} />
                      </Popconfirm>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="wb-tag-manager-foot">
          <span>标签变更会同步到微信通讯录</span>
          <Button size="small" icon={<ReloadOutlined />} loading={refreshLabelMutation.isPending} onClick={() => refreshLabelMutation.mutate()}>同步标签</Button>
        </div>
      </Modal>
      <Modal open={Boolean(editing)} title={`编辑联系人 · ${editing ? contactDisplayName(editing) : ''}`} okText="保存" cancelText="取消" confirmLoading={saveMutation.isPending}
        onCancel={() => setEditing(null)} onOk={() => saveMutation.mutate()} destroyOnHidden width={500}>
        <div className="wb-social-form-grid">
          <div className="wb-form-field"><label>备注名</label><Input value={remark} onChange={(e) => setRemark(e.target.value)} maxLength={200} placeholder="留空显示原昵称" /></div>
          <div className="wb-form-field"><label>描述</label><Input.TextArea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} maxLength={500} placeholder="仅自己可见的描述" /></div>
          <div className="wb-form-field"><label>标签</label><Select mode="multiple" value={selectedLabels} onChange={setSelectedLabels} options={labels.map((l) => ({ value: l.id, label: l.name }))} placeholder="选择标签" allowClear /></div>
          <div className="wb-social-switch-list two-col">
            <label><span>星标朋友</span><Switch checked={starred} onChange={setStarred} /></label>
            <label><span>加入黑名单</span><Switch checked={blocked} onChange={setBlocked} /></label>
          </div>
        </div>
      </Modal>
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
    <button
      type="button"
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
    </button>
  );
}

function MomentsTab({ accountId, accountWxid }: { accountId: string; accountWxid: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const { openImage } = useImagePreview();
  const [author, setAuthor] = useState('');
  const [scope, setScope] = useState('all');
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
  const [commenting, setCommenting] = useState<JsonRecord | null>(null);
  const [commentText, setCommentText] = useState('');
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const loadingMoreRef = useRef(false);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['social', accountId] });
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
    queryKey: ['social', accountId, 'moments', author, scope],
    queryFn: ({ pageParam }) => api<JsonRecord>(`/api/moments?accountId=${encodeURIComponent(accountId)}&limit=12${author.trim() ? `&author=${encodeURIComponent(author.trim())}` : ''}${scope === 'pinned' ? '&pinned=1' : ''}${pageParam ? `&before=${encodeURIComponent(String(pageParam))}` : ''}`),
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
  }, [feedQuery.hasNextPage, feedQuery.isFetchingNextPage, feedQuery.data?.pages.length, author, scope]);
  const noticesQuery = useQuery({
    queryKey: ['social', accountId, 'moment-notices'],
    queryFn: () => api<JsonRecord>(`/api/moments/notices?accountId=${encodeURIComponent(accountId)}&limit=50`),
    enabled: noticesOpen,
  });
  const mutate = (fn: () => Promise<unknown>, success: string) => {
    void fn().then(() => { toast.success(success); refresh(); }).catch((e) => toast.error(err(e)));
  };
  const resetComposer = () => {
    setPostText(''); setPostLink(''); setPostArticle(''); setPostTitle('');
    setPostVisibility('public'); setPostAudience([]); setPostMentions([]);
    setPostImages([]); setPostVideo(null);
  };
  const publish = async () => {
    if (!postText.trim() && postImages.length === 0 && !postVideo && !postLink.trim() && !postArticle.trim()) {
      toast.warning('写点内容，或选择图片、视频、分享链接'); return;
    }
    if ((postVisibility === 'include' || postVisibility === 'exclude') && postAudience.length === 0) {
      toast.warning(postVisibility === 'include' ? '请选择可以看到这条动态的好友' : '请选择不可以看到这条动态的好友'); return;
    }
    setPublishing(true);
    try {
      const images: string[] = [];
      for (const file of postImages.slice(0, 9)) images.push(await uploadMedia(file, 'image'));
      const video = postVideo ? await uploadMedia(postVideo, 'video') : undefined;
      await api('/api/moments', {
        method: 'POST',
        body: {
          accountId,
          text: postText.trim() || undefined,
          link: postLink.trim() || undefined,
          article: postArticle.trim() || undefined,
          title: postTitle.trim() || undefined,
          images: images.length ? images : undefined,
          video,
          onlyMe: postVisibility === 'private',
          visibleTo: postVisibility === 'include' ? postAudience : undefined,
          hiddenFrom: postVisibility === 'exclude' ? postAudience : undefined,
          mentions: postMentions.slice(0, 10),
          idempotencyKey: uniqId(),
        },
      });
      toast.success('朋友圈已发布');
      setPostOpen(false); resetComposer(); refresh();
    } catch (e) { toast.error(err(e)); } finally { setPublishing(false); }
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
  const statusFeed = statusQuery.data?.feed ?? {};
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
  return (
    <div className="wb-social-body">
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            className="wb-moment-author-filter"
            value={author || undefined}
            onChange={(value) => setAuthor(value ? String(value) : '')}
            options={contactOptions}
            loading={contactsQuery.isLoading}
            placeholder="查看好友相册"
            style={{ width: 190 }}
          />
          <Segmented value={scope} onChange={(value) => setScope(String(value))} options={[{ value: 'all', label: '全部动态' }, { value: 'pinned', label: '置顶' }]} />
          {statusFeed.hasUnread ? <span className="wb-feed-unread-pill"><i />有新动态</span> : null}
        </div>
        <div className="wb-social-toolbar-right">
          <Badge count={unreadNotices} size="small" overflowCount={99}>
            <Button icon={<BellOutlined />} onClick={() => setNoticesOpen(true)}>互动消息</Button>
          </Badge>
          <Button type="primary" icon={<CameraOutlined />} onClick={() => { resetComposer(); setPostOpen(true); }}>发朋友圈</Button>
        </div>
      </div>
      {feedQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : feedQuery.isError ? <ErrorState error={feedQuery.error} onRetry={() => void feedQuery.refetch()} /> : feed.length === 0 ? (
        <div className="wb-social-empty-state">
          <span className="wb-empty-icon"><CameraOutlined /></span>
          <strong>{author || scope === 'pinned' ? '没有找到相关动态' : '朋友圈还是一张白纸'}</strong>
          <span>{author ? '换一位好友，或清除筛选查看全部动态。' : '记录这一刻，分享文字、照片和视频。'}</span>
          <Button type="primary" icon={<CameraOutlined />} onClick={() => { resetComposer(); setPostOpen(true); }}>发布第一条动态</Button>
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
            return (
              <article className="wb-moment-card" key={moment.id}>
                <header className="wb-moment-head">
                  <EntityAvatar name={moment.authorName || moment.author || '微信好友'} seed={String(moment.author || moment.id)} size={40} accountId={accountId} kind="contact" target={String(moment.author || '')} />
                  <div className="wb-moment-byline">
                    <div className="wb-moment-author">{displayPerson(moment.author, moment.authorName)}{moment.pinned ? <Tag bordered={false} color="green">置顶</Tag> : null}</div>
                    <div className="wb-moment-time">{formatSocialTime(moment.createdAt)}</div>
                  </div>
                  {isOwn ? (
                    <div className="wb-moment-own-actions">
                      <Tooltip title={moment.pinned ? '取消置顶' : '置顶'}>
                        <Button size="small" type="text" className={`wb-icon-button${moment.pinned ? ' active' : ''}`} icon={<PushpinOutlined />} aria-label={moment.pinned ? '取消置顶' : '置顶'} onClick={() => mutate(() => api(`/api/moments/${encodeURIComponent(moment.id)}/${moment.pinned ? 'unpin' : 'pin'}`, { method: 'POST', body: { accountId } }), moment.pinned ? '已取消置顶' : '已置顶')} />
                      </Tooltip>
                      <Popconfirm title="删除这条朋友圈？" description="删除后不可恢复。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => { void api(`/api/moments/${encodeURIComponent(moment.id)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }).then(() => { toast.success('已删除'); refresh(); }).catch((e) => toast.error(err(e))); }}>
                        <Tooltip title="删除"><Button size="small" type="text" className="wb-icon-button" danger icon={<DeleteOutlined />} aria-label="删除朋友圈" /></Tooltip>
                      </Popconfirm>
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
                      <Button
                        size="small"
                        type="link"
                        href={shareHref}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        title={`打开 ${linkHost(shareHref) || '原链接'}`}
                      >
                        查看
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                <div className="wb-moment-interactions">
                  <Button size="small" type="text" icon={moment.likedByMe ? <LikeFilled /> : <LikeOutlined />} onClick={() => mutate(() => api(`/api/moments/${encodeURIComponent(moment.id)}/${moment.likedByMe ? 'unlike' : 'like'}`, { method: 'POST', body: { accountId } }), moment.likedByMe ? '已取消点赞' : '已点赞')}>{moment.likedByMe ? '已赞' : '赞'}</Button>
                  <Button size="small" type="text" onClick={() => { setCommenting(moment); setCommentText(''); }}>评论</Button>
                  <Button size="small" type="text" icon={<DownloadOutlined />} onClick={() => void downloadMoment(String(moment.id))}>下载</Button>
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
                          {own && cid ? <Popconfirm title="删除这条评论？" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => mutate(() => api(`/api/moments/${encodeURIComponent(moment.id)}/comments/${encodeURIComponent(cid)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }), '评论已删除')}><Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label="删除评论" /></Popconfirm> : null}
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
            <Button size="small" onClick={loadMoreMoments}>加载失败，点击重试</Button>
          ) : feedQuery.isFetchingNextPage ? (
            <span><Spin size="small" /> 正在加载更多动态…</span>
          ) : feedQuery.hasNextPage ? (
            <Button size="small" onClick={loadMoreMoments}>加载更多动态</Button>
          ) : (
            <span>已经到底了 · 共 {feed.length} 条</span>
          )}
        </div>
        </>
      )}
      <Modal open={Boolean(commenting)} title="评论朋友圈" okText="发表评论" cancelText="取消" confirmLoading={false} okButtonProps={{ disabled: !commentText.trim() }}
        onCancel={() => setCommenting(null)} onOk={() => { if (!commenting || !commentText.trim()) return; const target = commenting; setCommenting(null); mutate(() => api(`/api/moments/${encodeURIComponent(target.id)}/comments`, { method: 'POST', body: { accountId, text: commentText.trim(), idempotencyKey: uniqId() } }), '评论已发表'); }} destroyOnHidden width={460}>
        <Input.TextArea autoFocus value={commentText} onChange={(e) => setCommentText(e.target.value)} rows={4} maxLength={1000} placeholder="写评论…" />
      </Modal>
      <Modal open={postOpen} title="发朋友圈" okText="发布" cancelText="取消" confirmLoading={publishing} onCancel={() => { setPostOpen(false); resetComposer(); }} onOk={() => void publish()} destroyOnHidden width={600}>
        <div className="wb-compose">
          <Input.TextArea className="wb-compose-text" autoFocus value={postText} onChange={(e) => setPostText(e.target.value)} rows={4} maxLength={4000} placeholder="这一刻的想法…" />
          <div className="wb-compose-media">
            <input ref={imageInputRef} type="file" accept="image/jpeg,image/png,image/bmp" multiple hidden onChange={(e: ChangeEvent<HTMLInputElement>) => { setPostImages(Array.from(e.target.files ?? []).slice(0, 9)); e.target.value = ''; }} />
            <input ref={videoInputRef} type="file" accept="video/mp4,video/quicktime,video/3gpp" hidden onChange={(e: ChangeEvent<HTMLInputElement>) => { setPostVideo(e.target.files?.[0] ?? null); e.target.value = ''; }} />
            <div className="wb-compose-media-buttons">
              <button type="button" className="wb-compose-media-tile" disabled={Boolean(postVideo)} onClick={() => imageInputRef.current?.click()}>
                <PictureOutlined /><span>图片{postImages.length ? ` · ${postImages.length}/9` : ''}</span>
              </button>
              <button type="button" className="wb-compose-media-tile" disabled={postImages.length > 0} onClick={() => videoInputRef.current?.click()}>
                <VideoCameraOutlined /><span>{postVideo ? '更换视频' : '视频'}</span>
              </button>
            </div>
            {postImages.length > 0 || postVideo ? (
              <div className="wb-social-files">
                {postImages.map((file, index) => <Tag key={`${file.name}-${index}`} closable onClose={() => setPostImages((arr) => arr.filter((_, i) => i !== index))}>{file.name}</Tag>)}
                {postVideo ? <Tag closable onClose={() => setPostVideo(null)}>{postVideo.name}</Tag> : null}
              </div>
            ) : null}
            <div className="wb-compose-hint">图片最多 9 张；视频支持 1–30 秒，与图片二选一。</div>
          </div>
          <div className="wb-compose-section">
            <div className="wb-compose-label">谁可以看</div>
            <Segmented
              block
              value={postVisibility}
              onChange={(value) => { const next = String(value); setPostVisibility(next); if (next !== 'include' && next !== 'exclude') setPostAudience([]); }}
              options={[{ value: 'public', label: '公开' }, { value: 'private', label: '仅自己' }, { value: 'include', label: '部分可见' }, { value: 'exclude', label: '不给谁看' }]}
            />
            {postVisibility === 'include' || postVisibility === 'exclude' ? (
              <Select
                mode="multiple"
                allowClear
                showSearch
                optionFilterProp="label"
                value={postAudience}
                onChange={(values) => setPostAudience(values.map(String))}
                options={contactOptions}
                loading={contactsQuery.isLoading}
                placeholder={postVisibility === 'include' ? '选择可以看到的好友' : '选择不可以看到的好友'}
                style={{ width: '100%' }}
              />
            ) : null}
          </div>
          <div className="wb-compose-section wb-compose-inline">
            <div className="wb-compose-label">提醒谁看</div>
            <Select
              mode="multiple"
              allowClear
              showSearch
              optionFilterProp="label"
              value={postMentions}
              onChange={(values) => setPostMentions(values.map(String).slice(0, 10))}
              options={contactOptions}
              loading={contactsQuery.isLoading}
              placeholder="选择要提醒的好友（可选）"
              style={{ flex: 1 }}
            />
          </div>
          <details className="wb-compose-extra">
            <summary><span><LinkOutlined /> 添加分享链接或公众号文章</span><small>可选</small></summary>
            <div className="wb-social-form-grid">
              <div className="wb-form-field"><label>分享链接（与公众号文章二选一）</label><Input value={postLink} onChange={(e) => { setPostLink(e.target.value); if (e.target.value) setPostArticle(''); }} placeholder="https://example.com/page" /></div>
              <div className="wb-form-field"><label>公众号文章链接（与分享链接二选一）</label><Input value={postArticle} onChange={(e) => { setPostArticle(e.target.value); if (e.target.value) setPostLink(''); }} placeholder="https://mp.weixin.qq.com/s/..." /></div>
              <div className="wb-form-field"><label>链接/文章标题（可选）</label><Input value={postTitle} onChange={(e) => setPostTitle(e.target.value)} maxLength={500} /></div>
            </div>
          </details>
        </div>
      </Modal>
      <Modal open={noticesOpen} title="朋友圈互动消息" footer={null} onCancel={() => setNoticesOpen(false)} destroyOnHidden width={520}>
        <div className="wb-social-modal-tools">
          <Button size="small" onClick={() => {
            void (async () => {
              try {
                await api('/api/moments/notices/read', { method: 'POST', body: { accountId } });
                await api('/api/moments/read', { method: 'POST', body: { accountId } });
                toast.success('已全部标为已读');
                refresh();
                void noticesQuery.refetch();
              } catch (e) { toast.error(err(e)); }
            })();
          }}>全部标为已读</Button>
        </div>
        {noticesQuery.isLoading ? <Spin /> : noticesQuery.isError ? <ErrorState error={noticesQuery.error} onRetry={() => void noticesQuery.refetch()} /> : (noticesQuery.data?.items ?? []).length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无互动消息" /> : (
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
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------- 群组
function GroupsTab({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const { openImage } = useImagePreview();
  const remarkLookup = useContactRemarkLookup(accountId);
  const [selectedGroup, setSelectedGroup] = useState<string>('');
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createMembers, setCreateMembers] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsDraft, setSettingsDraft] = useState({ name: '', myName: '', remark: '', announcement: '', joinApproval: false, savedToContacts: false });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  const listQuery = useQuery({
    queryKey: ['social', accountId, 'groups', search],
    queryFn: () => api<JsonRecord>(`/api/groups?accountId=${encodeURIComponent(accountId)}&limit=100${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''}`),
  });
  const groups: JsonRecord[] = listQuery.data?.items ?? [];
  const currentId = selectedGroup || (groups[0]?.id ? String(groups[0].id) : '');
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
  const callGroup = async (suffix: string, method: 'POST' | 'PUT' | 'DELETE' = 'POST', body: JsonRecord = {}, success?: string) => {
    if (!currentId) return;
    try {
      await api(`/api/groups/${encodeURIComponent(currentId)}${suffix}`, { method, body: { accountId, ...body } });
      if (success) toast.success(success);
      refresh();
    } catch (e) { toast.error(err(e)); }
  };
  const createGroup = async () => {
    const membersList = createMembers.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean);
    if (membersList.length < 2) { toast.warning('至少填写 2 个初始成员 wxid'); return; }
    try {
      const res = await api<JsonRecord>('/api/groups', { method: 'POST', body: { accountId, name: createName.trim() || undefined, members: membersList, idempotencyKey: uniqId() } });
      toast.success('群聊已创建'); setCreateOpen(false); setCreateName(''); setCreateMembers(''); refresh();
      if (res.groupId) setSelectedGroup(String(res.groupId));
    } catch (e) { toast.error(err(e)); }
  };
  const openQr = async () => {
    if (!currentId) return;
    try {
      const response = await fetch(`/api/groups/${encodeURIComponent(currentId)}/qr-code?accountId=${encodeURIComponent(accountId)}`);
      if (!response.ok) throw new Error(await responseErrorMessage(response));
      const blob = await response.blob();
      const dataUrl = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error('读取二维码失败')); reader.readAsDataURL(blob); });
      openImage(dataUrl, '群二维码', { width: 800, height: 800 });
    } catch (e) { toast.error(err(e)); }
  };
  const openSettings = () => {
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
    if (!currentId || !detailQuery.data) return;
    const nextName = settingsDraft.name.trim();
    const currentName = String(detail.displayName || detail.name || '').trim();
    if (!nextName && currentName) { toast.warning('群名称不能为空'); return; }
    const steps: Array<() => Promise<unknown>> = [];
    const request = (suffix: string, method: 'POST' | 'PUT' | 'DELETE', body: JsonRecord = {}) => () => api(`/api/groups/${encodeURIComponent(currentId)}${suffix}`, { method, body: { accountId, ...body } });
    if (nextName && nextName !== currentName) steps.push(request('/rename', 'POST', { name: nextName, idempotencyKey: uniqId() }));
    const currentMyName = String(detail.myDisplayName || detail.selfDisplayName || '');
    if (settingsDraft.myName.trim() !== currentMyName) steps.push(request('/my-name', 'PUT', { displayName: settingsDraft.myName.trim() }));
    if (settingsDraft.remark.trim() !== String(detail.remark || '')) {
      steps.push(request('/remark', 'PUT', settingsDraft.remark.trim() ? { remark: settingsDraft.remark.trim() } : { clear: true }));
    }
    if (settingsDraft.announcement.trim() !== String(detail.announcement || '')) {
      steps.push(settingsDraft.announcement.trim()
        ? request('/announcement', 'POST', { text: settingsDraft.announcement.trim(), idempotencyKey: uniqId() })
        : request('/announcement', 'DELETE'));
    }
    if (settingsDraft.joinApproval !== approvalOn) steps.push(request('/join-approval', 'PUT', { approval: settingsDraft.joinApproval ? 'on' : 'off' }));
    if (settingsDraft.savedToContacts !== savedToContacts) steps.push(request('/save-to-contacts', settingsDraft.savedToContacts ? 'POST' : 'DELETE'));
    if (steps.length === 0) { setSettingsOpen(false); toast.info('没有需要保存的改动'); return; }
    setSavingSettings(true);
    try {
      for (const step of steps) await step();
      toast.success('群设置已保存');
      setSettingsOpen(false);
      refresh();
    } catch (e) {
      toast.error(err(e));
      refresh();
    } finally { setSavingSettings(false); }
  };
  return (
    <div className="wb-social-body">
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <Input allowClear className="wb-social-search" prefix={<SearchOutlined />} placeholder="搜索群名称" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 260 }} />
          <span className="wb-social-count">{groups.length} 个群聊</span>
        </div>
        <div className="wb-social-toolbar-right">
          <Button icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>创建群聊</Button>
          <Button loading={syncing} onClick={() => { setSyncing(true); void api('/api/groups/sync', { method: 'POST', body: { accountId } }).then(() => { toast.success('群列表已同步'); refresh(); }).catch((e) => toast.error(err(e))).finally(() => setSyncing(false)); }}>同步群组</Button>
        </div>
      </div>
      {listQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} /> : groups.length === 0 ? (
        <div className="wb-social-empty-state">
          <span className="wb-empty-icon"><TeamOutlined /></span>
          <strong>还没有群聊</strong>
          <span>可以创建一个新群，或从微信同步已有群组。</span>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>创建群聊</Button>
        </div>
      ) : (
        <div className="wb-social-split">
          <div className="wb-social-side-list" aria-label="群聊列表">
            {groups.map((group) => (
              <button type="button" key={group.id} className={`wb-social-side-item${currentId === String(group.id) ? ' active' : ''}`} onClick={() => { setSelectedGroup(String(group.id)); setSettingsOpen(false); }}>
                <EntityAvatar name={groupDisplayName(group)} seed={group.id} size={36} accountId={accountId} kind="group" target={group.id} />
                <span className="wb-social-side-main">
                  <strong>{groupDisplayName(group)}</strong>
                  <small>{group.announcement ? truncate(String(group.announcement), 26) : '微信群聊'}</small>
                </span>
              </button>
            ))}
          </div>
          <div className="wb-social-detail">
            {!currentId ? <Empty description="选择一个群聊" /> : detailQuery.isLoading ? <Spin /> : detailQuery.isError ? <ErrorState error={detailQuery.error} onRetry={() => void detailQuery.refetch()} /> : (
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
                    <Button size="small" icon={<QrcodeOutlined />} onClick={() => void openQr()}>群二维码</Button>
                    <Button size="small" type="primary" icon={<SettingOutlined />} onClick={openSettings}>群设置</Button>
                  </div>
                </div>
                {detail.announcement ? <div className="wb-group-announcement"><strong>群公告</strong><div>{detail.announcement}</div></div> : null}
                <div className="wb-group-columns">
                  <section className="wb-group-section">
                    <div className="wb-group-section-head">
                      <div><strong>群成员</strong><span>{members.length}</span></div>
                      <Button size="small" icon={<PlusOutlined />} onClick={() => setPrompt({
                        title: '添加群成员', label: '成员 wxid（多个用逗号或换行分隔）', placeholder: 'wxid_a, wxid_b', multiline: true, okText: '添加成员',
                        onOk: async (value) => {
                          const ids = value.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean);
                          if (!ids.length) { toast.warning('请输入成员 wxid'); return; }
                          await callGroup('/members', 'POST', { members: ids, idempotencyKey: uniqId() }, '成员已添加');
                        },
                      })}>添加成员</Button>
                    </div>
                    {membersQuery.isLoading ? <div className="wb-inline-loading"><Spin size="small" /></div> : members.length === 0 ? <div className="wb-group-empty">暂无成员信息</div> : (
                      <div className="wb-group-member-list">
                        {members.map((member) => {
                          const uid = String(member.username || member.id || member.wxid || '');
                          const isOwner = Boolean(detail.ownerId && String(detail.ownerId) === uid);
                          const isAdmin = isOwner || admins.has(uid) || Boolean(member.isAdmin || member.isOwner);
                          const memberName = remarkLookup.get(uid) || member.displayName || member.roomDisplayName || member.nickname || uid;
                          return (
                            <div className="wb-group-member" key={uid || member.id}>
                              <EntityAvatar name={memberName} seed={uid} size={30} accountId={accountId} kind="contact" target={uid} />
                              <span className="wb-group-member-name">{memberName}{isAdmin ? <Tag bordered={false} color="gold">{isOwner ? '群主' : '管理员'}</Tag> : null}</span>
                              <div className="wb-group-member-actions">
                                {!isOwner ? (isAdmin
                                  ? <Button size="small" type="text" onClick={() => callGroup(`/admins/${encodeURIComponent(uid)}`, 'DELETE', {}, '已取消管理员')}>取消管理员</Button>
                                  : <Button size="small" type="text" onClick={() => callGroup('/admins', 'POST', { member: uid }, '已设为管理员')}>设为管理员</Button>) : null}
                                {!isOwner ? <Popconfirm title="移出这个群成员？" okText="移出" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => callGroup(`/members/${encodeURIComponent(uid)}`, 'DELETE', {}, '成员已移出')}><Button size="small" type="text" danger>移出</Button></Popconfirm> : null}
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
                      <Button size="small" icon={<PlusOutlined />} onClick={() => setPrompt({
                        title: '置顶一条消息', label: '消息 ID（可在消息页复制）', placeholder: '输入要置顶的消息 ID', okText: '置顶',
                        onOk: async (value) => {
                          if (!value.trim()) { toast.warning('请输入消息 ID'); return; }
                          await callGroup('/pins', 'POST', { messageId: value.trim() }, '消息已置顶');
                        },
                      })}>添加置顶</Button>
                    </div>
                    {pinsQuery.isLoading ? <div className="wb-inline-loading"><Spin size="small" /></div> : pins.length === 0 ? (
                      <div className="wb-group-empty"><PushpinOutlined /><span>还没有置顶消息</span></div>
                    ) : pins.map((pin) => (
                      <div className="wb-group-pin" key={pin.id || pin.pinId}>
                        <PushpinOutlined />
                        <span>{pin.text || pin.content || pin.messageId || pin.id || '置顶消息'}</span>
                        <Button size="small" type="text" danger onClick={() => callGroup(`/pins/${encodeURIComponent(String(pin.id || pin.pinId))}`, 'DELETE', {}, '已取消置顶')}>取消置顶</Button>
                      </div>
                    ))}
                  </section>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      <Modal open={createOpen} title="创建群聊" okText="创建" cancelText="取消" onCancel={() => setCreateOpen(false)} onOk={() => void createGroup()} destroyOnHidden width={480}>
        <div className="wb-social-form-grid">
          <div className="wb-form-field"><label>群名称（可选）</label><Input value={createName} onChange={(e) => setCreateName(e.target.value)} maxLength={200} placeholder="给新群起个名字" /></div>
          <div className="wb-form-field"><label>初始成员 wxid（2–40 个，逗号或换行分隔）</label><Input.TextArea value={createMembers} onChange={(e) => setCreateMembers(e.target.value)} rows={4} placeholder="wxid_a, wxid_b" /></div>
        </div>
      </Modal>
      <Modal open={settingsOpen} title="群设置" onCancel={() => setSettingsOpen(false)} destroyOnHidden width={540}
        footer={(
          <div className="wb-group-settings-footer">
            <Popconfirm title="退出这个群聊？" description="微信端会退出群聊，本地保留历史。" okText="退群" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => { setSettingsOpen(false); void callGroup('/leave', 'POST', { idempotencyKey: uniqId() }, '已退出群聊'); }}>
              <Button danger>退出群聊</Button>
            </Popconfirm>
            <span className="wb-group-settings-actions">
              <Button onClick={() => setSettingsOpen(false)}>取消</Button>
              <Button type="primary" loading={savingSettings} onClick={() => void saveSettings()}>保存设置</Button>
            </span>
          </div>
        )}>
        <div className="wb-group-settings-body">
          <div className="wb-form-field"><label>群名称</label><Input value={settingsDraft.name} onChange={(e) => setSettingsDraft((draft) => ({ ...draft, name: e.target.value }))} maxLength={200} placeholder="群聊名称" /></div>
          <div className="wb-group-settings-grid">
            <div className="wb-form-field"><label>我的群昵称</label><Input value={settingsDraft.myName} onChange={(e) => setSettingsDraft((draft) => ({ ...draft, myName: e.target.value }))} maxLength={200} placeholder="在本群显示的名字" /></div>
            <div className="wb-form-field"><label>群备注</label><Input value={settingsDraft.remark} onChange={(e) => setSettingsDraft((draft) => ({ ...draft, remark: e.target.value }))} maxLength={200} placeholder="仅自己可见" /></div>
          </div>
          <div className="wb-form-field"><label>群公告</label><Input.TextArea value={settingsDraft.announcement} onChange={(e) => setSettingsDraft((draft) => ({ ...draft, announcement: e.target.value }))} rows={3} maxLength={2000} placeholder="填写后会发布为新的群公告；清空保存则清除公告" /></div>
          <div className="wb-social-switch-list">
            <label><span><strong>入群审批</strong><small>新成员加入时需要管理员确认</small></span><Switch checked={settingsDraft.joinApproval} onChange={(value) => setSettingsDraft((draft) => ({ ...draft, joinApproval: value }))} /></label>
            <label><span><strong>保存到通讯录</strong><small>在通讯录的群聊中显示这个群</small></span><Switch checked={settingsDraft.savedToContacts} onChange={(value) => setSettingsDraft((draft) => ({ ...draft, savedToContacts: value }))} /></label>
          </div>
        </div>
      </Modal>
      <PromptModal state={prompt} onClose={() => setPrompt(null)} />
    </div>
  );
}
