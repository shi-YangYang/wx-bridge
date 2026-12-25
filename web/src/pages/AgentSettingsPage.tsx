import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Input, InputNumber, Spin } from 'antd';
import { ArrowRightOutlined, PoweroffOutlined, RobotOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import type { AgentSettingsResponse, AgentToolsResponse } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { ErrorState, NoAccountState, PageHeader } from '@/components/ui';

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
  const [form, setForm] = useState<SettingsForm>(DEFAULT_FORM);
  const hydratedRef = useRef(false);

  const settingsQuery = useQuery({
    queryKey: ['agent', 'settings'],
    queryFn: () => api<AgentSettingsResponse>('/api/agent/settings'),
  });
  // 仅在首次载入时填充表单，避免后台刷新覆盖正在编辑的内容。
  useEffect(() => {
    if (settingsQuery.data && !hydratedRef.current) {
      hydratedRef.current = true;
      setForm(toForm(settingsQuery.data));
    }
  }, [settingsQuery.data]);

  const provider = settingsQuery.data?.provider;
  const autoReply = settingsQuery.data?.autoReply ?? true;
  const available = Boolean(settingsQuery.data?.available);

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

  const autoReplyMutation = useMutation({
    mutationFn: (enabled: boolean) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: { autoReply: enabled },
    }),
    onSuccess: (data) => {
      queryClient.setQueryData<AgentSettingsResponse>(['agent', 'settings'], data);
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (old) => (old ? { ...old, autoReply: data.autoReply } : old));
      void queryClient.invalidateQueries({ queryKey: ['agent', 'conversation-replies'] });
      toast.success(data.autoReply ? '全局默认自动回复已开启' : '全局默认自动回复已关闭');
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
        description="配置全局默认自动回复，以及 Agent 的角色提示词与模型行为。"
        actions={
          <>
            <Button onClick={() => navigate('/reply-settings')}>回复管理</Button>
            <Button onClick={() => navigate('/messages')}>返回消息</Button>
          </>
        }
      />

      <div className="wb-settings-workspace">
        <aside className="wb-settings-aside">
          <div className="wb-settings-aside-mark"><RobotOutlined /></div>
          <div className="wb-settings-aside-eyebrow">Agent configuration</div>
          <h2 className="wb-settings-aside-title">行为与模型</h2>
          <p className="wb-settings-aside-desc">集中管理默认回复策略与模型行为，修改将在下一次 Agent 运行时生效。</p>
          <dl className="wb-settings-facts">
            <div>
              <dt>运行状态</dt>
              <dd><i className={`wb-settings-fact-dot ${available ? 'on' : ''}`} />{settingsQuery.isLoading ? '连接中' : available ? 'Agent 在线' : 'Agent 未启用'}</dd>
            </div>
            <div><dt>Provider</dt><dd title={provider?.name || ''}>{provider?.name || '—'}</dd></div>
            <div><dt>Model</dt><dd title={provider?.model || ''}>{provider?.model || '—'}</dd></div>
          </dl>
          <nav className="wb-settings-anchors" aria-label="设置分区">
            <a href="#agent-reply">自动回复</a>
            <a href="#agent-custom">对话自定义</a>
            <Link to="/reply-settings" className="wb-settings-aside-link">按会话回复管理 <ArrowRightOutlined /></Link>
          </nav>
        </aside>

        <div className="wb-stack wb-settings-content">
          {settingsQuery.isSuccess && !available ? (
            <div className="wb-agent-settings-warning">Agent 当前未启用，请先在服务端配置模型后重试。</div>
          ) : null}

          <div className="wb-card wb-settings-canvas">
            <section id="agent-reply" className="wb-settings-section">
              <div className="wb-agent-settings-summary">
                <div className="wb-agent-settings-copy">
                  <div className="wb-settings-kicker">01 · 默认行为</div>
                  <div className="wb-agent-settings-title-row">
                    <h2>自动回复</h2>
                    <span className="wb-agent-state-pill">
                      <i className={`wb-live-dot ${available ? 'on' : ''}`} />
                      {settingsQuery.isLoading ? '连接中' : available ? 'Agent 在线' : 'Agent 未启用'}
                    </span>
                  </div>
                  <p>全局默认对所有未单独设置的会话生效：开启后聊天由 Agent 自动接管（群聊无需 @）；关闭后这些会话不再自动回复。单个群聊或好友的例外可在「回复管理」中设置。</p>
                </div>
              </div>
          <Button
            type={autoReply ? 'primary' : 'default'}
            className={`wb-auto-reply-btn wb-agent-reply-toggle ${autoReply ? 'on' : ''}`}
            icon={<PoweroffOutlined />}
            loading={autoReplyMutation.isPending || settingsQuery.isLoading}
            aria-pressed={autoReply}
            onClick={() => autoReplyMutation.mutate(!autoReply)}
          >
            自动回复{autoReply ? '已开启' : '已关闭'}
          </Button>
            </section>

            <section id="agent-custom" className="wb-settings-section wb-settings-section-last">
              <div className="wb-settings-section-head">
                <div>
                  <div className="wb-settings-kicker">02 · 角色与模型参数</div>
                  <h3>对话自定义</h3>
                  <p>调整 Agent 的系统提示词与模型运行参数；保存后在下一次 Agent 运行时生效。</p>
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
            </section>
          </div>
        </div>
      </div>
    </>
  );
}
