import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Checkbox, Empty, Input, Modal, Popconfirm, Select, Spin, Switch, Tag, Tooltip } from 'antd';
import {
  BellOutlined, CameraOutlined, CheckOutlined, DeleteOutlined, DownloadOutlined, EditOutlined, LikeFilled, LikeOutlined,
  PictureOutlined, PlusOutlined, QrcodeOutlined, ReloadOutlined, SearchOutlined, SendOutlined, TeamOutlined, UserAddOutlined,
} from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime, formatShort } from '@/lib/format';
import { useAppState } from '@/state/AppState';
import { EntityAvatar, ErrorState, LoadingBlock, NoAccountState } from '@/components/ui';
import { useImagePreview } from '@/components/ImagePreview';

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

interface PromptState { title: string; label: string; initial?: string; multiline?: boolean; okText?: string; onOk: (value: string) => Promise<void> | void }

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
          ? <Input.TextArea autoFocus value={value} onChange={(e) => setValue(e.target.value)} rows={5} maxLength={4000} />
          : <Input autoFocus value={value} onChange={(e) => setValue(e.target.value)} onPressEnter={() => void submit()} maxLength={500} />}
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
          {tab === 'groups' && <GroupsTab accountId={accountId} accountWxid={account?.wxid ?? ''} />}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 好友申请
function FriendRequestsTab({ accountId, remoteReject }: { accountId: string; remoteReject: boolean }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [direction, setDirection] = useState('all');
  const [actionable, setActionable] = useState(false);
  const [query, setQuery] = useState('');
  const [accepting, setAccepting] = useState<JsonRecord | null>(null);
  const [privacy, setPrivacy] = useState({ chatsOnly: false, hideMyPosts: false, hideTheirPosts: false });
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
      if (remoteReject && res?.remoteRejected === true) toast.success('已向微信真实提交拒绝（verifyuser opcode 4）并清理本地申请');
      else toast.success('已本地拒绝并隐藏该申请（微信端不会收到拒绝通知）');
      refresh();
    },
    onError: (e) => toast.error(err(e)),
  });
  const cancelMutation = useMutation({
    mutationFn: (item: JsonRecord) => api(`/api/friend-requests/${encodeURIComponent(item.id)}/cancel`, {
      method: 'POST', body: { accountId, expectedVersion: item.version, idempotencyKey: uniqId() },
    }),
    onSuccess: () => { toast.success('已本地取消跟踪（微信端不会撤回申请）'); refresh(); },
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
  const items: JsonRecord[] = listQuery.data?.items ?? [];
  return (
    <div className="wb-social-body">
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <Select value={direction} onChange={setDirection} style={{ width: 120 }} options={[{ value: 'all', label: '全部方向' }, { value: 'incoming', label: '收到的' }, { value: 'outgoing', label: '发出的' }]} />
          <Tooltip title="仅显示当前可同意的收到申请"><Checkbox checked={actionable} onChange={(e) => setActionable(e.target.checked)}>仅待处理</Checkbox></Tooltip>
          <Input allowClear prefix={<SearchOutlined />} placeholder="搜索名字或验证消息" value={query} onChange={(e) => setQuery(e.target.value)} style={{ width: 220 }} />
          {typeof listQuery.data?.pendingIncomingCount === 'number' ? <span className="wb-social-count">待处理 {listQuery.data.pendingIncomingCount}</span> : null}
        </div>
        <div className="wb-social-toolbar-right">
          <Input prefix={<UserAddOutlined />} placeholder="搜索微信号/手机号发起好友申请" value={discover} onChange={(e) => setDiscover(e.target.value)} onPressEnter={() => void runSearch()} style={{ width: 270 }} allowClear />
          <Button icon={<SearchOutlined />} loading={searching} onClick={() => void runSearch()}>查找</Button>
          <Button icon={<ReloadOutlined />} onClick={() => void listQuery.refetch()} loading={listQuery.isFetching}>刷新</Button>
        </div>
      </div>
      {searchResults !== null ? (
        <div className="wb-social-search-results">
          <div className="wb-social-subhead"><span>查找结果</span><Button type="link" size="small" onClick={() => { setSearchResults(null); setDiscover(''); }}>收起</Button></div>
          {searchResults.length === 0 ? <div className="wb-social-empty">未找到可添加的用户</div> : searchResults.map((item, index) => (
            <div className="wb-social-row" key={item.recipientRef || item.id || index}>
              <EntityAvatar name={personName(item)} seed={String(item.username || item.recipientRef || index)} size={36} accountId={accountId} kind="contact" target={item.username || item.recipientRef || ''} />
              <div className="wb-social-row-main"><div className="wb-social-row-title">{personName(item)}</div><div className="wb-social-row-sub">{item.username || item.wxid || item.region || '发现联系人'}</div></div>
              <Button type="primary" size="small" icon={<UserAddOutlined />} disabled={!item.recipientRef} onClick={() => { setSendTarget(item); setSendMessage(''); setSendPrivacy({ chatsOnly: false, hideMyPosts: false, hideTheirPosts: false }); }}>发送申请</Button>
            </div>
          ))}
        </div>
      ) : null}
      {listQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} /> : items.length === 0 ? (
        <div className="wb-state"><Empty description="暂无好友申请" /></div>
      ) : (
        <div className="wb-social-list">
          {items.map((item) => {
            const incoming = item.direction === 'incoming';
            return (
              <div className="wb-social-row" key={item.id}>
                <EntityAvatar name={item.displayName || item.peerId || '好友申请'} seed={String(item.peerId || item.id)} size={42} accountId={accountId} kind="contact" target={item.peerId || ''} />
                <div className="wb-social-row-main">
                  <div className="wb-social-row-title">{item.displayName || item.peerId || '未知用户'}<Tag bordered={false} color={incoming ? 'green' : 'blue'}>{incoming ? '收到' : '发出'}</Tag>{item.actionable ? <Tag bordered={false} color="orange">待处理</Tag> : <Tag bordered={false}>{item.state || '已处理'}</Tag>}</div>
                  <div className="wb-social-row-sub">{item.message || '没有验证消息'}{item.updatedAt ? ` · ${formatSocialTime(item.updatedAt)}` : ''}</div>
                </div>
                <div className="wb-social-row-actions">
                  {incoming && item.actionable ? <Button type="primary" size="small" onClick={() => { setAccepting(item); setPrivacy({ chatsOnly: false, hideMyPosts: false, hideTheirPosts: false }); }}>同意</Button> : null}
                  {incoming && item.actionable ? (
                    <Popconfirm title={remoteReject ? '真实拒绝这条好友申请？' : '拒绝这条好友申请？'} description={remoteReject ? '将通过原生协议 verifyuser opcode 4 向微信服务端提交真实拒绝，成功后清理本地申请。' : '当前原生内核二进制不支持远端拒绝：此操作只清除本地申请并隐藏，不会向对方发送拒绝通知。'} okText={remoteReject ? '真实拒绝' : '本地拒绝'} cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => rejectMutation.mutateAsync(item)}>
                      <Button size="small" danger loading={rejectMutation.isPending}>拒绝</Button>
                    </Popconfirm>
                  ) : null}
                  {!incoming && item.actionable ? (
                    <Popconfirm title="取消这条申请跟踪？" description="原生内核不支持远端撤回申请，此操作仅清理本地记录。" okText="本地取消" cancelText="保留" onConfirm={() => cancelMutation.mutateAsync(item)}>
                      <Button size="small" loading={cancelMutation.isPending}>取消</Button>
                    </Popconfirm>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <Modal open={Boolean(accepting)} title="同意好友申请" okText="确认同意" cancelText="取消" confirmLoading={acceptMutation.isPending}
        onCancel={() => setAccepting(null)} onOk={() => accepting && acceptMutation.mutate(accepting)} destroyOnHidden width={460}>
        <div className="wb-social-note">同意“{accepting?.displayName || accepting?.peerId}”的好友申请。可设置关系隐私：</div>
        <div className="wb-social-switch-list">
          <label><span>仅聊天（对方看不到朋友圈）</span><Switch checked={privacy.chatsOnly} onChange={(v) => setPrivacy((p) => ({ ...p, chatsOnly: v }))} /></label>
          <label><span>不让对方看我的朋友圈</span><Switch checked={privacy.hideMyPosts} onChange={(v) => setPrivacy((p) => ({ ...p, hideMyPosts: v }))} /></label>
          <label><span>不看对方的朋友圈</span><Switch checked={privacy.hideTheirPosts} onChange={(v) => setPrivacy((p) => ({ ...p, hideTheirPosts: v }))} /></label>
        </div>
      </Modal>
      <Modal open={Boolean(sendTarget)} title="发送好友申请" okText="发送申请" cancelText="取消" confirmLoading={sendMutation.isPending}
        okButtonProps={{ disabled: !sendMessage.trim() }} onCancel={() => setSendTarget(null)} onOk={() => sendMutation.mutate()} destroyOnHidden width={480}>
        <div className="wb-social-note">向 {personName(sendTarget)} 发送好友申请</div>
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
  const [editing, setEditing] = useState<JsonRecord | null>(null);
  const [remark, setRemark] = useState('');
  const [description, setDescription] = useState('');
  const [selectedLabels, setSelectedLabels] = useState<Array<string | number>>([]);
  const [starred, setStarred] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [labelModal, setLabelModal] = useState<{ mode: 'create' | 'rename'; id?: number; name: string } | null>(null);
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
    onSuccess: () => { toast.success('联系人已删除'); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const syncMutation = useMutation({
    mutationFn: () => api('/api/contacts/sync', { method: 'POST', body: { accountId } }),
    onSuccess: () => { toast.success('联系人已同步'); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const labelMutation = useMutation({
    mutationFn: async () => {
      if (!labelModal || !labelModal.name.trim()) return;
      if (labelModal.mode === 'create') await api('/api/contact-labels', { method: 'POST', body: { accountId, name: labelModal.name.trim() } });
      else await api(`/api/contact-labels/${labelModal.id}`, { method: 'PATCH', body: { accountId, name: labelModal.name.trim() } });
    },
    onSuccess: () => { toast.success(labelModal?.mode === 'create' ? '标签已创建' : '标签已重命名'); setLabelModal(null); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const deleteLabelMutation = useMutation({
    mutationFn: (id: number) => api(`/api/contact-labels/${id}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('标签已删除'); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const refreshLabelMutation = useMutation({
    mutationFn: () => api('/api/contact-labels/refresh', { method: 'POST', body: { accountId } }),
    onSuccess: () => { toast.success('标签已刷新'); refresh(); },
    onError: (e) => toast.error(err(e)),
  });
  const labels: JsonRecord[] = labelsQuery.data?.items ?? [];
  const items: JsonRecord[] = listQuery.data?.items ?? [];
  const openEdit = (contact: JsonRecord) => {
    setEditing(contact);
    setRemark(contact.remark ?? '');
    setDescription(contact.description ?? '');
    setSelectedLabels(Array.isArray(contact.labels) ? contact.labels.map((l: any) => typeof l === 'object' ? l.id : l) : []);
    setStarred(Boolean(contact.starred));
    setBlocked(Boolean(contact.blocked));
  };
  return (
    <div className="wb-social-body">
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <Input allowClear prefix={<SearchOutlined />} placeholder="搜索联系人名字、备注、wxid" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 280 }} />
          <span className="wb-social-count">{items.length} 位联系人</span>
        </div>
        <div className="wb-social-toolbar-right">
          <Button onClick={() => setLabelModal({ mode: 'create', name: '' })} icon={<PlusOutlined />}>新建标签</Button>
          <Button onClick={() => refreshLabelMutation.mutate()} loading={refreshLabelMutation.isPending}>刷新标签</Button>
          <Button onClick={() => syncMutation.mutate()} loading={syncMutation.isPending} icon={<ReloadOutlined />}>同步通讯录</Button>
          <Button onClick={() => void listQuery.refetch()} loading={listQuery.isFetching}>刷新列表</Button>
        </div>
      </div>
      {(labels.length > 0 || labelModal) ? (
        <div className="wb-social-label-bar">
          <span className="wb-social-label-caption">标签</span>
          {labels.map((label) => (
            <span className="wb-social-label-chip" key={label.id}>
              {label.name}
              <button type="button" title="重命名" onClick={() => setLabelModal({ mode: 'rename', id: Number(label.id), name: String(label.name) })}><EditOutlined /></button>
              <Popconfirm title={`删除标签“${label.name}”？`} okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => deleteLabelMutation.mutateAsync(Number(label.id))}>
                <button type="button" title="删除"><DeleteOutlined /></button>
              </Popconfirm>
            </span>
          ))}
          {labelModal ? (
            <span className="wb-social-label-editor">
              <Input size="small" autoFocus value={labelModal.name} onChange={(e) => setLabelModal((m) => m ? { ...m, name: e.target.value } : m)} onPressEnter={() => labelMutation.mutate()} maxLength={36} placeholder="标签名称" />
              <Button size="small" type="primary" loading={labelMutation.isPending} onClick={() => labelMutation.mutate()}>保存</Button>
              <Button size="small" onClick={() => setLabelModal(null)}>取消</Button>
            </span>
          ) : null}
        </div>
      ) : null}
      {listQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} /> : items.length === 0 ? <div className="wb-state"><Empty description="没有匹配的联系人" /></div> : (
        <div className="wb-social-list">
          {items.map((item) => (
            <div className="wb-social-row" key={item.id}>
              <EntityAvatar name={item.displayName || item.nickname || item.id} seed={item.id} size={42} accountId={accountId} kind="contact" target={item.id} />
              <div className="wb-social-row-main">
                <div className="wb-social-row-title">{item.remark || item.displayName || item.id}
                  {item.starred ? <Tag bordered={false} color="gold">星标</Tag> : null}
                  {item.blocked ? <Tag bordered={false} color="red">已拉黑</Tag> : null}
                  {Array.isArray(item.labels) && item.labels.length ? item.labels.map((label: any) => <Tag bordered={false} key={typeof label === 'object' ? label.id : label}>{typeof label === 'object' ? label.name : (labels.find((l) => Number(l.id) === Number(label))?.name ?? label)}</Tag>) : null}
                </div>
                <div className="wb-social-row-sub">{item.displayName || item.nickname || item.alias || item.username || item.id}{item.signature ? ` · ${item.signature}` : ''}</div>
              </div>
              <div className="wb-social-row-actions">
                <Button size="small" icon={<EditOutlined />} onClick={() => openEdit(item)}>编辑</Button>
                <Popconfirm title="删除这个联系人？" description="将解除好友关系，聊天记录仍保留。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => removeMutation.mutateAsync(String(item.id))}>
                  <Button size="small" danger loading={removeMutation.isPending}>删除</Button>
                </Popconfirm>
              </div>
            </div>
          ))}
        </div>
      )}
      <Modal open={Boolean(editing)} title={`编辑联系人 · ${editing?.remark || editing?.displayName || editing?.id || ''}`} okText="保存" cancelText="取消" confirmLoading={saveMutation.isPending}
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
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [useThumb, setUseThumb] = useState(false);
  useEffect(() => { setFailed(false); setRetry(0); setUseThumb(false); }, [sourceKey]);
  // 原图偶发未缓存（409）时先无感回退到缩略图；缩略图也失败才延时重试一次，仍失败则收起破图。
  useEffect(() => {
    if (!failed || retry >= 1 || !useThumb) return;
    const timer = window.setTimeout(() => setRetry(1), 600);
    return () => window.clearTimeout(timer);
  }, [failed, retry, useThumb]);
  const url = `/api/moments/${encodeURIComponent(momentId)}/media/${mediaIndex}?accountId=${encodeURIComponent(accountId)}${useThumb ? '&thumb=1' : ''}${retry ? `&retry=${retry}` : ''}`;
  const handleImageError = () => {
    if (!useThumb && !isVideo) { setUseThumb(true); setRetry(0); return; }
    setFailed(true);
  };
  if (failed) {
    return (
      <div className={`wb-moment-media-fallback${single ? ' single' : ''}`} role="img" aria-label={isVideo ? '视频暂时无法显示' : '图片暂时无法显示'}>
        <PictureOutlined />
        <span>{isVideo ? '视频暂时无法播放' : '图片暂时无法显示'}</span>
      </div>
    );
  }
  if (isVideo) {
    return (
      <video
        className={single ? 'wb-moment-video single' : 'wb-moment-video'}
        src={url}
        poster={`${url}&thumb=1`}
        controls
        preload="metadata"
        playsInline
        onError={() => setFailed(true)}
      />
    );
  }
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
        onLoad={() => setFailed(false)}
      />
    </button>
  );
}

function MomentsTab({ accountId, accountWxid }: { accountId: string; accountWxid: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const { openImage } = useImagePreview();
  const [author, setAuthor] = useState('');
  const [onlyAuthor, setOnlyAuthor] = useState(false);
  const [onlyPinned, setOnlyPinned] = useState(false);
  const [postOpen, setPostOpen] = useState(false);
  const [noticesOpen, setNoticesOpen] = useState(false);
  const [postText, setPostText] = useState('');
  const [postLink, setPostLink] = useState('');
  const [postArticle, setPostArticle] = useState('');
  const [postTitle, setPostTitle] = useState('');
  const [postOnlyMe, setPostOnlyMe] = useState(false);
  const [postVisible, setPostVisible] = useState('');
  const [postHidden, setPostHidden] = useState('');
  const [postMentions, setPostMentions] = useState('');
  const [postImages, setPostImages] = useState<File[]>([]);
  const [postVideo, setPostVideo] = useState<File | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [commenting, setCommenting] = useState<JsonRecord | null>(null);
  const [commentText, setCommentText] = useState('');
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['social', accountId] });
  const statusQuery = useQuery({
    queryKey: ['social', accountId, 'moments-status'],
    queryFn: () => api<JsonRecord>(`/api/moments/status?accountId=${encodeURIComponent(accountId)}`),
    refetchInterval: 60_000,
  });
  const feedQuery = useQuery({
    queryKey: ['social', accountId, 'moments', onlyAuthor ? author : '', onlyPinned],
    queryFn: () => api<JsonRecord>(`/api/moments?accountId=${encodeURIComponent(accountId)}&limit=30${onlyAuthor && author.trim() ? `&author=${encodeURIComponent(author.trim())}` : ''}${onlyPinned ? '&pinned=1' : ''}`),
  });
  const noticesQuery = useQuery({
    queryKey: ['social', accountId, 'moment-notices'],
    queryFn: () => api<JsonRecord>(`/api/moments/notices?accountId=${encodeURIComponent(accountId)}&limit=50`),
    enabled: noticesOpen,
  });
  const mutate = (fn: () => Promise<unknown>, success: string) => {
    void fn().then(() => { toast.success(success); refresh(); }).catch((e) => toast.error(err(e)));
  };
  const publish = async () => {
    if (!postText.trim() && postImages.length === 0 && !postVideo && !postLink.trim() && !postArticle.trim()) { toast.warning('写点内容、分享链接/文章或选择图片/视频'); return; }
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
          onlyMe: postOnlyMe,
          visibleTo: postVisible.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean),
          hiddenFrom: postHidden.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean),
          mentions: postMentions.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean).slice(0, 10),
          idempotencyKey: uniqId(),
        },
      });
      toast.success('朋友圈已发布');
      setPostOpen(false); setPostText(''); setPostLink(''); setPostArticle(''); setPostTitle(''); setPostImages([]); setPostVideo(null); setPostOnlyMe(false); setPostVisible(''); setPostHidden(''); setPostMentions('');
      refresh();
    } catch (e) { toast.error(err(e)); } finally { setPublishing(false); }
  };
  const feed: JsonRecord[] = feedQuery.data?.items ?? [];
  const statusFeed = statusQuery.data?.feed ?? {};
  const unreadNotices = Number(statusQuery.data?.unreadNoticeCount ?? 0);
  const downloadMoment = async (id: string) => {
    try {
      const response = await fetch('/api/moments/download', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId, ids: [id] }) });
      if (!response.ok) throw new Error('下载失败');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = `moment-${id}.zip`; document.body.appendChild(link); link.click(); link.remove();
      URL.revokeObjectURL(url);
      toast.success('已开始下载');
    } catch (e) { toast.error(err(e)); }
  };
  const openArticle = async (id: string) => {
    try {
      const res = await api<JsonRecord>(`/api/moments/${encodeURIComponent(id)}/article?accountId=${encodeURIComponent(accountId)}`);
      const text = typeof res.markdown === 'string' ? res.markdown : JSON.stringify(res, null, 2);
      Modal.info({ title: '公众号文章', width: 720, content: <pre className="wb-social-article">{text}</pre>, okText: '关闭' });
    } catch (e) { toast.error(err(e)); }
  };
  return (
    <div className="wb-social-body">
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <span className="wb-social-count">朋友圈{statusFeed.hasUnread ? ' · 有新动态' : ''}</span>
          <Input allowClear prefix={<SearchOutlined />} placeholder="输入 wxid 查看某人的相册" value={author} onChange={(e) => setAuthor(e.target.value)} style={{ width: 240 }} />
          <Checkbox checked={onlyAuthor} onChange={(e) => setOnlyAuthor(e.target.checked)}>只看该好友相册</Checkbox>
          <Checkbox checked={onlyPinned} onChange={(e) => setOnlyPinned(e.target.checked)}>只看置顶</Checkbox>
        </div>
        <div className="wb-social-toolbar-right">
          <Button icon={<BellOutlined />} onClick={() => setNoticesOpen(true)}>消息{unreadNotices > 0 ? ` (${unreadNotices})` : ''}</Button>
          <Button icon={<ReloadOutlined />} onClick={() => { void feedQuery.refetch(); void statusQuery.refetch(); }} loading={feedQuery.isFetching}>刷新</Button>
          <Button type="primary" icon={<CameraOutlined />} onClick={() => setPostOpen(true)}>发朋友圈</Button>
        </div>
      </div>
      {feedQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : feedQuery.isError ? <ErrorState error={feedQuery.error} onRetry={() => void feedQuery.refetch()} /> : feed.length === 0 ? <div className="wb-state"><Empty description="暂无朋友圈动态" /></div> : (
        <div className="wb-moments-grid">
          {feed.map((moment) => {
            const isOwn = Boolean(accountWxid && moment.author === accountWxid);
            const media: JsonRecord[] = Array.isArray(moment.media) ? moment.media : [];
            const comments: JsonRecord[] = Array.isArray(moment.comments) ? moment.comments : [];
            const likes: any[] = Array.isArray(moment.likes) ? moment.likes : [];
            return (
              <article className="wb-moment-card" key={moment.id}>
                <header className="wb-moment-head">
                  <EntityAvatar name={moment.authorName || moment.author || '微信好友'} seed={String(moment.author || moment.id)} size={40} accountId={accountId} kind="contact" target={String(moment.author || '')} />
                  <div className="wb-moment-byline">
                    <div className="wb-moment-author">{moment.authorName || moment.author}{isOwn ? <Tag bordered={false} color="green">我</Tag> : null}{moment.pinned ? <Tag bordered={false}>置顶</Tag> : null}</div>
                    <div className="wb-moment-time">{formatSocialTime(moment.createdAt)}</div>
                  </div>
                  {isOwn ? (
                    <div className="wb-moment-own-actions">
                      <Button size="small" type="text" onClick={() => mutate(() => api(`/api/moments/${encodeURIComponent(moment.id)}/${moment.pinned ? 'unpin' : 'pin'}`, { method: 'POST', body: { accountId } }), moment.pinned ? '已取消置顶' : '已置顶')}>{moment.pinned ? '取消置顶' : '置顶'}</Button>
                      <Popconfirm title="删除这条朋友圈？" description="删除后不可恢复。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => { void api(`/api/moments/${encodeURIComponent(moment.id)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }).then(() => { toast.success('已删除'); refresh(); }).catch((e) => toast.error(err(e))); }}>
                        <Button size="small" type="text" danger icon={<DeleteOutlined />}>删除</Button>
                      </Popconfirm>
                    </div>
                  ) : null}
                </header>
                {moment.text ? <div className="wb-moment-text">{moment.text}</div> : null}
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
                    <span>{moment.share.title || moment.share.sourceName || '分享内容'}</span>
                    {moment.share.url ? <Button size="small" type="link" onClick={() => void openArticle(String(moment.id))}>查看</Button> : null}
                  </div>
                ) : null}
                <div className="wb-moment-interactions">
                  <Button size="small" type="text" icon={moment.likedByMe ? <LikeFilled /> : <LikeOutlined />} onClick={() => mutate(() => api(`/api/moments/${encodeURIComponent(moment.id)}/${moment.likedByMe ? 'unlike' : 'like'}`, { method: 'POST', body: { accountId } }), moment.likedByMe ? '已取消点赞' : '已点赞')}>{moment.likedByMe ? '已赞' : '赞'}</Button>
                  <Button size="small" type="text" onClick={() => { setCommenting(moment); setCommentText(''); }}>评论</Button>
                  <Button size="small" type="text" icon={<DownloadOutlined />} onClick={() => void downloadMoment(String(moment.id))}>下载</Button>
                  <span className="wb-moment-counts">{likes.length ? `赞 ${likes.length}` : ''}{likes.length && comments.length ? ' · ' : ''}{comments.length ? `评论 ${comments.length}` : ''}</span>
                </div>
                {likes.length > 0 ? <div className="wb-moment-likes"><LikeOutlined /> {likes.map((like) => personName(like)).join('、')}</div> : null}
                {comments.length > 0 ? (
                  <div className="wb-moment-comments">
                    {comments.map((comment, index) => {
                      const cid = comment.commentId || comment.id || '';
                      const own = Boolean(accountWxid && (comment.author === accountWxid || comment.fromUsername === accountWxid));
                      return (
                        <div className="wb-moment-comment" key={cid || index}>
                          <span className="wb-moment-comment-author">{comment.authorName || comment.fromNickname || comment.author || '好友'}{comment.replyTo ? ` 回复 ${comment.replyToName || comment.replyTo}` : ''}：</span>
                          <span>{comment.text || comment.content || ''}</span>
                          {own && cid ? <Popconfirm title="删除这条评论？" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => mutate(() => api(`/api/moments/${encodeURIComponent(moment.id)}/comments/${encodeURIComponent(cid)}?accountId=${encodeURIComponent(accountId)}`, { method: 'DELETE' }), '评论已删除')}><Button type="text" size="small" danger icon={<DeleteOutlined />} /></Popconfirm> : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
      <Modal open={Boolean(commenting)} title="评论朋友圈" okText="发表评论" cancelText="取消" confirmLoading={false} okButtonProps={{ disabled: !commentText.trim() }}
        onCancel={() => setCommenting(null)} onOk={() => { if (!commenting || !commentText.trim()) return; const target = commenting; setCommenting(null); mutate(() => api(`/api/moments/${encodeURIComponent(target.id)}/comments`, { method: 'POST', body: { accountId, text: commentText.trim(), idempotencyKey: uniqId() } }), '评论已发表'); }} destroyOnHidden width={460}>
        <Input.TextArea autoFocus value={commentText} onChange={(e) => setCommentText(e.target.value)} rows={4} maxLength={1000} placeholder="写评论…" />
      </Modal>
      <Modal open={postOpen} title="发朋友圈" okText="发布" cancelText="取消" confirmLoading={publishing} onCancel={() => setPostOpen(false)} onOk={() => void publish()} destroyOnHidden width={560}>
        <div className="wb-social-form-grid">
          <Input.TextArea autoFocus value={postText} onChange={(e) => setPostText(e.target.value)} rows={4} maxLength={4000} placeholder="这一刻的想法…" />
          <div className="wb-form-field"><label>分享链接（网页链接，与公众号文章二选一）</label><Input value={postLink} onChange={(e) => { setPostLink(e.target.value); if (e.target.value) setPostArticle(''); }} placeholder="https://example.com/page" /></div>
          <div className="wb-form-field"><label>公众号文章链接（仅 mp.weixin.qq.com，与分享链接二选一）</label><Input value={postArticle} onChange={(e) => { setPostArticle(e.target.value); if (e.target.value) setPostLink(''); }} placeholder="https://mp.weixin.qq.com/s/..." /></div>
          <div className="wb-form-field"><label>链接/文章标题（可选）</label><Input value={postTitle} onChange={(e) => setPostTitle(e.target.value)} maxLength={500} /></div>
          {postImages.length > 0 ? <div className="wb-social-files">{postImages.map((f, i) => <Tag key={i} closable onClose={() => setPostImages((arr) => arr.filter((_, idx) => idx !== i))}>{f.name}</Tag>)}</div> : null}
          {postVideo ? <Tag closable onClose={() => setPostVideo(null)}>{postVideo.name}</Tag> : null}
          <div className="wb-social-upload-buttons">
            <input ref={imageInputRef} type="file" accept="image/jpeg,image/png,image/bmp" multiple hidden onChange={(e: ChangeEvent<HTMLInputElement>) => { setPostImages(Array.from(e.target.files ?? []).slice(0, 9)); e.target.value = ''; }} />
            <input ref={videoInputRef} type="file" accept="video/mp4,video/quicktime,video/3gpp" hidden onChange={(e: ChangeEvent<HTMLInputElement>) => { setPostVideo(e.target.files?.[0] ?? null); e.target.value = ''; }} />
            <Button icon={<CameraOutlined />} onClick={() => imageInputRef.current?.click()} disabled={Boolean(postVideo)}>选择图片（最多 9 张）</Button>
            <Button onClick={() => videoInputRef.current?.click()} disabled={postImages.length > 0}>选择视频（1–30 秒）</Button>
          </div>
          <div className="wb-social-switch-list two-col">
            <label><span>仅自己可见</span><Switch checked={postOnlyMe} onChange={setPostOnlyMe} /></label>
          </div>
          {!postOnlyMe ? (
            <>
              <div className="wb-form-field"><label>谁可以看（wxid，逗号分隔，留空公开）</label><Input value={postVisible} onChange={(e) => setPostVisible(e.target.value)} placeholder="例如 wxid_a,wxid_b" /></div>
              <div className="wb-form-field"><label>不给谁看（wxid，逗号分隔）</label><Input value={postHidden} onChange={(e) => setPostHidden(e.target.value)} placeholder="例如 wxid_c" /></div>
              <div className="wb-form-field"><label>提醒谁看（@ 最多 10 位 wxid）</label><Input value={postMentions} onChange={(e) => setPostMentions(e.target.value)} placeholder="例如 wxid_a,wxid_b" /></div>
            </>
          ) : null}
        </div>
      </Modal>
      <Modal open={noticesOpen} title="朋友圈消息" footer={null} onCancel={() => setNoticesOpen(false)} destroyOnHidden width={520}>
        <div className="wb-social-modal-tools">
          <Button size="small" onClick={() => { void api('/api/moments/notices/read', { method: 'POST', body: { accountId } }).then(() => { toast.success('已全部标记为已读'); refresh(); void noticesQuery.refetch(); }).catch((e) => toast.error(err(e))); }}>全部标为已读</Button>
          <Button size="small" onClick={() => { void api('/api/moments/read', { method: 'POST', body: { accountId } }).then(() => { refresh(); }).catch((e) => toast.error(err(e))); }}>标记动态已读</Button>
        </div>
        {noticesQuery.isLoading ? <Spin /> : noticesQuery.isError ? <ErrorState error={noticesQuery.error} onRetry={() => void noticesQuery.refetch()} /> : (noticesQuery.data?.items ?? []).length === 0 ? <Empty description="暂无消息" /> : (
          <div className="wb-social-notice-list">
            {(noticesQuery.data?.items ?? []).map((notice: JsonRecord, index: number) => (
              <div className="wb-social-notice-row" key={notice.id || index}>
                <strong>{notice.authorName || notice.fromNickname || notice.author || '好友'}</strong>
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
function GroupsTab({ accountId, accountWxid }: { accountId: string; accountWxid: string }) {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const { openImage } = useImagePreview();
  const [selectedGroup, setSelectedGroup] = useState<string>('');
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createMembers, setCreateMembers] = useState('');
  const [addMember, setAddMember] = useState('');
  const [addAdmin, setAddAdmin] = useState('');
  const [pinMessageId, setPinMessageId] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [prompt, setPrompt] = useState<PromptState | null>(null);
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
      if (!response.ok) throw new Error('群二维码获取失败');
      const blob = await response.blob();
      const dataUrl = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error('读取二维码失败')); reader.readAsDataURL(blob); });
      openImage(dataUrl, '群二维码', { width: 800, height: 800 });
    } catch (e) { toast.error(err(e)); }
  };
  return (
    <div className="wb-social-body">
      <div className="wb-social-toolbar">
        <div className="wb-social-toolbar-left">
          <Input allowClear prefix={<SearchOutlined />} placeholder="搜索群名称" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 260 }} />
          <span className="wb-social-count">{groups.length} 个群聊</span>
        </div>
        <div className="wb-social-toolbar-right">
          <Button icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>创建群聊</Button>
          <Button loading={syncing} onClick={() => { setSyncing(true); void api('/api/groups/sync', { method: 'POST', body: { accountId } }).then(() => { toast.success('群列表已同步'); refresh(); }).catch((e) => toast.error(err(e))).finally(() => setSyncing(false)); }}>同步群组</Button>
          <Button icon={<ReloadOutlined />} onClick={() => void listQuery.refetch()} loading={listQuery.isFetching}>刷新</Button>
        </div>
      </div>
      {listQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : listQuery.isError ? <ErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} /> : groups.length === 0 ? <div className="wb-state"><Empty description="暂无群聊" /></div> : (
        <div className="wb-social-split">
          <div className="wb-social-side-list">
            {groups.map((group) => (
              <button type="button" key={group.id} className={`wb-social-side-item${currentId === group.id ? ' active' : ''}`} onClick={() => setSelectedGroup(String(group.id))}>
                <EntityAvatar name={group.displayName || group.id} seed={group.id} size={34} accountId={accountId} kind="group" target={group.id} />
                <span className="wb-social-side-main"><strong>{detailQuery.data && currentId === group.id ? detail.displayName || group.displayName : group.displayName || group.id}</strong><small>{group.id}</small></span>
              </button>
            ))}
          </div>
          <div className="wb-social-detail">
            {!currentId ? <Empty description="选择群聊" /> : detailQuery.isLoading ? <Spin /> : detailQuery.isError ? <ErrorState error={detailQuery.error} onRetry={() => void detailQuery.refetch()} /> : (
              <>
                <div className="wb-group-head">
                  <div><h2>{detail.displayName || detail.name || currentId}</h2><div className="wb-social-row-sub">{currentId}{detail.remark ? ` · 备注：${detail.remark}` : ''}{detail.joinApproval !== undefined ? ` · 入群审批：${approvalOn ? '开' : '关'}` : ''}</div></div>
                  <div className="wb-social-row-actions">
                    <Button size="small" icon={<QrcodeOutlined />} onClick={() => void openQr()}>群二维码</Button>
                    <Button size="small" onClick={() => { void api(`/api/groups/${encodeURIComponent(currentId)}/refresh`, { method: 'POST', body: { accountId } }).then(() => { toast.success('群信息已刷新'); refresh(); }).catch((e) => toast.error(err(e))); }}>刷新详情</Button>
                    <Popconfirm title="退出这个群聊？" description="微信端会退出群聊，本地保留历史。" okText="退群" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => callGroup('/leave', 'POST', { idempotencyKey: uniqId() }, '已退出群聊')}>
                      <Button size="small" danger>退群</Button>
                    </Popconfirm>
                  </div>
                </div>
                <div className="wb-group-actions">
                  <Button size="small" icon={<EditOutlined />} onClick={() => setPrompt({ title: '修改群名称', label: '群名称', initial: String(detail.displayName || ''), onOk: (value) => callGroup('/rename', 'POST', { name: value.trim(), idempotencyKey: uniqId() }, '群名称已修改') })}>改群名</Button>
                  <Button size="small" onClick={() => setPrompt({ title: '我的群昵称', label: '在本群的昵称', initial: String(detail.myDisplayName || detail.selfDisplayName || ''), onOk: (value) => callGroup('/my-name', 'PUT', { displayName: value.trim() }, '群昵称已修改') })}>我的群昵称</Button>
                  <Button size="small" onClick={() => setPrompt({ title: '群备注', label: '仅自己可见的群备注（留空清除）', initial: String(detail.remark || ''), onOk: (value) => callGroup('/remark', 'PUT', value.trim() ? { remark: value.trim() } : { clear: true }, '群备注已保存') })}>群备注</Button>
                  <Button size="small" onClick={() => setPrompt({ title: '发布群公告', label: '公告内容', initial: String(detail.announcement || ''), multiline: true, onOk: (value) => callGroup('/announcement', 'POST', { text: value.trim(), idempotencyKey: uniqId() }, '群公告已发布') })}>群公告</Button>
                  {detail.announcement ? <Popconfirm title="清除群公告？" okText="清除" cancelText="取消" onConfirm={() => callGroup('/announcement', 'DELETE', {}, '群公告已清除')}><Button size="small">清除公告</Button></Popconfirm> : null}
                  <Button size="small" onClick={() => callGroup('/join-approval', 'PUT', { approval: approvalOn ? 'off' : 'on' }, approvalOn ? '已关闭入群审批' : '已开启入群审批')}>入群审批：{approvalOn ? '开' : '关'}</Button>
                  <Button size="small" onClick={() => callGroup('/save-to-contacts', 'POST', {}, '已保存到通讯录群聊')}>保存到通讯录</Button>
                  <Button size="small" onClick={() => callGroup('/save-to-contacts', 'DELETE', {}, '已从通讯录群聊移除')}>移除通讯录显示</Button>
                </div>
                {detail.announcement ? <div className="wb-group-announcement"><strong>群公告</strong><div>{detail.announcement}</div></div> : null}
                <div className="wb-group-columns">
                  <section>
                    <div className="wb-social-subhead"><span>群成员 {members.length}</span></div>
                    <div className="wb-group-inline-add"><Input size="small" value={addMember} onChange={(e) => setAddMember(e.target.value)} placeholder="成员 wxid" /><Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => { const ids = addMember.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean); if (!ids.length) return; void callGroup('/members', 'POST', { members: ids, idempotencyKey: uniqId() }, '成员已添加').then(() => setAddMember('')); }}>添加</Button></div>
                    {membersQuery.isLoading ? <Spin size="small" /> : members.map((member) => {
                      const uid = String(member.username || member.id || member.wxid || '');
                      const isAdmin = admins.has(uid) || Boolean(member.isAdmin || member.isOwner);
                      return (
                        <div className="wb-group-member" key={uid || member.id}>
                          <EntityAvatar name={member.displayName || member.nickname || uid} seed={uid} size={28} accountId={accountId} kind="contact" target={uid} />
                          <span className="wb-group-member-name">{member.displayName || member.roomDisplayName || member.nickname || uid}{isAdmin ? <Tag bordered={false} color="gold">管理员</Tag> : null}</span>
                          <div className="wb-group-member-actions">
                            {!isAdmin ? <Button size="small" type="text" onClick={() => callGroup('/admins', 'POST', { member: uid }, '已设为管理员')}>设为管理员</Button> : <Button size="small" type="text" onClick={() => callGroup(`/admins/${encodeURIComponent(uid)}`, 'DELETE', {}, '已取消管理员')}>取消管理员</Button>}
                            <Popconfirm title="移出这个群成员？" okText="移出" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => callGroup(`/members/${encodeURIComponent(uid)}`, 'DELETE', {}, '成员已移出')}><Button size="small" type="text" danger>移出</Button></Popconfirm>
                          </div>
                        </div>
                      );
                    })}
                  </section>
                  <section>
                    <div className="wb-social-subhead"><span>群置顶</span></div>
                    <div className="wb-group-inline-add"><Input size="small" value={pinMessageId} onChange={(e) => setPinMessageId(e.target.value)} placeholder="消息 ID（来自消息列表）" /><Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => { if (!pinMessageId.trim()) return; void callGroup('/pins', 'POST', { messageId: pinMessageId.trim() }, '消息已置顶').then(() => setPinMessageId('')); }}>置顶</Button></div>
                    {pinsQuery.isLoading ? <Spin size="small" /> : pins.length === 0 ? <div className="wb-social-empty">暂无置顶消息</div> : pins.map((pin) => (
                      <div className="wb-group-pin" key={pin.id || pin.pinId}>
                        <span>{pin.text || pin.content || pin.messageId || pin.id || '置顶消息'}</span>
                        <Button size="small" type="text" danger onClick={() => callGroup(`/pins/${encodeURIComponent(String(pin.id || pin.pinId))}`, 'DELETE', {}, '已取消置顶')}>取消</Button>
                      </div>
                    ))}
                  </section>
                </div>
                <div className="wb-group-inline-add" style={{ marginTop: 16 }}>
                  <Tag bordered={false}>当前账号 {accountWxid || '—'}</Tag>
                  <Input size="small" value={addAdmin} onChange={(e) => setAddAdmin(e.target.value)} placeholder="要设为管理员的成员 wxid" style={{ width: 220 }} />
                  <Button size="small" onClick={() => { if (!addAdmin.trim()) return; void callGroup('/admins', 'POST', { member: addAdmin.trim() }, '已设为管理员').then(() => setAddAdmin('')); }}>添加管理员</Button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      <Modal open={createOpen} title="创建群聊" okText="创建" cancelText="取消" onCancel={() => setCreateOpen(false)} onOk={() => void createGroup()} destroyOnHidden width={480}>
        <div className="wb-social-form-grid">
          <div className="wb-form-field"><label>群名称（可选）</label><Input value={createName} onChange={(e) => setCreateName(e.target.value)} maxLength={200} /></div>
          <div className="wb-form-field"><label>初始成员 wxid（2–40 个，逗号或换行分隔）</label><Input.TextArea value={createMembers} onChange={(e) => setCreateMembers(e.target.value)} rows={4} placeholder="wxid_a, wxid_b" /></div>
        </div>
      </Modal>
      <PromptModal state={prompt} onClose={() => setPrompt(null)} />
    </div>
  );
}
