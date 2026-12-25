import { useEffect, useMemo, useState } from 'react';
import { Button, Drawer, Segmented, Spin, Tag } from 'antd';
import { formatClock, formatRelative, truncate } from '@/lib/format';
import type { AgentMessage, AgentRun, AgentToolInfo } from '@/lib/types';
import { EmptyState, EntityAvatar, ErrorState } from '@/components/ui';

export const TOOL_TITLES: Record<string, string> = {
  read: '读取文件',
  write: '写入文件',
  edit: '编辑文件',
  apply_patch: '应用补丁',
  glob: '查找文件',
  grep: '搜索内容',
  web_fetch: '读取网页',
  bash: '终端命令',
  wx_send_message: '发送微信消息',
  wx_reply_message: '引用回复消息',
  wx_list_stickers: '查看表情包',
  wx_send_sticker: '发送表情包',
  wx_get_chat_info: '查看会话信息',
  wx_set_chat_state: '设置会话状态',
  wx_get_group_members: '查看群成员',
  wx_recall_message: '撤回消息',
  wx_list_conversations: '查看微信会话',
  wx_get_messages: '读取微信消息',
  wx_get_media: '下载微信附件',
  wx_get_user_profile: '查看用户画像',
  wx_remember: '保存长期记忆',
  wx_update_profile: '更新用户画像',
  wx_send_image: '发送图片',
  wx_send_file: '发送文件',
  wx_send_voice: '发送语音',
  wx_send_video: '发送视频',
};

const RUN_STATUS: Record<AgentRun['status'], { label: string; color: string }> = {
  queued: { label: '排队中', color: 'default' },
  running: { label: '执行中', color: 'processing' },
  completed: { label: '已完成', color: 'success' },
  failed: { label: '失败', color: 'error' },
};

function dayLabel(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

type ActivityTool = { id: string; name: string; ok: boolean; output: string };
type DisplayItem =
  | { type: 'day'; key: string; label: string }
  | { type: 'message'; key: string; message: AgentMessage }
  | { type: 'activity'; key: string; tools: ActivityTool[] };

function buildDisplayItems(messages: AgentMessage[]): DisplayItem[] {
  const items: DisplayItem[] = [];
  let lastDay = '';
  let toolBuffer: ActivityTool[] = [];
  let activitySeq = 0;
  const flushTools = () => {
    const tools = toolBuffer.filter((tool) => tool.name);
    if (tools.length > 0) items.push({ type: 'activity', key: `activity-${activitySeq++}`, tools });
    toolBuffer = [];
  };
  for (const message of messages) {
    if (message.role === 'assistant' && message.toolCalls.length > 0) {
      for (const call of message.toolCalls) {
        toolBuffer.push({ id: call.id, name: call.function.name, ok: true, output: '' });
      }
      if (message.content.trim()) {
        const label = dayLabel(message.createdAt);
        if (label !== lastDay) {
          items.push({ type: 'day', key: `day-${message.id}`, label });
          lastDay = label;
        }
        items.push({ type: 'message', key: message.id, message });
      }
      continue;
    }
    if (message.role === 'tool') {
      const existing = toolBuffer.find((tool) => tool.id && tool.id === message.toolCallId);
      const tool: ActivityTool = {
        id: message.toolCallId || `${message.id}-tool`,
        name: message.name || existing?.name || '工具调用',
        ok: !/^Error:/i.test(message.content) && !message.content.startsWith('Error：'),
        output: message.content,
      };
      if (existing) Object.assign(existing, tool);
      else toolBuffer.push(tool);
      continue;
    }
    if (message.role === 'assistant' && !message.content.trim()) continue;
    if (message.role === 'assistant' || message.role === 'user') {
      flushTools();
      const label = dayLabel(message.createdAt);
      if (label !== lastDay) {
        items.push({ type: 'day', key: `day-${message.id}`, label });
        lastDay = label;
      }
      items.push({ type: 'message', key: message.id, message });
    }
  }
  flushTools();
  return items;
}

interface AgentTranscriptProps {
  messages: AgentMessage[];
  pending: boolean;
  hasSession: boolean;
  loading: boolean;
  error: unknown | null;
  onRetry: () => void;
  accountId: string;
  agentName: string;
  contactName: string;
  contactKind: 'contact' | 'group';
  conversationId: string;
}

export function AgentTranscript({
  messages,
  pending,
  hasSession,
  loading,
  error,
  onRetry,
  accountId,
  agentName,
  contactName,
  contactKind,
  conversationId,
}: AgentTranscriptProps) {
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  useEffect(() => setExpandedTools({}), [conversationId]);
  const displayItems = useMemo(() => buildDisplayItems(messages), [messages]);

  if (loading) {
    return <div className="wb-center-pad"><Spin /></div>;
  }
  if (error) {
    return <ErrorState error={error} onRetry={onRetry} />;
  }
  if (!hasSession && !pending) {
    return (
      <div className="wb-agent-hello">
        <EntityAvatar name={contactName} seed={conversationId} size={58} accountId={accountId} kind={contactKind} target={conversationId} />
        <div className="wb-agent-hello-title">还没有 Agent 对话记录</div>
        <div className="wb-agent-hello-sub">收到消息后会自动接入 Agent，也可以直接在下方发消息。</div>
      </div>
    );
  }
  if (hasSession && displayItems.length === 0 && !pending) {
    return (
      <div className="wb-agent-hello">
        <div className="wb-agent-hello-title">这段对话还是空的</div>
        <div className="wb-agent-hello-sub">收到消息后会自动接入 Agent。</div>
      </div>
    );
  }

  return (
    <>
      {displayItems.map((item) => {
        if (item.type === 'day') return <div className="wb-day-sep" key={item.key}>{item.label}</div>;
        if (item.type === 'activity') {
          const expanded = Boolean(expandedTools[item.key]);
          const names = Array.from(new Set(item.tools.map((tool) => TOOL_TITLES[tool.name] || tool.name)));
          return (
            <div className="wb-tool-activity" key={item.key}>
              <button
                type="button"
                className="wb-tool-activity-toggle"
                onClick={() => setExpandedTools((prev) => ({ ...prev, [item.key]: !prev[item.key] }))}
              >
                <span>执行了 {item.tools.length} 个操作</span>
                <span className="wb-tool-activity-names">{names.join('、')}</span>
                <span className="wb-tool-activity-arrow">{expanded ? '收起' : '详情'}</span>
              </button>
              {expanded ? (
                <div className="wb-tool-activity-list">
                  {item.tools.map((tool) => (
                    <div className="wb-tool-activity-item" key={tool.id}>
                      <div className="wb-tool-activity-head">
                        <strong>{TOOL_TITLES[tool.name] || tool.name}</strong>
                        <Tag color={tool.ok ? 'success' : 'error'} bordered={false}>{tool.ok ? '成功' : '失败'}</Tag>
                      </div>
                      {tool.output ? <pre>{truncate(tool.output, 1600)}</pre> : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          );
        }
        const outgoing = item.message.role === 'assistant';
        return (
          <div className={`wb-bubble-row ${outgoing ? 'out' : 'in'} has-sender`} key={item.key}>
            {outgoing ? (
              <EntityAvatar name={agentName} seed={accountId} size={32} accountId={accountId} kind="self" />
            ) : (
              <EntityAvatar name={contactName} seed={conversationId} size={32} accountId={accountId} kind={contactKind} target={conversationId} />
            )}
            <div className="wb-bubble-wrap">
              <div className="wb-sender">{outgoing ? agentName : contactName}</div>
              <div className="wb-bubble">{item.message.content}</div>
              <div className="wb-bubble-meta">{formatClock(item.message.createdAt)}</div>
            </div>
          </div>
        );
      })}
      {pending ? (
        <div className="wb-bubble-row out has-sender">
          <EntityAvatar name={agentName} seed={accountId} size={32} accountId={accountId} kind="self" />
          <div className="wb-bubble-wrap">
            <div className="wb-sender">{agentName}</div>
            <div className="wb-bubble wb-typing-bubble"><i /><i /><i /></div>
          </div>
        </div>
      ) : null}
    </>
  );
}

interface AgentDetailsDrawerProps {
  open: boolean;
  onClose: () => void;
  accountId: string;
  runs: AgentRun[];
  tools: AgentToolInfo[];
  runsLoading: boolean;
  toolsLoading: boolean;
  runsError: unknown | null;
  toolsError: unknown | null;
  onRetryRuns: () => void;
  onRetryTools: () => void;
  resolveName: (conversationId: string, fallback?: string | null) => string;
}

export function AgentDetailsDrawer({
  open,
  onClose,
  accountId,
  runs,
  tools,
  runsLoading,
  toolsLoading,
  runsError,
  toolsError,
  onRetryRuns,
  onRetryTools,
  resolveName,
}: AgentDetailsDrawerProps) {
  const [tab, setTab] = useState<'runs' | 'tools'>('runs');
  return (
    <Drawer open={open} onClose={onClose} title="Agent 详情" width={520}>
      <Segmented
        className="wb-agent-detail-tabs"
        block
        value={tab}
        onChange={(value) => setTab(value as 'runs' | 'tools')}
        options={[
          { label: '运行记录', value: 'runs' },
          { label: `工具${tools.length ? ` · ${tools.length}` : ''}`, value: 'tools' },
        ]}
      />
      {tab === 'runs' ? (
        runsLoading ? <Spin /> : runsError ? <ErrorState error={runsError} onRetry={onRetryRuns} /> : runs.length === 0 ? (
          <EmptyState title="暂无运行记录" description="收到微信消息后，这里会显示每次 Agent 运行的结果。" />
        ) : (
          <div className="wb-run-list">
            {runs.map((run) => {
              const status = RUN_STATUS[run.status];
              const name = resolveName(run.conversationId, run.senderName);
              return (
                <div className="wb-run-item" key={run.id}>
                  <div className="wb-run-head">
                    <div className="wb-run-person">
                      <EntityAvatar name={name} seed={run.conversationId} size={34} accountId={accountId} kind={run.conversationType === 'group' ? 'group' : 'contact'} target={run.conversationId} />
                      <div>
                        <div className="wb-run-name">{name}</div>
                        <div className="wb-run-time">{formatRelative(run.createdAt)}</div>
                      </div>
                    </div>
                    <Tag color={status.color} bordered={false}>{status.label}</Tag>
                  </div>
                  <div className="wb-run-input">{truncate(run.input, 160)}</div>
                  {run.reply ? <div className="wb-run-reply">{truncate(run.reply, 200)}</div> : null}
                  {(run.error || run.deliveryError) ? <div className="wb-run-error">{truncate(run.error || run.deliveryError || '', 180)}</div> : null}
                </div>
              );
            })}
          </div>
        )
      ) : toolsLoading ? <Spin /> : toolsError ? <ErrorState error={toolsError} onRetry={onRetryTools} /> : (
        <div className="wb-tool-list">
          {tools.map((tool) => (
            <div className="wb-tool-item" key={tool.name}>
              <div className="wb-tool-title">{TOOL_TITLES[tool.name] || tool.name}</div>
              <div className="wb-tool-desc">{tool.description}</div>
            </div>
          ))}
        </div>
      )}
    </Drawer>
  );
}
