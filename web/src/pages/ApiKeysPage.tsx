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
  BeButton, BeDivider, BeFlex, BeIconButton, BeInput, BePanel, BePasswordInput, BePopconfirm, BeRow,
  BeSelect, BeStack, BeTag, BeText, BeTitle,
} from '@/components/beui';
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

export function ApiKeysPage() {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [editingId, setEditingId] = useState<string>(NEW_ID);
  const [form, setForm] = useState<FormState>(formFromPreset(DEFAULT_PRESET));
  const [testResult, setTestResult] = useState<ApiConnectionResult | null>(null);
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedEffort, setSelectedEffort] = useState('');
  const [modelSearch, setModelSearch] = useState('');
  const initializedRef = useRef(false);
  const autoFetchedRef = useRef(new Set<string>());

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

  useEffect(() => {
    if (!data || initializedRef.current) return;
    initializedRef.current = true;
    const initial = data.profiles.find((profile) => profile.active) ?? data.profiles[0];
    if (initial) {
      setEditingId(initial.id);
      setForm(formFromProfile(initial));
    } else {
      setEditingId(NEW_ID);
      setForm(formFromPreset(DEFAULT_PRESET));
    }
  }, [data]);

  useEffect(() => {
    const settings = settingsQuery.data;
    if (!settings) return;
    setSelectedModel((current) => current || settings.model);
    setSelectedEffort((current) => current || settings.reasoningEffort);
  }, [settingsQuery.data]);

  const modelsQuery = useQuery({
    queryKey: ['agent', 'api-models', editingId],
    queryFn: () => api<{ profileId: string; fetchedAt: number | null; models: AgentModelInfo[] }>(`/api/agent/api-keys/${encodeURIComponent(editingId)}/models`),
    enabled: !isNew,
  });
  const models = modelsQuery.data?.models ?? [];

  const modelsMutation = useMutation({
    mutationFn: (id: string) => api<{ profileId: string; fetchedAt: number; models: AgentModelInfo[] }>(`/api/agent/api-keys/${encodeURIComponent(id)}/models`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      queryClient.setQueryData(['agent', 'api-models', result.profileId], { ...result });
      queryClient.setQueryData<AgentApiKeysResponse>(['agent', 'api-keys'], (old) => (
        old && old.activeId === result.profileId
          ? { ...old, cachedModels: result.models, modelsFetchedAt: result.fetchedAt }
          : old
      ));
      if (selectedModel) {
        const info = result.models.find((model) => model.id === selectedModel);
        if (info?.reasoning && !info.reasoningEfforts.includes(selectedEffort)) {
          setSelectedEffort(info.defaultReasoningEffort || info.reasoningEfforts[0] || '');
        }
      }
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  // 打开或保存已有 API 后自动获取模型目录与思考强度（10 分钟内复用缓存，无需手动点击）。
  useEffect(() => {
    if (isNew || !editingProfile || modelsQuery.isLoading || modelsQuery.isFetching) return;
    const fetchedAt = modelsQuery.data?.fetchedAt ?? 0;
    const fresh = modelsQuery.data && modelsQuery.data.models.length > 0 && Date.now() - fetchedAt < 10 * 60_000;
    if (fresh || autoFetchedRef.current.has(editingId)) return;
    autoFetchedRef.current.add(editingId);
    modelsMutation.mutate(editingId);
  }, [editingId, editingProfile, isNew, modelsQuery.data, modelsQuery.isFetching, modelsQuery.isLoading]);

  const saveMutation = useMutation({
    mutationFn: () => api<AgentApiKeysResponse & { savedProfileId: string }>('/api/agent/api-keys', {
      method: 'POST',
      body: {
        ...(!isNew ? { id: editingId } : {}),
        name: form.name.trim(),
        baseUrl: form.baseUrl.trim(),
        presetId: form.presetId,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      },
    }),
    onSuccess: (next) => {
      const savedId = next.savedProfileId;
      queryClient.setQueryData(['agent', 'api-keys'], next);
      queryClient.setQueryData(['agent', 'api-models', savedId], { profileId: savedId, fetchedAt: null, models: [] });
      autoFetchedRef.current.delete(savedId);
      setEditingId(savedId);
      const saved = next.profiles.find((profile) => profile.id === savedId);
      setForm(formFromProfile(saved));
      setTestResult(null);
      setModelSearch('');
      void queryClient.invalidateQueries({ queryKey: ['agent', 'settings'] });
      void queryClient.invalidateQueries({ queryKey: ['agent', 'tools'] });
      toast.success('API 已保存，正在自动获取模型与思考强度');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const testMutation = useMutation({
    mutationFn: () => api<ApiConnectionResult>('/api/agent/api-keys/test', {
      method: 'POST',
      body: {
        ...(!isNew ? { id: editingId } : {}),
        baseUrl: form.baseUrl.trim(),
        presetId: form.presetId,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      },
    }),
    onSuccess: (result) => setTestResult(result),
    onError: (error) => setTestResult({ ok: false, status: 0, latencyMs: 0, message: errorMessage(error) }),
  });

  const activateMutation = useMutation({
    mutationFn: (id: string) => api<AgentApiKeysResponse>(`/api/agent/api-keys/${encodeURIComponent(id)}/activate`, { method: 'POST', body: {} }),
    onSuccess: (next) => {
      queryClient.setQueryData(['agent', 'api-keys'], next);
      autoFetchedRef.current.delete(next.activeId ?? '');
      void queryClient.invalidateQueries({ queryKey: ['agent', 'settings'] });
      void queryClient.invalidateQueries({ queryKey: ['agent', 'tools'] });
      toast.success('已切换当前 API');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api<AgentApiKeysResponse>(`/api/agent/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: (next) => {
      queryClient.setQueryData(['agent', 'api-keys'], next);
      queryClient.removeQueries({ queryKey: ['agent', 'api-models'] });
      const nextProfile = next.profiles.find((profile) => profile.active) ?? next.profiles[0];
      setEditingId(nextProfile?.id ?? NEW_ID);
      setForm(formFromProfile(nextProfile));
      setTestResult(null);
      setModelSearch('');
      setSelectedModel(settingsQuery.data?.model || '');
      setSelectedEffort(settingsQuery.data?.reasoningEffort || '');
      void queryClient.invalidateQueries({ queryKey: ['agent', 'settings'] });
      toast.success('API 已删除');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const applyModelMutation = useMutation({
    mutationFn: () => api<AgentSettingsResponse>('/api/agent/settings', {
      method: 'PUT',
      body: {
        model: selectedModel.trim(),
        reasoningEffort: modelInfo?.reasoning ? selectedEffort : '',
      },
    }),
    onSuccess: (next) => {
      queryClient.setQueryData(['agent', 'settings'], next);
      toast.success('已更新 Agent 默认模型');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const modelInfo = useMemo(() => models.find((model) => model.id === selectedModel), [models, selectedModel]);
  const filteredModels = useMemo(() => {
    const needle = modelSearch.trim().toLowerCase();
    const list = needle
      ? models.filter((model) => model.id.toLowerCase().includes(needle))
      : models;
    return list.slice(0, 80);
  }, [models, modelSearch]);

  const updateForm = (patch: Partial<FormState>) => {
    setForm((current) => ({ ...current, ...patch }));
    setTestResult(null);
  };
  const selectProfile = (profile: AgentApiProfile) => {
    setEditingId(profile.id);
    setForm(formFromProfile(profile));
    setTestResult(null);
    setModelSearch('');
  };
  const startPreset = (preset: SubscriptionPreset) => {
    setEditingId(NEW_ID);
    setForm(formFromPreset(preset));
    setTestResult(null);
    setModelSearch('');
  };
  const chooseModel = (id: string) => {
    setSelectedModel(id);
    const info = models.find((model) => model.id === id);
    setSelectedEffort(info?.reasoning ? (info.defaultReasoningEffort || info.reasoningEfforts[0] || '') : '');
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
  const saving = saveMutation.isPending;
  const canSave = Boolean(form.name.trim() && form.baseUrl.trim() && (!isNew || form.apiKey.trim()));
  const canTest = Boolean(form.baseUrl.trim() && (!isNew || form.apiKey.trim()));
  const fetchingModels = modelsMutation.isPending || modelsQuery.isFetching;
  const hasReasoningModels = models.some((model) => model.reasoning);

  return (
    <BeStack className="wb-apikey-page" gap={16}>
      <BeFlex className="wb-apikey-top" justify="space-between" align="center" wrap="wrap" gap={10}>
        <BeTitle className="wb-apikey-title">API Key 配置</BeTitle>
        <BeFlex align="center" wrap="wrap" gap={8}>
          {profiles.length > 0 ? (
            <BeSelect
              className="wb-apikey-saved-select"
              value={isNew ? undefined : editingId}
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
          <BeButton icon={<PlusOutlined />} onClick={() => startPreset(DEFAULT_PRESET)}>新增</BeButton>
        </BeFlex>
      </BeFlex>

      <BePanel className="wb-apikey-card">
        <BeFlex className="wb-apikey-card-head" justify="space-between" align="center" wrap="wrap" gap={8}>
          <BeTitle className="wb-apikey-card-title">{isNew ? '添加 API' : '编辑 API'}</BeTitle>
          {editingProfile?.active ? <BeTag color="success">当前使用</BeTag> : null}
        </BeFlex>

        <BeStack className="wb-apikey-presets" gap={8}>
          <BeFlex gap={8} wrap="wrap">
            {PRESETS.map((preset) => (
              <BeButton
                key={preset.id}
                size="small"
                className={`wb-apikey-preset${form.presetId === preset.id ? ' is-active' : ''}`}
                onClick={() => { if (form.presetId !== preset.id) startPreset(preset); }}
              >
                {preset.label}
              </BeButton>
            ))}
          </BeFlex>
        </BeStack>

        <BeStack className="wb-apikey-form" gap={12}>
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
              onClick={() => saveMutation.mutate()}
            >
              保存 API
            </BeButton>
            <BeButton
              icon={<LinkOutlined />}
              loading={testMutation.isPending}
              disabled={saving || !canTest}
              onClick={() => testMutation.mutate()}
            >
              测试连接
            </BeButton>
            <BeButton
              icon={<ReloadOutlined />}
              loading={fetchingModels}
              disabled={isNew || saving}
              title={isNew ? '保存 API 后自动获取模型' : '获取最新模型 ID'}
              onClick={() => {
                if (isNew) { toast.warning('请先保存 API'); return; }
                modelsMutation.mutate(editingId);
              }}
            >
              获取模型 ID
            </BeButton>
            {!isNew && editingProfile && !editingProfile.active ? (
              <BeButton
                icon={<ThunderboltOutlined />}
                loading={activateMutation.isPending}
                onClick={() => activateMutation.mutate(editingId)}
              >
                设为当前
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
                <BeIconButton danger aria-label="删除 API" title="删除 API" icon={<DeleteOutlined />} loading={deleteMutation.isPending} />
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
        <BeFlex className="wb-apikey-card-head" justify="space-between" align="center" wrap="wrap" gap={8}>
          <BeTitle className="wb-apikey-card-title">模型与思考强度</BeTitle>
          {fetchingModels ? <BeTag color="processing">获取中…</BeTag> : hasReasoningModels ? <BeTag color="purple">思考强度已自动读取</BeTag> : null}
        </BeFlex>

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
            loading={applyModelMutation.isPending}
            disabled={!selectedModel || saving || fetchingModels}
            onClick={() => applyModelMutation.mutate()}
          >
            应用到 Agent
          </BeButton>
        </BeFlex>

        <BeFlex className="wb-apikey-current-line" align="center" gap={6} wrap="wrap">
          <BeText type="secondary" className="wb-apikey-current-label">当前使用</BeText>
          <BeTag color="processing" className="wb-apikey-current-model">{currentModel}</BeTag>
          {currentEffort ? <BeTag color="purple">思考强度 {currentEffort}</BeTag> : null}
        </BeFlex>

        <BeDivider />

        {models.length === 0 ? (
          <BeFlex className="wb-apikey-models-empty" justify="center" align="center">
            <BeText type="secondary">{isNew ? '保存 API 后自动获取模型与思考强度' : fetchingModels ? '正在获取模型与思考强度…' : '暂无模型，点击「获取模型 ID」重试'}</BeText>
          </BeFlex>
        ) : (
          <BeStack className="wb-apikey-model-area" gap={8}>
            <BeInput
              allowClear
              value={modelSearch}
              onChange={(event) => setModelSearch(event.target.value)}
              placeholder="搜索模型 ID"
              className="wb-apikey-model-search"
            />
            <BeStack className="wb-apikey-model-list" gap={5}>
              {filteredModels.length === 0 ? (
                <BeText type="secondary" className="wb-apikey-model-no-match">没有匹配的模型</BeText>
              ) : filteredModels.map((model) => (
                <BeButton
                  key={model.id}
                  type="text"
                  className={`wb-apikey-model-row${selectedModel === model.id ? ' is-selected' : ''}`}
                  onClick={() => chooseModel(model.id)}
                >
                  <BeFlex className="wb-apikey-model-line" justify="space-between" align="center" gap={10} wrap="wrap">
                    <BeText as="span" strong className="wb-apikey-model-id">{model.id}</BeText>
                    {model.reasoning ? (
                      <BeTag color="purple" className="wb-apikey-model-effort">思考 {model.reasoningEfforts.join(' / ')}</BeTag>
                    ) : null}
                  </BeFlex>
                </BeButton>
              ))}
            </BeStack>
          </BeStack>
        )}
      </BePanel>
    </BeStack>
  );
}
