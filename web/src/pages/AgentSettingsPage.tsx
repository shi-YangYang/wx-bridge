import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Input, InputNumber, Segmented, Spin, Tag } from 'antd';
import { ControlOutlined, HistoryOutlined, PoweroffOutlined, RobotOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { formatRelative, truncate } from '@/lib/format';
import type { AgentRun, AgentSettingsResponse, AgentToolsResponse, ConversationSummary } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { EmptyState, EntityAvatar, ErrorState, NoAccountState, PageHeader } from '@/components/ui';
import { RUN_STATUS, TOOL_TITLES } from '@/components/AgentViews';

interface SettingsForm {
  systemPrompt: string;
  temperature: number;
  maxSteps: number;
  historyLimit: number;
}

const DEFAULT_FORM: SettingsForm = {
  systemPrompt: '',
  temperature: 0.7,
  maxSteps: 6,
  historyLimit: 30,
};

function toForm(settings: AgentSettingsResponse): SettingsForm {
  return {
    systemPrompt: settings.systemPrompt,
    temperature: settings.temperature,
    maxSteps: settings.maxSteps,
    historyLimit: settings.historyLimit,
  };
}

export function AgentSettingsPage() {
  const { selectedId } = useAppState();
  if (!selectedId) {
    return (
      <>
        <PageHeader title="Agent 设置" />
        <NoAccountState />
      </>
    );
  }
  return <AgentSettingsContent key={selectedId} accountId={selectedId} />;
}

function AgentSettingsContent({ accountId }: { accountId: string }) {
  const { message: toast } = App.useApp();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'runs' | 'tools'>('runs');
  const [form, setForm] = useState<SettingsForm>(DEFAULT_FORM);
  const hydratedRef = useRef(false);

  const toolsQuery = useQuery({
    queryKey: ['agent', 'tools'],
    queryFn: () => api<AgentToolsResponse>('/api/agent/tools'),
  });
  const settingsQuery = useQuery({
    queryKey: ['agent', 'settings'],
    queryFn: () => api<AgentSettingsResponse>('/api/agent/settings'),
  });
  const runsQuery = useQuery({
    queryKey: ['agent', 'runs', accountId],
    queryFn: () => api<{ runs: AgentRun[] }>(`/api/agent/runs?accountId=${encodeURIComponent(accountId)}&limit=30`),
  });
  const conversationsQuery = useQuery({
    queryKey: ['conversations', accountId],
    queryFn: () => api<{ conversations: ConversationSummary[] }>(`/api/conversations?accountId=${encodeURIComponent(accountId)}&limit=200`),
  });

  // 仅在首次载入时填充表单，避免后台刷新覆盖正在编辑的内容。
  useEffect(() => {
    if (settingsQuery.data && !hydratedRef.current) {
      hydratedRef.current = true;
      setForm(toForm(settingsQuery.data));
    }
  }, [settingsQuery.data]);

  const conversations = useMemo(() => conversationsQuery.data?.conversations ?? [], [conversationsQuery.data]);
  const conversationMap = useMemo(() => new Map(conversations.map((item) => [item.conversationId, item])), [conversations]);
  const tools = toolsQuery.data?.tools ?? [];
  const provider = toolsQuery.data?.provider ?? settingsQuery.data?.provider;
  const autoReply = settingsQuery.data?.autoReply ?? toolsQuery.data?.autoReply ?? true;
  const available = Boolean(toolsQuery.data?.enabled ?? settingsQuery.data?.available);
  const runs = runsQuery.data?.runs ?? [];

  const savedForm = useMemo<SettingsForm>(
    () => (settingsQuery.data ? toForm(settingsQuery.data) : DEFAULT_FORM),
    [settingsQuery.data],
  );
  const dirty = useMemo(
    () =>
      form.systemPrompt !== savedForm.systemPrompt ||
      form.temperature !== savedForm.temperature ||
      form.maxSteps !== savedForm.maxSteps ||
      form.historyLimit !== savedForm.historyLimit,
    [form, savedForm],
  );

  const resolveName = (conversationId: string, fallback?: string | null) =>
    conversationMap.get(conversationId)?.name || fallback || (conversationId === 'filehelper' ? '文件传输助手' : conversationId);

  const autoReplyMutation = useMutation({
    mutationFn: (enabled: boolean) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: { autoReply: enabled },
    }),
    onSuccess: (data) => {
      queryClient.setQueryData<AgentSettingsResponse>(['agent', 'settings'], data);
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (old) => (old ? { ...old, autoReply: data.autoReply } : old));
      toast.success(data.autoReply ? '自动回复已开启，所有聊天由 Agent 自动接管' : '自动回复已关闭');
      void queryClient.invalidateQueries({ queryKey: ['agent', 'runs'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const settingsMutation = useMutation({
    mutationFn: (payload: SettingsForm) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: payload,
    }),
    onSuccess: (data) => {
      queryClient.setQueryData<AgentSettingsResponse>(['agent', 'settings'], data);
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (old) => (old ? { ...old, autoReply: data.autoReply } : old));
      setForm(toForm(data));
      toast.success('自定义设置已保存，将在下一次 Agent 运行时生效');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const resetForm = () => setForm(savedForm);

  return (
    <>
      <PageHeader
        title="Agent 设置"
        actions={<Button onClick={() => navigate('/messages')}>返回消息</Button>}
      />

      <div className="wb-stack">
        {toolsQuery.isError ? (
          <ErrorState error={toolsQuery.error} onRetry={() => void toolsQuery.refetch()} />
        ) : null}
        {toolsQuery.isSuccess && !available ? (
          <div className="wb-agent-settings-warning">Agent 当前未启用，请先在服务端配置模型后重试。</div>
        ) : null}

        <div className="wb-card wb-agent-settings-main">
          <div className="wb-agent-settings-summary">
            <div className="wb-agent-settings-logo"><RobotOutlined /></div>
            <div className="wb-agent-settings-copy">
              <div className="wb-agent-settings-title-row">
                <h2>自动回复</h2>
                <span className="wb-agent-state-pill">
                  <i className={`wb-live-dot ${available ? 'on' : ''}`} />
                  {toolsQuery.isLoading ? '连接中' : available ? 'Agent 在线' : 'Agent 未启用'}
                </span>
              </div>
              <p>开启后所有聊天（包括群聊，无需 @）由 Agent 自动接管回复；关闭后 Agent 与规则都不会自动回复。</p>
              <div className="wb-agent-settings-meta">
                {provider?.name ? <span>{provider.name}</span> : null}
                {provider?.model ? <span>{provider.model}</span> : null}
                <span>所有回复先进入发送队列，经 Governor 限流与风控后发出</span>
              </div>
            </div>
          </div>
          <Button
            type={autoReply ? 'primary' : 'default'}
            className={`wb-auto-reply-btn wb-agent-reply-toggle ${autoReply ? 'on' : ''}`}
            icon={<PoweroffOutlined />}
            loading={autoReplyMutation.isPending || toolsQuery.isLoading || settingsQuery.isLoading}
            aria-pressed={autoReply}
            onClick={() => autoReplyMutation.mutate(!autoReply)}
          >
            自动回复{autoReply ? '已开启' : '已关闭'}
          </Button>
        </div>

        <div className="wb-card wb-agent-custom-card">
          <div className="wb-agent-custom-head">
            <div className="wb-agent-custom-title">
              <span className="wb-agent-custom-icon"><ControlOutlined /></span>
              <div>
                <h3>对话自定义</h3>
                <p>调整 Agent 的系统提示词与模型运行参数；保存后在下一次 Agent 运行时生效。</p>
              </div>
            </div>
            {dirty ? <span className="wb-agent-unsaved-pill">有未保存的修改</span> : null}
          </div>

          {settingsQuery.isError ? (
            <ErrorState error={settingsQuery.error} onRetry={() => void settingsQuery.refetch()} />
          ) : settingsQuery.isLoading ? (
            <div className="wb-center-pad"><Spin /></div>
          ) : (
            <div className="wb-agent-custom-form">
              <div className="wb-form-field">
                <div className="wb-form-label-row">
                  <label htmlFor="wb-agent-system-prompt">系统提示词（System Prompt）</label>
                  <span className="wb-form-hint">留空使用内置默认提示词；当前上下文、工具说明与安全边界仍由程序自动附加</span>
                </div>
                <Input.TextArea
                  id="wb-agent-system-prompt"
                  className="wb-agent-prompt-input"
                  value={form.systemPrompt}
                  onChange={(event) => setForm((current) => ({ ...current, systemPrompt: event.target.value }))}
                  rows={7}
                  maxLength={12000}
                  showCount
                  disabled={settingsMutation.isPending}
                  placeholder="例如：你是我的微信私人助理，回复简洁自然、少用套话；遇到不确定的事情先确认，不要编造。"
                />
                {form.systemPrompt ? (
                  <div className="wb-prompt-actions">
                    <Button
                      type="link"
                      size="small"
                      className="wb-prompt-clear"
                      disabled={settingsMutation.isPending}
                      onClick={() => setForm((current) => ({ ...current, systemPrompt: '' }))}
                    >
                      清空自定义提示词（恢复默认）
                    </Button>
                  </div>
                ) : null}
              </div>

              <div className="wb-agent-param-grid">
                <div className="wb-agent-param-item">
                  <label htmlFor="wb-agent-temperature">随机性（Temperature）</label>
                  <InputNumber
                    id="wb-agent-temperature"
                    value={form.temperature}
                    min={0}
                    max={2}
                    step={0.1}
                    precision={1}
                    disabled={settingsMutation.isPending}
                    onChange={(value) => {
                      if (typeof value === 'number') setForm((current) => ({ ...current, temperature: value }));
                    }}
                    style={{ width: '100%' }}
                  />
                  <span className="wb-form-hint">0–2，默认 0.7；越低越稳定，越高越发散</span>
                </div>
                <div className="wb-agent-param-item">
                  <label htmlFor="wb-agent-max-steps">最大工具调用步数</label>
                  <InputNumber
                    id="wb-agent-max-steps"
                    value={form.maxSteps}
                    min={1}
                    max={12}
                    step={1}
                    precision={0}
                    disabled={settingsMutation.isPending}
                    onChange={(value) => {
                      if (typeof value === 'number') setForm((current) => ({ ...current, maxSteps: value }));
                    }}
                    style={{ width: '100%' }}
                  />
                  <span className="wb-form-hint">1–12，单次运行最多执行多少轮工具调用</span>
                </div>
                <div className="wb-agent-param-item">
                  <label htmlFor="wb-agent-history-limit">携带历史消息条数</label>
                  <InputNumber
                    id="wb-agent-history-limit"
                    value={form.historyLimit}
                    min={2}
                    max={200}
                    step={1}
                    precision={0}
                    disabled={settingsMutation.isPending}
                    onChange={(value) => {
                      if (typeof value === 'number') setForm((current) => ({ ...current, historyLimit: value }));
                    }}
                    style={{ width: '100%' }}
                  />
                  <span className="wb-form-hint">2–200，每次运行读取的最近会话记录上限</span>
                </div>
              </div>

              <div className="wb-agent-custom-actions">
                <span className="wb-agent-custom-status">
                  {settingsMutation.isPending ? '正在保存…' : dirty ? '修改尚未保存' : '已与本地配置同步'}
                </span>
                <div className="wb-agent-custom-buttons">
                  <Button disabled={!dirty || settingsMutation.isPending} onClick={resetForm}>放弃修改</Button>
                  <Button
                    type="primary"
                    loading={settingsMutation.isPending}
                    disabled={!dirty || settingsMutation.isPending}
                    onClick={() => settingsMutation.mutate({
                      systemPrompt: form.systemPrompt.trim(),
                      temperature: form.temperature,
                      maxSteps: Math.round(form.maxSteps),
                      historyLimit: Math.round(form.historyLimit),
                    })}
                  >
                    保存自定义设置
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="wb-card wb-agent-settings-details">
          <div className="wb-agent-settings-details-head">
            <div>
              <h3><HistoryOutlined /> Agent 详情</h3>
              <p>查看最近的运行结果与 Agent 可用工具。</p>
            </div>
            <Segmented
              className="wb-agent-detail-tabs"
              value={tab}
              onChange={(value) => setTab(value as 'runs' | 'tools')}
              options={[
                { label: `运行记录${runs.length ? ` · ${runs.length}` : ''}`, value: 'runs' },
                { label: `工具${tools.length ? ` · ${tools.length}` : ''}`, value: 'tools' },
              ]}
            />
          </div>

          {tab === 'runs' ? (
            runsQuery.isLoading ? <div className="wb-center-pad"><Spin /></div> : runsQuery.isError ? (
              <ErrorState error={runsQuery.error} onRetry={() => void runsQuery.refetch()} />
            ) : runs.length === 0 ? (
              <EmptyState title="暂无运行记录" description="收到微信消息并由 Agent 处理后，这里会显示每次运行的结果。" />
            ) : (
              <div className="wb-run-list">
                {runs.map((run) => {
                  const status = RUN_STATUS[run.status];
                  const name = resolveName(run.conversationId, run.senderName);
                  return (
                    <div className="wb-run-item" key={run.id}>
                      <div className="wb-run-head">
                        <div className="wb-run-person">
                          <EntityAvatar
                            name={name}
                            seed={run.conversationId}
                            size={34}
                            accountId={accountId}
                            kind={run.conversationType === 'group' ? 'group' : 'contact'}
                            target={run.conversationId}
                          />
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
          ) : toolsQuery.isLoading ? (
            <div className="wb-center-pad"><Spin /></div>
          ) : toolsQuery.isError ? (
            <ErrorState error={toolsQuery.error} onRetry={() => void toolsQuery.refetch()} />
          ) : (
            <div className="wb-tool-list">
              {tools.map((tool) => (
                <div className="wb-tool-item" key={tool.name}>
                  <div className="wb-tool-title">{TOOL_TITLES[tool.name] || tool.name}</div>
                  <div className="wb-tool-desc">{tool.description}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
