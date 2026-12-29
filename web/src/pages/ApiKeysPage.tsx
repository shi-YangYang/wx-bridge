import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App } from 'antd';
import {
  ApiOutlined, CheckCircleFilled, DeleteOutlined, ExclamationCircleFilled, KeyOutlined,
  LinkOutlined, PlusOutlined, ReloadOutlined, SaveOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import { api, errorMessage } from '@/lib/api';
import type { AgentApiKeysResponse, AgentApiProfile, AgentModelInfo, AgentSettingsResponse, ApiConnectionResult } from '@/lib/types';
import {
  BeButton, BeFlex, BeIconButton, BeInput, BePanel, BePasswordInput, BePopconfirm,
  BeSelect, BeStack, BeTag, BeText,
} from '@/components/beui';
import { PageActions } from '@/components/PageChrome';
import { ErrorState, LoadingBlock } from '@/components/ui';

interface SubscriptionPreset {
  id: string;
  label: string;
  name: string;
  baseUrl: string;
}

/** 内置订阅：只预填名称与 Base URL，Key 始终由用户自己填写；需要的请求头由服务端按 presetId 自动附带。 */
const PRESETS: SubscriptionPreset[] = [
  { id: 'opencode-go', label: 'OpenCode Go', name: 'OpenCode Go', baseUrl: 'https://opencode.ai/zen/go/v1' },
  {
    id: 'aliyun-token-plan', label: '阿里云 Token Plan', name: '阿里云 Token Plan',
    baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  },
  {
    id: 'aliyun-coding-plan', label: '阿里云 Coding Plan', name: '阿里云 Coding Plan',
    baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
  },
  {
    id: 'zhipu-coding-plan', label: '智谱 GLM Coding Plan', name: '智谱 GLM Coding Plan',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
  },
  { id: 'openrouter', label: 'OpenRouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'custom', label: '自定义', name: '自定义 API', baseUrl: '' },
];
const DEFAULT_PRESET = PRESETS[0];
const NEW_ID = '__new__';

function presetById(id: string): SubscriptionPreset | undefined {
  return PRESETS.find((preset) => preset.id === id);
}

function detectPresetId(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, '').toLowerCase();
  return PRESETS.find((preset) => preset.baseUrl && preset.baseUrl.toLowerCase() === normalized)?.id ?? 'custom';
}

interface FormState { name: string; baseUrl: string; apiKey: string; presetId: string }
interface TestRequest { seq: number; contextId: string; isNewContext: boolean; form: FormState }
interface SaveRequest { contextId: string; isNewContext: boolean; form: FormState }
interface SettingsApplyRequest { profileId: string; model: string; reasoningEffort: string }

function formFromPreset(preset: SubscriptionPreset): FormState {
  return { name: preset.name, baseUrl: preset.baseUrl, apiKey: '', presetId: preset.id };
}

function formFromProfile(profile?: AgentApiProfile): FormState {
  if (!profile) return formFromPreset(DEFAULT_PRESET);
  return {
    name: profile.name,
    baseUrl: profile.baseUrl,
    apiKey: '',
    presetId: profile.presetId || detectPresetId(profile.baseUrl),
  };
}

function effortForModel(model: AgentModelInfo | undefined, current?: string): string {
  if (!model?.reasoning) return '';
  if (current && model.reasoningEfforts.includes(current)) return current;
  return model.defaultReasoningEffort || model.reasoningEfforts[0] || '';
}

export function ApiKeysPage() {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [editingId, setEditingId] = useState<string>(NEW_ID);
  const [form, setForm] = useState<FormState>(formFromPreset(DEFAULT_PRESET));
  const [testResult, setTestResult] = useState<ApiConnectionResult | null>(null);
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedEffort, setSelectedEffort] = useState('');
  const [modelErrors, setModelErrors] = useState<Record<string, string>>({});
  const initializedRef = useRef(false);
  const autoFetchedRef = useRef(new Set<string>());
  const draftsRef = useRef(new Map<string, FormState>());
  const activeContextRef = useRef<string>(NEW_ID);
  const testSeqRef = useRef(0);

  const keysQuery = useQuery({
    queryKey: ['agent', 'api-keys'],
    queryFn: () => api<AgentApiKeysResponse>('/api/agent/api-keys'),
  });
  const settingsQuery = useQuery({
    queryKey: ['agent', 'settings'],
    queryFn: () => api<AgentSettingsResponse>('/api/agent/settings'),
  });
  const data = keysQuery.data;
  const profiles = data?.profiles ?? [];
  const editingProfile = profiles.find((profile) => profile.id === editingId);
  const isNew = editingId === NEW_ID;
  const invalidateTest = () => {
    testSeqRef.current += 1;
    setTestResult(null);
  };
  const saveDraft = (contextId: string, value: FormState) => {
    draftsRef.current.set(contextId, { ...value });
  };
  const restoreDraft = (contextId: string, fallback: FormState) => (
    draftsRef.current.get(contextId) ?? fallback
  );

  useEffect(() => {
    if (!data || initializedRef.current) return;
    initializedRef.current = true;
    const initial = data.profiles.find((profile) => profile.active) ?? data.profiles[0];
    if (initial) {
      activeContextRef.current = initial.id;
      setEditingId(initial.id);
      setForm(restoreDraft(initial.id, formFromProfile(initial)));
    } else {
      activeContextRef.current = NEW_ID;
      setEditingId(NEW_ID);
      setForm(restoreDraft(NEW_ID, formFromPreset(DEFAULT_PRESET)));
    }
  }, [data]);

  useEffect(() => {
    const settings = settingsQuery.data;
    if (!settings || !data) return;
    const active = data.profiles.find((profile) => profile.active);
    if (!isNew && active?.id !== editingId) return;
    setSelectedModel((current) => current || settings.model);
    setSelectedEffort((current) => current || settings.reasoningEffort);
  }, [settingsQuery.data, data, editingId, isNew]);

  const modelsQuery = useQuery({
    queryKey: ['agent', 'api-models', editingId],
    queryFn: () => api<{ profileId: string; fetchedAt: number | null; models: AgentModelInfo[] }>(`/api/agent/api-keys/${encodeURIComponent(editingId)}/models`),
    enabled: !isNew,
  });
  const modelsData = modelsQuery.data?.profileId === editingId ? modelsQuery.data : null;
  const models = modelsData?.models ?? [];
  const clearModelError = (id: string) => {
    setModelErrors((previous) => {
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  };

  useEffect(() => {
    if (isNew || modelsData?.profileId !== editingId || modelsData.models.length === 0) return;
    const list = modelsData.models;
    const currentInfo = list.find((model) => model.id === selectedModel);
    const target = currentInfo ?? list.find((model) => model.id === settingsQuery.data?.model) ?? list[0];
    if (!currentInfo) setSelectedModel(target.id);
    const nextEffort = effortForModel(target, currentInfo ? selectedEffort : undefined);
    if (nextEffort !== selectedEffort) setSelectedEffort(nextEffort);
  }, [isNew, editingId, modelsData, settingsQuery.data?.model, selectedModel, selectedEffort]);

  const modelsMutation = useMutation({
    mutationFn: (request: { profileId: string; contextId: string }) => api<{ profileId: string; fetchedAt: number; models: AgentModelInfo[] }>(
      `/api/agent/api-keys/${encodeURIComponent(request.profileId)}/models`,
      { method: 'POST', body: {} },
    ),
    onMutate: (request) => { clearModelError(request.profileId); },
    onSuccess: (result) => {
      clearModelError(result.profileId);
      queryClient.setQueryData(['agent', 'api-models', result.profileId], { ...result });
      queryClient.setQueryData<AgentApiKeysResponse>(['agent', 'api-keys'], (old) => (
        old && old.activeId === result.profileId
          ? { ...old, cachedModels: result.models, modelsFetchedAt: result.fetchedAt }
          : old
      ));
    },
    onError: (error, request) => {
      setModelErrors((previous) => ({ ...previous, [request.profileId]: errorMessage(error) }));
      if (activeContextRef.current === request.contextId) toast.error(errorMessage(error));
    },
  });

  // 打开或保存已有 API 后自动获取模型目录与思考强度（10 分钟内复用缓存，无需手动点击）。
  useEffect(() => {
    if (isNew || !editingProfile || modelsQuery.isLoading || modelsQuery.isFetching) return;
    const fetchedAt = modelsData?.fetchedAt ?? 0;
    const fresh = modelsData && modelsData.models.length > 0 && Date.now() - fetchedAt < 10 * 60_000;
    if (fresh || autoFetchedRef.current.has(editingId)) return;
    autoFetchedRef.current.add(editingId);
    modelsMutation.mutate({ profileId: editingId, contextId: editingId });
  }, [editingId, editingProfile, isNew, modelsData, modelsQuery.isFetching, modelsQuery.isLoading]);

  const saveMutation = useMutation({
    mutationFn: (request: SaveRequest) => api<AgentApiKeysResponse & { savedProfileId: string }>('/api/agent/api-keys', {
      method: 'POST',
      body: {
        ...(!request.isNewContext ? { id: request.contextId } : {}),
        name: request.form.name.trim(),
        baseUrl: request.form.baseUrl.trim(),
        presetId: request.form.presetId,
        ...(request.form.apiKey.trim() ? { apiKey: request.form.apiKey.trim() } : {}),
      },
    }),
    onSuccess: (next, request) => {
      const savedId = next.savedProfileId;
      queryClient.setQueryData(['agent', 'api-keys'], next);
      queryClient.setQueryData(['agent', 'api-models', savedId], { profileId: savedId, fetchedAt: null, models: [] });
      autoFetchedRef.current.delete(savedId);
      draftsRef.current.delete(savedId);
      if (request.isNewContext) draftsRef.current.delete(NEW_ID);
      if (activeContextRef.current === request.contextId) {
        activeContextRef.current = savedId;
        setEditingId(savedId);
        const saved = next.profiles.find((profile) => profile.id === savedId);
        setForm(formFromProfile(saved));
        invalidateTest();
      }
      void queryClient.invalidateQueries({ queryKey: ['agent', 'settings'] });
      void queryClient.invalidateQueries({ queryKey: ['agent', 'tools'] });
      toast.success('API 已保存，正在自动获取模型与思考强度');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const testMutation = useMutation({
    mutationFn: (request: TestRequest) => api<ApiConnectionResult>('/api/agent/api-keys/test', {
      method: 'POST',
      body: {
        ...(!request.isNewContext ? { id: request.contextId } : {}),
        baseUrl: request.form.baseUrl.trim(),
        presetId: request.form.presetId,
        ...(request.form.apiKey.trim() ? { apiKey: request.form.apiKey.trim() } : {}),
      },
    }),
    onSuccess: (result, request) => {
      if (request.seq !== testSeqRef.current || request.contextId !== activeContextRef.current) return;
      setTestResult(result);
    },
    onError: (error, request) => {
      if (request.seq !== testSeqRef.current || request.contextId !== activeContextRef.current) return;
      setTestResult({ ok: false, status: 0, latencyMs: 0, message: errorMessage(error) });
    },
  });

  const activateMutation = useMutation({
    mutationFn: (request: SettingsApplyRequest) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: {
        profileId: request.profileId,
        model: request.model,
        reasoningEffort: request.reasoningEffort,
      },
    }),
    onSuccess: (next) => {
      queryClient.setQueryData(['agent', 'settings'], next);
      void queryClient.invalidateQueries({ queryKey: ['agent', 'api-keys'] });
      void queryClient.invalidateQueries({ queryKey: ['agent', 'settings'] });
      void queryClient.invalidateQueries({ queryKey: ['agent', 'tools'] });
      if (next.available) toast.success('已切换当前 API 并应用模型');
      else toast.warning('API 已切换，但 Agent 仍不可用；请检查服务端是否显式禁用了 Agent');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api<AgentApiKeysResponse>(`/api/agent/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: (next, deletedId) => {
      queryClient.setQueryData(['agent', 'api-keys'], next);
      queryClient.removeQueries({ queryKey: ['agent', 'api-models'] });
      draftsRef.current.delete(deletedId);
      const currentStillExists = next.profiles.some((profile) => profile.id === activeContextRef.current);
      if (activeContextRef.current === deletedId || !currentStillExists) {
        const nextProfile = next.profiles.find((profile) => profile.active) ?? next.profiles[0];
        const nextContext = nextProfile?.id ?? NEW_ID;
        activeContextRef.current = nextContext;
        setEditingId(nextContext);
        setForm(nextProfile ? restoreDraft(nextProfile.id, formFromProfile(nextProfile)) : restoreDraft(NEW_ID, formFromPreset(DEFAULT_PRESET)));
        setSelectedModel(settingsQuery.data?.model || '');
        setSelectedEffort(settingsQuery.data?.reasoningEffort || '');
        invalidateTest();
      }
      void queryClient.invalidateQueries({ queryKey: ['agent', 'settings'] });
      toast.success('API 已删除');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const applyModelMutation = useMutation({
    mutationFn: (request: SettingsApplyRequest) => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: {
        profileId: request.profileId,
        model: request.model,
        reasoningEffort: request.reasoningEffort,
      },
    }),
    onSuccess: (next) => {
      queryClient.setQueryData(['agent', 'settings'], next);
      void queryClient.invalidateQueries({ queryKey: ['agent', 'api-keys'] });
      void queryClient.invalidateQueries({ queryKey: ['agent', 'tools'] });
      if (next.available) toast.success('已应用到 Agent');
      else toast.warning('模型已保存，但 Agent 仍不可用；请检查服务端是否显式禁用了 Agent');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const modelInfo = useMemo(() => models.find((model) => model.id === selectedModel), [models, selectedModel]);

  const commitContext = (contextId: string, nextForm: FormState) => {
    activeContextRef.current = contextId;
    setEditingId(contextId);
    setForm(nextForm);
    invalidateTest();
  };
  const updateForm = (patch: Partial<FormState>) => {
    setForm((current) => {
      const next = { ...current, ...patch };
      draftsRef.current.set(activeContextRef.current, next);
      return next;
    });
    invalidateTest();
  };
  const selectProfile = (profile: AgentApiProfile) => {
    if (profile.id === activeContextRef.current) return;
    saveDraft(activeContextRef.current, form);
    commitContext(profile.id, restoreDraft(profile.id, formFromProfile(profile)));
    const cached = queryClient.getQueryData<{ models: AgentModelInfo[] }>(['agent', 'api-models', profile.id])?.models ?? [];
    const candidate = cached.find((model) => model.id === settingsQuery.data?.model) ?? cached[0];
    if (candidate) {
      setSelectedModel(candidate.id);
      setSelectedEffort(effortForModel(candidate));
    } else if (profile.active) {
      setSelectedModel(settingsQuery.data?.model || '');
      setSelectedEffort(settingsQuery.data?.reasoningEffort || '');
    } else {
      setSelectedModel('');
      setSelectedEffort('');
    }
  };
  const startPreset = (preset: SubscriptionPreset) => {
    if (activeContextRef.current === NEW_ID) {
      toast.info('当前正在编辑新增配置，已保留填写内容');
      return;
    }
    saveDraft(activeContextRef.current, form);
    commitContext(NEW_ID, restoreDraft(NEW_ID, formFromPreset(preset)));
    setSelectedModel('');
    setSelectedEffort('');
  };
  const applyPreset = (preset: SubscriptionPreset) => {
    setForm((current) => {
      const next = {
        ...current,
        name: preset.name,
        baseUrl: preset.baseUrl,
        presetId: preset.id,
      };
      draftsRef.current.set(activeContextRef.current, next);
      return next;
    });
    invalidateTest();
  };
  const chooseModel = (id: string) => {
    setSelectedModel(id);
    const info = models.find((model) => model.id === id);
    setSelectedEffort(info?.reasoning ? (info.defaultReasoningEffort || info.reasoningEfforts[0] || '') : '');
  };
  const runTest = () => {
    const seq = testSeqRef.current + 1;
    testSeqRef.current = seq;
    testMutation.mutate({
      seq,
      contextId: activeContextRef.current,
      isNewContext: isNew,
      form: { ...form },
    });
  };

  if (keysQuery.isLoading || settingsQuery.isLoading) return <LoadingBlock rows={5} />;
  if (keysQuery.isError || settingsQuery.isError) {
    return <ErrorState error={keysQuery.error ?? settingsQuery.error} onRetry={() => { void keysQuery.refetch(); void settingsQuery.refetch(); }} />;
  }

  const effortChoices = modelInfo?.reasoning ? modelInfo.reasoningEfforts : [];
  const effortOptions = [
    { value: '', label: '自动（不指定）' },
    ...effortChoices.map((effort) => ({ value: effort, label: `思考强度 · ${effort}` })),
    ...(selectedEffort && !effortChoices.includes(selectedEffort) ? [{ value: selectedEffort, label: `当前值 · ${selectedEffort}` }] : []),
  ];
  const modelOptions = models.map((model) => ({
    value: model.id,
    label: `${model.id}${model.reasoning ? ' · 支持思考强度' : ''}`,
  }));
  const selectModelOptions = modelOptions.length > 0 ? modelOptions : [{ value: selectedModel, label: selectedModel }].filter((item) => item.value);
  const currentModel = settingsQuery.data?.model || '—';
  const currentEffort = settingsQuery.data?.reasoningEffort || '';
  const saving = saveMutation.isPending && saveMutation.variables?.contextId === activeContextRef.current;
  const deleting = deleteMutation.isPending && deleteMutation.variables === editingId;
  const testing = testMutation.isPending
    && testMutation.variables?.seq === testSeqRef.current
    && testMutation.variables?.contextId === activeContextRef.current;
  const activating = activateMutation.isPending && activateMutation.variables?.profileId === editingId;
  const applyingModel = applyModelMutation.isPending && applyModelMutation.variables?.profileId === editingId;
  const canSave = Boolean(form.name.trim() && form.baseUrl.trim() && (!isNew || form.apiKey.trim()));
  const canTest = Boolean(form.baseUrl.trim() && (!isNew || form.apiKey.trim()));
  const fetchingModels = (modelsMutation.isPending && modelsMutation.variables?.profileId === editingId) || modelsQuery.isFetching;
  const modelLoadError = !isNew
    ? (modelErrors[editingId] ?? (modelsQuery.isError ? errorMessage(modelsQuery.error) : ''))
    : '';

  return (
    <>
      <PageActions>
        <BeFlex className="wb-apikey-top-actions" align="center" gap={8}>
          {profiles.length > 0 ? (
            <BeSelect
              className="wb-apikey-saved-select"
              value={isNew ? undefined : editingId}
              disabled={saving || deleting}
              options={profiles.map((profile) => ({
                value: profile.id,
                label: `${profile.name}${profile.active ? ' · 当前' : ''}`,
              }))}
              placeholder={`已保存 API（${profiles.length}）`}
              onChange={(value) => {
                const profile = profiles.find((item) => item.id === String(value));
                if (profile) selectProfile(profile);
              }}
            />
          ) : null}
          <BeButton icon={<PlusOutlined />} disabled={saving || deleting} onClick={() => startPreset(DEFAULT_PRESET)}>新增</BeButton>
        </BeFlex>
      </PageActions>
    <BeStack className="wb-apikey-page" gap={0}>
      <BePanel className="wb-apikey-card">
        <BeStack className="wb-apikey-form" gap={12}>
          <BeStack className="wb-apikey-field" gap={5}>
            <BeText as="label" strong className="wb-apikey-label">订阅预设</BeText>
            <BeSelect
              value={form.presetId}
              options={PRESETS.map((preset) => ({ value: preset.id, label: preset.label }))}
              onChange={(value) => {
                const preset = presetById(String(value));
                if (preset && preset.id !== form.presetId) applyPreset(preset);
              }}
              disabled={saving}
              style={{ width: '100%' }}
            />
          </BeStack>
          <BeStack className="wb-apikey-field" gap={5}>
            <BeText as="label" strong className="wb-apikey-label">名称</BeText>
            <BeInput
              value={form.name}
              onChange={(event) => updateForm({ name: event.target.value })}
              placeholder="例如：OpenCode Go"
              maxLength={60}
              prefix={<KeyOutlined />}
              disabled={saving}
            />
          </BeStack>
          <BeStack className="wb-apikey-field" gap={5}>
            <BeText as="label" strong className="wb-apikey-label">API 地址</BeText>
            <BeInput
              value={form.baseUrl}
              onChange={(event) => {
                const baseUrl = event.target.value;
                updateForm({ baseUrl, presetId: detectPresetId(baseUrl) });
              }}
              placeholder="https://…/v1"
              maxLength={500}
              prefix={<ApiOutlined />}
              disabled={saving}
            />
          </BeStack>
          <BeStack className="wb-apikey-field" gap={5}>
            <BeText as="label" strong className="wb-apikey-label">API Key</BeText>
            <BePasswordInput
              value={form.apiKey}
              onChange={(event) => updateForm({ apiKey: event.target.value })}
              placeholder={isNew ? '粘贴 API Key' : `已保存（${editingProfile?.keyPreview || '••••'}），留空不变`}
              autoComplete="new-password"
              maxLength={500}
              disabled={saving}
            />
          </BeStack>

          <BeFlex className="wb-apikey-actions" gap={8} wrap="wrap" align="center">
            <BeButton
              type="primary"
              icon={<SaveOutlined />}
              loading={saving}
              disabled={!canSave}
              onClick={() => saveMutation.mutate({ contextId: editingId, isNewContext: isNew, form: { ...form } })}
            >
              保存 API
            </BeButton>
            <BeButton
              icon={<LinkOutlined />}
              loading={testing}
              disabled={saving || !canTest}
              onClick={runTest}
            >
              连通性测试
            </BeButton>
            <BeButton
              icon={<ReloadOutlined />}
              loading={fetchingModels}
              disabled={isNew || saving}
              title={isNew ? '保存 API 后自动获取模型' : '获取最新模型 ID'}
              onClick={() => {
                if (isNew) { toast.warning('请先保存 API'); return; }
                modelsMutation.mutate({ profileId: editingId, contextId: editingId });
              }}
            >
              获取模型 ID
            </BeButton>
            {!isNew && editingProfile && !editingProfile.active ? (
              <BeButton
                icon={<ThunderboltOutlined />}
                loading={activating}
                disabled={!selectedModel || models.length === 0 || saving || fetchingModels || applyingModel}
                onClick={() => activateMutation.mutate({
                  profileId: editingId,
                  model: selectedModel.trim(),
                  reasoningEffort: modelInfo?.reasoning ? selectedEffort : '',
                })}
              >
                设为当前并应用
              </BeButton>
            ) : null}
            {!isNew ? (
              <BePopconfirm
                title="删除这个 API？"
                description="删除后将从本机移除该配置。"
                okText="删除"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                onConfirm={() => deleteMutation.mutate(editingId)}
              >
                <BeIconButton danger aria-label="删除 API" title="删除 API" icon={<DeleteOutlined />} loading={deleting} />
              </BePopconfirm>
            ) : null}
          </BeFlex>

          {testResult ? (
            <BePanel className={`wb-apikey-test-result ${testResult.ok ? 'is-ok' : 'is-fail'}`}>
              <BeFlex align="center" gap={7} wrap="wrap">
                {testResult.ok ? <CheckCircleFilled /> : <ExclamationCircleFilled />}
                <BeText strong className="wb-apikey-test-title">{testResult.ok ? '连接成功' : '连接失败'}</BeText>
                {testResult.latencyMs > 0 ? <BeTag color={testResult.ok ? 'success' : 'default'}>{testResult.latencyMs} ms</BeTag> : null}
                <BeText className="wb-apikey-test-message">{testResult.message}</BeText>
              </BeFlex>
            </BePanel>
          ) : null}
        </BeStack>
      </BePanel>

      <BePanel className="wb-apikey-card wb-apikey-models-card">
        {modelLoadError ? (
          <BePanel className="wb-apikey-model-error">
            <BeFlex align="center" gap={8} wrap="wrap">
              <ExclamationCircleFilled />
              <BeText className="wb-apikey-model-error-text">获取模型失败：{modelLoadError}</BeText>
              <BeButton
                size="small"
                loading={fetchingModels}
                onClick={() => {
                  if (modelsQuery.isError) void modelsQuery.refetch();
                  else modelsMutation.mutate({ profileId: editingId, contextId: editingId });
                }}
              >
                重试
              </BeButton>
            </BeFlex>
          </BePanel>
        ) : null}
        {fetchingModels ? (
          <BeFlex className="wb-apikey-models-status" justify="flex-end" gap={6} wrap="wrap">
            <BeTag color="processing">获取中…</BeTag>
          </BeFlex>
        ) : null}

        <BeFlex className="wb-apikey-select-row" gap={10} align="flex-end" wrap="wrap">
          <BeStack className="wb-apikey-field wb-apikey-field-grow" gap={5}>
            <BeText as="label" strong className="wb-apikey-label">Agent 模型 ID</BeText>
            <BeSelect
              showSearch
              allowClear={false}
              value={selectedModel || undefined}
              options={selectModelOptions}
              optionFilterProp="label"
              placeholder="选择模型 ID"
              style={{ width: '100%' }}
              onChange={(value) => chooseModel(String(value || ''))}
              notFoundContent="暂无模型"
            />
          </BeStack>
          <BeStack className="wb-apikey-field wb-apikey-field-effort" gap={5}>
            <BeText as="label" strong className="wb-apikey-label">思考强度</BeText>
            <BeSelect
              value={selectedEffort || ''}
              options={effortOptions}
              disabled={!modelInfo?.reasoning}
              placeholder={modelInfo?.reasoning ? '自动（不指定）' : '当前模型不支持'}
              style={{ width: '100%' }}
              onChange={(value) => setSelectedEffort(String(value || ''))}
            />
          </BeStack>
          <BeButton
            type="primary"
            icon={<ThunderboltOutlined />}
            loading={applyingModel}
            disabled={!selectedModel || models.length === 0 || saving || fetchingModels || isNew || activating}
            onClick={() => applyModelMutation.mutate({
              profileId: editingId,
              model: selectedModel.trim(),
              reasoningEffort: modelInfo?.reasoning ? selectedEffort : '',
            })}
          >
            应用到 Agent
          </BeButton>
        </BeFlex>

        <BeFlex className="wb-apikey-current-line" align="center" gap={6} wrap="wrap">
          <BeText type="secondary" className="wb-apikey-current-label">当前使用</BeText>
          <BeTag color="processing" className="wb-apikey-current-model">{currentModel}</BeTag>
          {currentEffort ? <BeTag color="purple">思考强度 {currentEffort}</BeTag> : null}
        </BeFlex>
      </BePanel>
    </BeStack>
    </>
  );
}
