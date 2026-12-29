import { useEffect, useMemo, useRef, useState } from 'react';
import { useBlocker, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App } from 'antd';
import { ArrowRightOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import { AGENT_PROMPT_TEMPLATES, type AgentPromptTemplate } from '@/lib/agentPromptTemplates';
import type { AgentSettingsResponse, AgentToolsResponse } from '@/lib/types';
import { useAppState } from '@/state/AppState';
import { ErrorState, NoAccountState } from '@/components/ui';
import { PageActions } from '@/components/PageChrome';
import { TOOL_TITLES } from '@/components/AgentViews';
import {
  BeButton, BeDivider, BeFlex, BeIconButton, BeInputNumber, BeLink, BePanel,
  BePopconfirm, BeSelect, BeSpin, BeStack, BeTag, BeText, BeTextArea, BeTitle, BeTooltip,
} from '@/components/beui';

interface SettingsForm {
  systemPrompt: string;
  temperature: number;
  maxSteps: number;
  historyLimit: number;
  contextMaxChars: number;
  maxTokens: number;
  enabledTools: string[];
}

const DEFAULT_FORM: SettingsForm = {
  systemPrompt: '',
  temperature: 0.7,
  maxSteps: 6,
  historyLimit: 30,
  contextMaxChars: 20000,
  maxTokens: 0,
  enabledTools: [],
};

function toForm(settings: AgentSettingsResponse): SettingsForm {
  return {
    systemPrompt: settings.systemPrompt,
    temperature: settings.temperature,
    maxSteps: settings.maxSteps,
    historyLimit: settings.historyLimit,
    contextMaxChars: settings.contextMaxChars ?? 20000,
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
  const { message: toast, modal } = App.useApp();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<SettingsForm>(DEFAULT_FORM);
  const hydratedRef = useRef(false);

  const settingsQuery = useQuery({
    queryKey: ['agent', 'settings'],
    queryFn: () => api<AgentSettingsResponse>('/api/agent/settings'),
  });
  const toolsQuery = useQuery({
    queryKey: ['agent', 'tools'],
    queryFn: () => api<AgentToolsResponse>('/api/agent/tools'),
  });

  useEffect(() => {
    if (settingsQuery.data && !hydratedRef.current) {
      hydratedRef.current = true;
      setForm(toForm(settingsQuery.data));
    }
  }, [settingsQuery.data]);

  const loaded = Boolean(settingsQuery.data) && !settingsQuery.isError;
  const data = settingsQuery.data;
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
      form.contextMaxChars !== savedForm.contextMaxChars ||
      form.maxTokens !== savedForm.maxTokens ||
      !sameTools(form.enabledTools, savedForm.enabledTools)
    ),
    [form, loaded, savedForm],
  );
  const blocker = useBlocker(dirty);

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

  // 未保存的设置：刷新/关闭页面走原生提示，SPA 路由切换由 useBlocker 统一确认。
  useEffect(() => {
    if (!dirty) return undefined;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [dirty]);

  // 统一拦截所有 SPA 导航（链接、程序化跳转、浏览器前进/后退）。
  useEffect(() => {
    if (blocker.state !== 'blocked') return undefined;
    const instance = modal.confirm({
      title: '有未保存的修改',
      content: '离开后将丢失当前提示词和参数修改。确定离开？',
      okText: '离开',
      cancelText: '继续编辑',
      okButtonProps: { danger: true },
      onOk: () => blocker.proceed(),
      onCancel: () => blocker.reset(),
    });
    return () => instance.destroy();
  }, [blocker.state]);

  const tools = toolsQuery.data?.tools ?? [];
  const toolOptions = tools.map((tool) => ({
    value: tool.name,
    label: `${TOOL_TITLES[tool.name] || tool.name} · ${tool.name}`,
  }));
  const selectableTools = tools.length > 0 ? tools.map((tool) => tool.name) : form.enabledTools;
  const setTools = (next: string[]) => setForm((current) => ({ ...current, enabledTools: next }));

  const applyPromptTemplate = (template: AgentPromptTemplate) => {
    setForm((current) => ({ ...current, systemPrompt: template.prompt }));
  };

  const choosePromptTemplate = (template: AgentPromptTemplate) => {
    if (settingsMutation.isPending) return;
    const current = form.systemPrompt.trim();
    if (!current || current === template.prompt.trim()) {
      applyPromptTemplate(template);
      return;
    }
    modal.confirm({
      title: `使用「${template.name}」模板？`,
      content: '当前系统提示词会被替换，保存修改后生效。',
      okText: '使用模板',
      cancelText: '取消',
      onOk: () => applyPromptTemplate(template),
    });
  };

  const saveForm = () => {
    if (!dirty || settingsMutation.isPending) return;
    settingsMutation.mutate({
      systemPrompt: form.systemPrompt.trim(),
      temperature: form.temperature,
      maxSteps: Math.round(form.maxSteps),
      historyLimit: Math.round(form.historyLimit),
      contextMaxChars: Math.round(form.contextMaxChars),
      maxTokens: Math.max(0, Math.round(form.maxTokens)),
      enabledTools: form.enabledTools,
    });
  };

  const statusText = available ? 'Agent 可用' : data?.configured ? 'Agent 不可用' : 'Agent 未启用';
  const unavailableHint = data?.configured
    ? 'Agent 暂不可用，请到「API Key」页面检查模型配置并点击「应用到 Agent」；若仍不可用，请检查服务端环境变量。仍可提前保存这里的设置。'
    : 'Agent 尚未启用，请先到「API Key」页面保存配置并应用到 Agent。仍可提前保存这里的设置。';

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
              </BeFlex>
              <BeLink className="wb-settings-exceptions" onClick={() => navigate('/reply-settings')}>
                回复管理 <ArrowRightOutlined />
              </BeLink>
            </BeFlex>

            {!available ? (
              <BePanel className="wb-agent-settings-warning wb-settings-warning">{unavailableHint}</BePanel>
            ) : null}

            <BePanel className="wb-settings-section" aria-labelledby="wb-agent-custom-title">
              <BeStack className="wb-settings-section-heading" gap={0}>
                <BeTitle id="wb-agent-custom-title">提示词与运行参数</BeTitle>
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
                  <BeFlex className="wb-prompt-template-row" align="center" wrap="wrap" gap={7}>
                    <BeText as="span" className="wb-form-hint">场景模板</BeText>
                    {AGENT_PROMPT_TEMPLATES.map((template) => (
                      <BeTooltip key={template.id} title={template.description}>
                        <BeButton
                          size="small"
                          type={form.systemPrompt.trim() === template.prompt.trim() ? 'primary' : 'default'}
                          disabled={settingsMutation.isPending}
                          onClick={() => choosePromptTemplate(template)}
                        >
                          {template.name}
                        </BeButton>
                      </BeTooltip>
                    ))}
                  </BeFlex>
                  <BeText as="span" className="wb-form-hint">留空使用默认提示词；选择场景模板会替换当前内容，保存后生效。</BeText>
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
                  <BeTitle className="wb-settings-subtitle">运行参数</BeTitle>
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
                        min={0}
                        max={200}
                        step={1}
                        precision={0}
                        disabled={settingsMutation.isPending}
                        onChange={(value) => { if (typeof value === 'number') setForm((current) => ({ ...current, maxSteps: value })); }}
                        style={{ width: '100%' }}
                      />
                      <BeText as="span" className="wb-form-hint">0–200，0 表示无上限</BeText>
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
                      <BeText as="label" strong>上下文容量上限（字符）</BeText>
                      <BeInputNumber
                        value={form.contextMaxChars}
                        min={0}
                        max={1000000}
                        step={1000}
                        precision={0}
                        disabled={settingsMutation.isPending}
                        onChange={(value) => { if (typeof value === 'number') setForm((current) => ({ ...current, contextMaxChars: value })); }}
                        style={{ width: '100%' }}
                      />
                      <BeText as="span" className="wb-form-hint">0–1000000，0 表示无上限；有限值下超出预算会压缩为摘要并截断超长内容</BeText>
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
