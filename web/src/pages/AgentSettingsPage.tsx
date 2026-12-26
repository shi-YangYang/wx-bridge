import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App } from 'antd';
import { ArrowRightOutlined, InfoCircleOutlined, KeyOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import type { AgentApiKeysResponse, AgentModelInfo, AgentSettingsResponse, AgentToolsResponse } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { ErrorState, NoAccountState } from '@/components/ui';
import { PageActions } from '@/components/PageChrome';
import { TOOL_TITLES } from '@/components/AgentViews';
import {
  BeAutoComplete, BeButton, BeDivider, BeFlex, BeIconButton, BeInputNumber, BeLink, BePanel,
  BePopconfirm, BeSelect, BeSpin, BeStack, BeTag, BeText, BeTextArea, BeTitle, BeTooltip,
} from '@/components/beui';

interface SettingsForm {
  systemPrompt: string;
  temperature: number;
  maxSteps: number;
  historyLimit: number;
  model: string;
  reasoningEffort: string;
  maxTokens: number;
  enabledTools: string[];
}

const DEFAULT_FORM: SettingsForm = {
  systemPrompt: '',
  temperature: 0.7,
  maxSteps: 6,
  historyLimit: 30,
  model: '',
  reasoningEffort: '',
  maxTokens: 0,
  enabledTools: [],
};

function toForm(settings: AgentSettingsResponse): SettingsForm {
  return {
    systemPrompt: settings.systemPrompt,
    temperature: settings.temperature,
    maxSteps: settings.maxSteps,
    historyLimit: settings.historyLimit,
    model: settings.model || '',
    reasoningEffort: settings.reasoningEffort || '',
    maxTokens: settings.maxTokens ?? 0,
    enabledTools: settings.enabledTools ?? [],
  };
}

function sameTools(a: string[], b: string[]): boolean {
  return a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');
}

export function AgentSettingsPage() {
  const { selectedId } = useAppState();
  if (!selectedId) return <NoAccountState />;
  return <AgentSettingsContent />;
}

function AgentSettingsContent() {
  const navigate = useNavigate();
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<SettingsForm>(DEFAULT_FORM);
  const hydratedRef = useRef(false);
  const autoFetchedRef = useRef<string>('');

  const settingsQuery = useQuery({
    queryKey: ['agent', 'settings'],
    queryFn: () => api<AgentSettingsResponse>('/api/agent/settings'),
  });
  const toolsQuery = useQuery({
    queryKey: ['agent', 'tools'],
    queryFn: () => api<AgentToolsResponse>('/api/agent/tools'),
  });
  const apiKeysQuery = useQuery({
    queryKey: ['agent', 'api-keys'],
    queryFn: () => api<AgentApiKeysResponse>('/api/agent/api-keys'),
  });

  useEffect(() => {
    if (settingsQuery.data && !hydratedRef.current) {
      hydratedRef.current = true;
      setForm(toForm(settingsQuery.data));
    }
  }, [settingsQuery.data]);

  const models = apiKeysQuery.data?.cachedModels ?? [];
  const activeProfile = apiKeysQuery.data?.profiles.find((profile) => profile.active) ?? null;
  const selectedModelInfo = useMemo<AgentModelInfo | undefined>(
    () => models.find((model) => model.id === form.model),
    [models, form.model],
  );

  const modelsMutation = useMutation({
    mutationFn: (id: string) => api<{ profileId: string; fetchedAt: number; models: AgentModelInfo[] }>(`/api/agent/api-keys/${encodeURIComponent(id)}/models`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      queryClient.setQueryData<AgentApiKeysResponse>(['agent', 'api-keys'], (old) => (
        old && old.activeId === result.profileId
          ? { ...old, cachedModels: result.models, modelsFetchedAt: result.fetchedAt }
          : old
      ));
    },
  });

  // 当前 API 的模型目录与 OpenRouter 思考强度随页面打开隐式获取，不需要用户额外点击。
  useEffect(() => {
    const data = apiKeysQuery.data;
    const active = data?.profiles.find((profile) => profile.active);
    if (!data || !active || modelsMutation.isPending) return;
    const fresh = data.cachedModels.length > 0 && data.modelsFetchedAt && Date.now() - data.modelsFetchedAt < 10 * 60_000;
    if (fresh || autoFetchedRef.current === active.id) return;
    autoFetchedRef.current = active.id;
    modelsMutation.mutate(active.id);
  }, [apiKeysQuery.data, modelsMutation]);

  const loaded = Boolean(settingsQuery.data) && !settingsQuery.isError;
  const data = settingsQuery.data;
  const provider = data?.provider;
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
      form.historyLimit !== savedForm.historyLimit ||
      form.model !== savedForm.model ||
      form.reasoningEffort !== savedForm.reasoningEffort ||
      form.maxTokens !== savedForm.maxTokens ||
      !sameTools(form.enabledTools, savedForm.enabledTools)
    ),
    [form, loaded, savedForm],
  );

  const settingsMutation = useMutation({
    mutationFn: (payload: SettingsForm) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: payload,
    }),
    onSuccess: (next) => {
      queryClient.setQueryData<AgentSettingsResponse>(['agent', 'settings'], next);
      queryClient.setQueryData<AgentToolsResponse>(['agent', 'tools'], (old) => (old ? { ...old, autoReply: next.autoReply } : old));
      setForm(toForm(next));
      if (next.provider) {
        queryClient.setQueryData<AgentApiKeysResponse>(['agent', 'api-keys'], (old) => (old ? {
          ...old,
          envFallback: { ...old.envFallback, model: old.activeId ? old.envFallback.model : next.provider.model },
        } : old));
      }
      toast.success('已保存，将在下一次 Agent 运行时生效');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const resetForm = () => setForm(savedForm);

  // 未保存的设置：刷新/关闭页面走原生提示，站内链接在捕获阶段确认，避免静默丢失长提示词。
  useEffect(() => {
    if (!dirty) return undefined;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const handleDocumentClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!target || target.hasAttribute('download')) return;
      const linkTarget = target.getAttribute('target');
      if (linkTarget && linkTarget !== '_self') return;
      const url = new URL((target as HTMLAnchorElement).href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search && url.hash === window.location.hash) return;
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

  const tools = toolsQuery.data?.tools ?? [];
  const toolOptions = tools.map((tool) => ({
    value: tool.name,
    label: `${TOOL_TITLES[tool.name] || tool.name} · ${tool.name}`,
  }));
  const selectableTools = tools.length > 0 ? tools.map((tool) => tool.name) : form.enabledTools;
  const setTools = (next: string[]) => setForm((current) => ({ ...current, enabledTools: next }));

  const saveForm = () => {
    if (!dirty || settingsMutation.isPending) return;
    settingsMutation.mutate({
      systemPrompt: form.systemPrompt.trim(),
      temperature: form.temperature,
      maxSteps: Math.round(form.maxSteps),
      historyLimit: Math.round(form.historyLimit),
      model: form.model.trim(),
      reasoningEffort: selectedModelInfo ? (selectedModelInfo.reasoning ? form.reasoningEffort : '') : form.reasoningEffort,
      maxTokens: Math.max(0, Math.round(form.maxTokens)),
      enabledTools: form.enabledTools,
    });
  };

  const statusText = available ? 'Agent 可用' : data?.configured ? 'Agent 不可用' : 'Agent 未启用';
  const unavailableHint = data?.configured
    ? 'Agent 暂不可用，请检查服务端模型配置或前往 API Key 配置。仍可提前保存这里的设置。'
    : 'Agent 尚未启用，请先在服务端启用并配置模型。仍可提前保存这里的设置。';

  const effortValues = selectedModelInfo?.reasoning
    ? (selectedModelInfo.reasoningEfforts.length ? selectedModelInfo.reasoningEfforts : ['low', 'medium', 'high'])
    : [];
  const effortOptions = [
    { value: '', label: '自动（不指定）' },
    ...effortValues.map((effort) => ({ value: effort, label: `思考强度 · ${effort}` })),
    ...(form.reasoningEffort && !effortValues.includes(form.reasoningEffort) ? [{ value: form.reasoningEffort, label: `当前值 · ${form.reasoningEffort}` }] : []),
  ];
  const modelOptions = models.map((model) => ({ value: model.id, label: `${model.id} · ${model.name}` }));
  const modelFetching = modelsMutation.isPending || apiKeysQuery.isFetching;

  return (
    <>
      {dirty && loaded ? (
        <PageActions>
          <BeText as="span" className="wb-agent-unsaved">未保存</BeText>
          <BePopconfirm
            title="放弃未保存的修改？"
            description="放弃后恢复为上次保存的内容。"
            okText="放弃修改"
            cancelText="继续编辑"
            disabled={settingsMutation.isPending}
            onConfirm={resetForm}
          >
            <BeButton autoInsertSpace={false} disabled={settingsMutation.isPending}>放弃</BeButton>
          </BePopconfirm>
          <BeButton type="primary" loading={settingsMutation.isPending} onClick={saveForm}>保存修改</BeButton>
        </PageActions>
      ) : null}

      <BeStack className="wb-settings-page" gap={0}>
        {settingsQuery.isLoading ? (
          <BeFlex className="wb-settings-state" align="center" justify="center"><BeSpin /></BeFlex>
        ) : settingsQuery.isError || !data ? (
          <BeFlex className="wb-settings-state" align="center" justify="center">
            <ErrorState error={settingsQuery.error} onRetry={() => void settingsQuery.refetch()} />
          </BeFlex>
        ) : (
          <BeStack className="wb-settings-canvas" gap={0}>
            <BeFlex className="wb-settings-summary" align="center" wrap="wrap" gap={10}>
              <BeText as="span" className="wb-settings-scope">全局设置 · 对所有账号生效</BeText>
              <BeFlex className="wb-settings-summary-meta" align="center" wrap="wrap" gap={8} flex="1 1 auto">
                <BeText as="span" className={`wb-settings-status ${available ? 'is-ready' : 'is-warn'}`}>
                  <BeText as="span" className="wb-settings-status-dot" aria-hidden="true" />{statusText}
                </BeText>
                <BeText as="span" className="wb-settings-model" title={`${provider?.name || '未配置'} / ${provider?.model || '未配置'}`}>
                  <BeText as="span" className="wb-settings-model-label">模型</BeText>
                  <strong>{provider?.name || '—'} / {provider?.model || '—'}</strong>
                </BeText>
                {data.reasoningEffort ? <BeTag color="purple">思考强度 {data.reasoningEffort}</BeTag> : null}
                {data.maxTokens > 0 ? <BeTag>输出 ≤ {data.maxTokens}</BeTag> : null}
              </BeFlex>
              <BeLink className="wb-settings-exceptions" onClick={() => navigate('/api-keys')}>
                <KeyOutlined /> API Key 配置
              </BeLink>
              <BeLink className="wb-settings-exceptions" onClick={() => navigate('/reply-settings')}>
                回复管理 <ArrowRightOutlined />
              </BeLink>
            </BeFlex>

            {!available ? (
              <BePanel className="wb-agent-settings-warning wb-settings-warning">{unavailableHint}</BePanel>
            ) : null}

            <BePanel className="wb-settings-section" aria-labelledby="wb-agent-custom-title">
              <BeStack className="wb-settings-section-heading" gap={0}>
                <BeTitle id="wb-agent-custom-title">提示词与模型</BeTitle>
                <BeText as="p">保存后，在下一次 Agent 运行时生效。</BeText>
              </BeStack>

              <BeStack className="wb-agent-custom-form" gap={22}>
                <BeStack className="wb-form-field" gap={6}>
                  <BeFlex className="wb-form-label-row wb-prompt-label-row" align="center" gap={6}>
                    <BeText as="label" strong>系统提示词</BeText>
                    <BeTooltip title="上下文、工具说明与安全边界由程序自动附加。">
                      <BeIconButton className="wb-field-info" aria-label="关于系统提示词" icon={<InfoCircleOutlined />} />
                    </BeTooltip>
                    {form.systemPrompt ? (
                      <BeButton
                        type="link"
                        size="small"
                        className="wb-prompt-clear"
                        disabled={settingsMutation.isPending}
                        onClick={() => setForm((current) => ({ ...current, systemPrompt: '' }))}
                      >
                        清空提示词
                      </BeButton>
                    ) : null}
                  </BeFlex>
                  <BeText as="span" className="wb-form-hint">留空使用内置提示词。</BeText>
                  <BeTextArea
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
                </BeStack>

                <BeDivider />

                <BeStack className="wb-settings-subgroup" gap={14}>
                  <BeFlex align="center" justify="space-between" gap={10} wrap="wrap">
                    <BeTitle className="wb-settings-subtitle">模型与服务</BeTitle>
                    <BeRowOfKeyInfo activeName={activeProfile?.name} activeUrl={activeProfile?.baseUrl} loading={modelFetching} modelCount={models.length} onOpenApiKeys={() => navigate('/api-keys')} />
                  </BeFlex>
                  <BeFlex className="wb-agent-model-grid" gap={14} wrap="wrap" align="flex-start">
                    <BeStack className="wb-agent-param-item wb-agent-model-item" gap={6}>
                      <BeText as="label" strong>模型 ID</BeText>
                      <BeAutoComplete
                        value={form.model}
                        options={modelOptions}
                        allowClear
                        filterOption={(input, option) => `${option?.value ?? ''} ${option?.label ?? ''}`.toLowerCase().includes(input.toLowerCase())}
                        style={{ width: '100%' }}
                        disabled={settingsMutation.isPending}
                        placeholder="选择或输入模型 ID"
                        onChange={(value) => {
                          const next = String(value || '');
                          const info = models.find((model) => model.id === next);
                          setForm((current) => ({
                            ...current,
                            model: next,
                            reasoningEffort: info?.reasoning
                              ? (info.reasoningEfforts.includes(current.reasoningEffort) ? current.reasoningEffort : (info.defaultReasoningEffort || info.reasoningEfforts[0] || ''))
                              : '',
                          }));
                        }}
                      />
                      <BeText as="span" className="wb-form-hint">
                        {activeProfile
                          ? `随当前 API（${activeProfile.name}）自动读取 ${models.length} 个模型${models.some((model) => model.reasoning) ? '及思考强度' : ''}。`
                          : '当前使用环境变量备用模型；可在 API Key 配置中添加并切换。'}
                      </BeText>
                    </BeStack>
                    <BeStack className="wb-agent-param-item wb-agent-effort-item" gap={6}>
                      <BeText as="label" strong>思考强度</BeText>
                      <BeSelect
                        value={form.reasoningEffort}
                        options={effortOptions}
                        disabled={settingsMutation.isPending || !selectedModelInfo?.reasoning}
                        placeholder={selectedModelInfo?.reasoning ? '自动（不指定）' : '当前模型未提供思考强度'}
                        style={{ width: '100%' }}
                        onChange={(value) => setForm((current) => ({ ...current, reasoningEffort: String(value || '') }))}
                      />
                      <BeText as="span" className="wb-form-hint">
                        {selectedModelInfo?.reasoning && effortValues.length > 0
                          ? `OpenRouter 已隐式返回：${effortValues.join(' / ')}`
                          : '从 OpenRouter 模型元数据隐式获取，无需单独点击。'}
                      </BeText>
                    </BeStack>
                  </BeFlex>
                  {selectedModelInfo?.reasoning ? (
                    <BeFlex align="center" gap={6} wrap="wrap">
                      <BeText as="span" type="secondary">该模型支持：</BeText>
                      {effortValues.map((effort) => <BeTag key={effort} color="purple">{effort}</BeTag>)}
                      {selectedModelInfo.contextLength ? <BeTag>{Math.round(selectedModelInfo.contextLength / 1000)}K 上下文</BeTag> : null}
                    </BeFlex>
                  ) : null}
                </BeStack>

                <BeDivider />

                <BeStack className="wb-settings-subgroup" gap={14}>
                  <BeTitle className="wb-settings-subtitle">模型参数</BeTitle>
                  <BeFlex className="wb-agent-param-grid" gap={16} wrap="wrap" align="flex-start">
                    <BeStack className="wb-agent-param-item" gap={6}>
                      <BeText as="label" strong>随机性（Temperature）</BeText>
                      <BeInputNumber
                        value={form.temperature}
                        min={0}
                        max={2}
                        step={0.1}
                        precision={1}
                        disabled={settingsMutation.isPending}
                        onChange={(value) => { if (typeof value === 'number') setForm((current) => ({ ...current, temperature: value })); }}
                        style={{ width: '100%' }}
                      />
                      <BeText as="span" className="wb-form-hint">0–2，越低越稳定；默认 0.7</BeText>
                    </BeStack>
                    <BeStack className="wb-agent-param-item" gap={6}>
                      <BeText as="label" strong>最大工具调用步数</BeText>
                      <BeInputNumber
                        value={form.maxSteps}
                        min={1}
                        max={12}
                        step={1}
                        precision={0}
                        disabled={settingsMutation.isPending}
                        onChange={(value) => { if (typeof value === 'number') setForm((current) => ({ ...current, maxSteps: value })); }}
                        style={{ width: '100%' }}
                      />
                      <BeText as="span" className="wb-form-hint">1–12，单次运行上限</BeText>
                    </BeStack>
                    <BeStack className="wb-agent-param-item" gap={6}>
                      <BeText as="label" strong>历史消息条数</BeText>
                      <BeInputNumber
                        value={form.historyLimit}
                        min={2}
                        max={200}
                        step={1}
                        precision={0}
                        disabled={settingsMutation.isPending}
                        onChange={(value) => { if (typeof value === 'number') setForm((current) => ({ ...current, historyLimit: value })); }}
                        style={{ width: '100%' }}
                      />
                      <BeText as="span" className="wb-form-hint">2–200，每次读取最近记录的上限</BeText>
                    </BeStack>
                    <BeStack className="wb-agent-param-item" gap={6}>
                      <BeText as="label" strong>最大输出 Token</BeText>
                      <BeInputNumber
                        value={form.maxTokens}
                        min={0}
                        max={32768}
                        step={256}
                        precision={0}
                        disabled={settingsMutation.isPending}
                        onChange={(value) => { if (typeof value === 'number') setForm((current) => ({ ...current, maxTokens: value })); }}
                        style={{ width: '100%' }}
                      />
                      <BeText as="span" className="wb-form-hint">0–32768，0 表示不限制</BeText>
                    </BeStack>
                  </BeFlex>
                </BeStack>

                <BeDivider />

                <BeStack className="wb-settings-subgroup" gap={10}>
                  <BeFlex align="center" justify="space-between" gap={10} wrap="wrap">
                    <BeStack gap={2}>
                      <BeTitle className="wb-settings-subtitle">可用工具</BeTitle>
                      <BeText as="span" className="wb-form-hint">只允许 Agent 调用勾选的工具；保存后在下一轮运行生效。</BeText>
                    </BeStack>
                    <BeFlex gap={6} align="center" wrap="wrap">
                      <BeTag color={form.enabledTools.length === tools.length && tools.length > 0 ? 'success' : 'default'}>{form.enabledTools.length} / {tools.length || selectableTools.length} 已启用</BeTag>
                      <BeButton size="small" disabled={settingsMutation.isPending || tools.length === 0} onClick={() => setTools(selectableTools)}>全部启用</BeButton>
                      <BeButton size="small" disabled={settingsMutation.isPending || form.enabledTools.length === 0} onClick={() => setTools([])}>全部关闭</BeButton>
                    </BeFlex>
                  </BeFlex>
                  <BeSelect
                    mode="multiple"
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    value={form.enabledTools}
                    options={toolOptions}
                    disabled={settingsMutation.isPending || toolsQuery.isLoading}
                    placeholder={toolsQuery.isLoading ? '正在读取可用工具…' : '选择允许 Agent 使用的工具'}
                    maxTagCount="responsive"
                    style={{ width: '100%' }}
                    onChange={(values) => setTools(values.map(String))}
                    notFoundContent={toolsQuery.isError ? '工具目录加载失败' : '没有可用工具'}
                  />
                </BeStack>
              </BeStack>
            </BePanel>

          </BeStack>
        )}
      </BeStack>
    </>
  );
}

function BeRowOfKeyInfo({
  activeName, activeUrl, loading, modelCount, onOpenApiKeys,
}: {
  activeName?: string;
  activeUrl?: string;
  loading: boolean;
  modelCount: number;
  onOpenApiKeys: () => void;
}) {
  return (
    <BeFlex align="center" gap={8} wrap="wrap" className="wb-agent-model-source">
      <BeTag color={activeName ? 'processing' : 'default'}>{activeName ? `API · ${activeName}` : '环境变量模型'}</BeTag>
      {loading ? <BeTag color="processing">正在同步模型与思考强度…</BeTag> : modelCount > 0 ? <BeTag>{modelCount} 个模型可选</BeTag> : null}
      {activeUrl ? <BeText as="span" type="secondary" title={activeUrl}>{activeUrl.replace(/^https?:\/\//, '')}</BeText> : null}
      <BeButton size="small" type="link" onClick={onOpenApiKeys}>配置 API Key</BeButton>
    </BeFlex>
  );
}
