import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Input, InputNumber, Popconfirm, Spin, Switch, Tooltip } from 'antd';
import { ArrowRightOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import type { AgentSettingsResponse, AgentToolsResponse } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { ErrorState, NoAccountState } from '@/components/ui';
import { PageActions } from '@/components/PageChrome';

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
    return <NoAccountState />;
  }
  return <AgentSettingsContent />;
}

function AgentSettingsContent() {
  const { message: toast } = App.useApp();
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

  const loaded = Boolean(settingsQuery.data) && !settingsQuery.isError;
  const data = settingsQuery.data;
  const provider = data?.provider;
  const autoReply = Boolean(data?.autoReply);
  const available = Boolean(data?.available);

  const savedForm = useMemo<SettingsForm>(
    () => (settingsQuery.data ? toForm(settingsQuery.data) : DEFAULT_FORM),
    [settingsQuery.data],
  );
  const dirty = useMemo(
    () => loaded && (
      form.systemPrompt !== savedForm.systemPrompt ||
      form.temperature !== savedForm.temperature ||
      form.maxSteps !== savedForm.maxSteps ||
      form.historyLimit !== savedForm.historyLimit
    ),
    [form, loaded, savedForm],
  );

  const autoReplyMutation = useMutation({
    mutationFn: (enabled: boolean) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: { autoReply: enabled },
    }),
    onSuccess: (next) => {
      queryClient.setQueryData<AgentSettingsResponse>(['agent', 'settings'], next);
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (old) => (old ? { ...old, autoReply: next.autoReply } : old));
      void queryClient.invalidateQueries({ queryKey: ['agent', 'conversation-replies'] });
      toast.success(next.autoReply ? '自动回复已开启' : '自动回复已关闭');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const settingsMutation = useMutation({
    mutationFn: (payload: SettingsForm) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: payload,
    }),
    onSuccess: (next) => {
      queryClient.setQueryData<AgentSettingsResponse>(['agent', 'settings'], next);
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (old) => (old ? { ...old, autoReply: next.autoReply } : old));
      setForm(toForm(next));
      toast.success('已保存，将在下一次 Agent 运行时生效');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const resetForm = () => setForm(savedForm);

  // 未保存的模型设置：刷新/关闭页面走原生提示，站内链接在捕获阶段确认，避免静默丢失长提示词。
  useEffect(() => {
    if (!dirty) return undefined;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const handleDocumentClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) return;
      const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!target || target.hasAttribute('download')) return;
      const linkTarget = target.getAttribute('target');
      if (linkTarget && linkTarget !== '_self') return;
      const url = new URL((target as HTMLAnchorElement).href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (
        url.pathname === window.location.pathname &&
        url.search === window.location.search &&
        url.hash === window.location.hash
      ) return;
      if (!window.confirm('有未保存的修改，离开后将丢失。确定离开？')) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('click', handleDocumentClick, true);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('click', handleDocumentClick, true);
    };
  }, [dirty]);

  const saveForm = () => {
    if (!dirty || settingsMutation.isPending) return;
    settingsMutation.mutate({
      systemPrompt: form.systemPrompt.trim(),
      temperature: form.temperature,
      maxSteps: Math.round(form.maxSteps),
      historyLimit: Math.round(form.historyLimit),
    });
  };

  const statusText = available
    ? 'Agent 可用'
    : data?.configured
      ? 'Agent 不可用'
      : 'Agent 未启用';
  const unavailableHint = data?.configured
    ? 'Agent 暂不可用，请检查服务端模型配置。仍可提前保存这里的设置。'
    : 'Agent 尚未启用，请先在服务端启用并配置模型。仍可提前保存这里的设置。';

  return (
    <>
      {dirty && loaded ? (
        <PageActions>
          <span className="wb-agent-unsaved">未保存</span>
          <Popconfirm
            title="放弃未保存的修改？"
            description="放弃后恢复为上次保存的内容。"
            okText="放弃修改"
            cancelText="继续编辑"
            disabled={settingsMutation.isPending}
            onConfirm={resetForm}
          >
            <Button autoInsertSpace={false} disabled={settingsMutation.isPending}>放弃</Button>
          </Popconfirm>
          <Button type="primary" loading={settingsMutation.isPending} onClick={saveForm}>
            保存修改
          </Button>
        </PageActions>
      ) : null}

      <div className="wb-settings-page">
        {settingsQuery.isLoading ? (
          <div className="wb-settings-state"><Spin /></div>
        ) : settingsQuery.isError || !data ? (
          <div className="wb-settings-state">
            <ErrorState error={settingsQuery.error} onRetry={() => void settingsQuery.refetch()} />
          </div>
        ) : (
          <div className="wb-settings-canvas">
            <div className="wb-settings-summary">
              <div className="wb-settings-scope">全局设置 <span>·</span> 对所有账号生效</div>
              <div className="wb-settings-summary-meta">
                <span className={`wb-settings-status ${available ? 'is-ready' : 'is-warn'}`}>
                  <i aria-hidden="true" />
                  {statusText}
                </span>
                <span
                  className="wb-settings-model"
                  title={`${provider?.name || '未配置'} / ${provider?.model || '未配置'}`}
                >
                  <span className="wb-settings-model-label">模型</span>
                  <strong>{provider?.name || '—'} / {provider?.model || '—'}</strong>
                </span>
              </div>
              <Link to="/reply-settings" className="wb-settings-exceptions">
                管理会话例外 <ArrowRightOutlined />
              </Link>
            </div>

            {!available ? (
              <div className="wb-agent-settings-warning wb-settings-warning">{unavailableHint}</div>
            ) : null}

            <section className="wb-settings-section" aria-labelledby="wb-agent-auto-reply-title">
              <div className="wb-settings-toggle-row">
                <div className="wb-settings-section-copy">
                  <h2 id="wb-agent-auto-reply-title">自动回复</h2>
                  <p>全局默认适用于未单独设置的已有会话；新会话与新群聊默认关闭，可在回复管理中开启。</p>
                </div>
                <div className="wb-settings-toggle-control">
                  <span className={`wb-settings-toggle-state ${autoReply ? 'on' : ''}`}>
                    {autoReply ? '已开启' : '已关闭'}
                  </span>
                  <Switch
                    checked={autoReply}
                    loading={autoReplyMutation.isPending}
                    disabled={autoReplyMutation.isPending}
                    aria-label="全局自动回复"
                    onChange={(checked) => autoReplyMutation.mutate(checked)}
                  />
                </div>
              </div>
            </section>

            <section className="wb-settings-section" aria-labelledby="wb-agent-custom-title">
              <div className="wb-settings-section-heading">
                <h2 id="wb-agent-custom-title">提示词与模型</h2>
                <p>保存后，在下一次 Agent 运行时生效。</p>
              </div>

              <div className="wb-agent-custom-form">
                <div className="wb-form-field">
                  <div className="wb-form-label-row wb-prompt-label-row">
                    <label htmlFor="wb-agent-system-prompt">系统提示词</label>
                    <Tooltip title="上下文、工具说明与安全边界由程序自动附加。">
                      <button type="button" className="wb-field-info" aria-label="关于系统提示词">
                        <InfoCircleOutlined />
                      </button>
                    </Tooltip>
                    {form.systemPrompt ? (
                      <Button
                        type="link"
                        size="small"
                        className="wb-prompt-clear"
                        disabled={settingsMutation.isPending}
                        onClick={() => setForm((current) => ({ ...current, systemPrompt: '' }))}
                      >
                        清空提示词
                      </Button>
                    ) : null}
                  </div>
                  <span className="wb-form-hint">留空使用内置提示词。</span>
                  <Input.TextArea
                    id="wb-agent-system-prompt"
                    className="wb-agent-prompt-input"
                    value={form.systemPrompt}
                    onChange={(event) => setForm((current) => ({ ...current, systemPrompt: event.target.value }))}
                    rows={7}
                    maxLength={12000}
                    showCount
                    disabled={settingsMutation.isPending}
                    placeholder="例如：你是我的微信助理，回复简洁自然；不确定时先确认，不要编造。"
                  />
                </div>

                <div className="wb-settings-subgroup">
                  <h3 className="wb-settings-subtitle">模型参数</h3>
                  <div className="wb-agent-param-grid">
                    <div className="wb-agent-param-item">
                      <label htmlFor="wb-agent-temperature" title="Temperature">随机性</label>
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
                      <span className="wb-form-hint">0–2，越低越稳定；默认 0.7</span>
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
                      <span className="wb-form-hint">1–12，单次运行上限</span>
                    </div>
                    <div className="wb-agent-param-item">
                      <label htmlFor="wb-agent-history-limit">历史消息条数</label>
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
                      <span className="wb-form-hint">2–200，每次读取最近记录的上限</span>
                    </div>
                  </div>
                </div>
              </div>
            </section>
          </div>
        )}
      </div>
    </>
  );
}
