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
  BeButton, BeDivider, BeIconButton, BeInput, BePanel, BePasswordInput, BePopconfirm, BeRow,
  BeSelect, BeStack, BeTag, BeText, BeTitle, BeTooltip,
} from '@/components/beui';
import { ErrorState, LoadingBlock } from '@/components/ui';

const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
const NEW_ID = '__new__';

interface FormState { name: string; baseUrl: string; apiKey: string }

function formFromProfile(profile?: AgentApiProfile): FormState {
  return { name: profile?.name ?? '', baseUrl: profile?.baseUrl ?? DEFAULT_BASE_URL, apiKey: '' };
}

export function ApiKeysPage() {
  const { message: toast } = App.useApp();
  const queryClient = useQueryClient();
  const [editingId, setEditingId] = useState<string>(NEW_ID);
  const [form, setForm] = useState<FormState>(formFromProfile());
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
      setForm(formFromProfile());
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
      if (modelsQuery.data?.profileId === result.profileId || editingId === result.profileId) {
        // 隐式取得 OpenRouter 模型的 supported_efforts，无需额外按钮
        if (selectedModel) {
          const info = result.models.find((model) => model.id === selectedModel);
          if (info?.reasoning && !info.reasoningEfforts.includes(selectedEffort)) {
            setSelectedEffort(info.defaultReasoningEffort || info.reasoningEfforts[0] || '');
          }
        }
      }
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  // 选择已有 API 后隐式刷新模型与思考强度目录（10 分钟内缓存不重复请求）。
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
      toast.success('API 配置已保存，正在自动获取模型与思考强度');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const testMutation = useMutation({
    mutationFn: () => api<ApiConnectionResult>('/api/agent/api-keys/test', {
      method: 'POST',
      body: {
        ...(!isNew ? { id: editingId } : {}),
        baseUrl: form.baseUrl.trim(),
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      },
    }),
    onSuccess: (result) => setTestResult(result),
    onError: (error) => {
      setTestResult({ ok: false, status: 0, latencyMs: 0, message: errorMessage(error) });
    },
  });

  const activateMutation = useMutation({
    mutationFn: (id: string) => api<AgentApiKeysResponse>(`/api/agent/api-keys/${encodeURIComponent(id)}/activate`, { method: 'POST', body: {} }),
    onSuccess: (next) => {
      queryClient.setQueryData(['agent', 'api-keys'], next);
      autoFetchedRef.current.delete(next.activeId ?? '');
      void queryClient.invalidateQueries({ queryKey: ['agent', 'settings'] });
      void queryClient.invalidateQueries({ queryKey: ['agent', 'tools'] });
      toast.success('已切换当前使用的 API');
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
      setSelectedModel('');
      setSelectedEffort('');
      void queryClient.invalidateQueries({ queryKey: ['agent', 'settings'] });
      toast.success('API 配置已删除');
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
      ? models.filter((model) => model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle))
      : models;
    return list.slice(0, 80);
  }, [models, modelSearch]);

  const selectProfile = (profile: AgentApiProfile) => {
    setEditingId(profile.id);
    setForm(formFromProfile(profile));
    setTestResult(null);
    setModelSearch('');
  };
  const startNew = () => {
    setEditingId(NEW_ID);
    setForm(formFromProfile());
    setTestResult(null);
    setModelSearch('');
  };
  const updateForm = (patch: Partial<FormState>) => {
    setForm((current) => ({ ...current, ...patch }));
    setTestResult(null);
  };

  if (keysQuery.isLoading || settingsQuery.isLoading) return <LoadingBlock rows={6} />;
  if (keysQuery.isError || !data) {
    return <ErrorState error={keysQuery.error} onRetry={() => void keysQuery.refetch()} />;
  }

  const effortOptions = [
    { value: '', label: '自动（不指定）' },
    ...(modelInfo?.reasoning ? (modelInfo.reasoningEfforts.length ? modelInfo.reasoningEfforts : ['low', 'medium', 'high']).map((value) => ({ value, label: `思考强度 · ${value}` })) : []),
  ];
  const currentModel = settingsQuery.data?.model || settingsQuery.data?.provider?.model || '—';
  const currentEffort = settingsQuery.data?.reasoningEffort || '';
  const modelOptions = models.map((model) => ({
    value: model.id,
    label: `${model.id}${model.reasoning ? ' · 支持思考强度' : ''}`,
  }));
  const modelSelectOptions = modelOptions.length > 0 ? modelOptions : [{ value: selectedModel, label: selectedModel }].filter((item) => item.value);

  return (
    <BeStack className="wb-apikey-page" gap={0}>
      <BeStack className="wb-apikey-layout" gap={16}>
        <BeRow className="wb-apikey-head" justify="space-between" align="center" wrap gap={12}>
          <BeStack gap={2}>
            <BeTitle>API Key 配置</BeTitle>
            <BeText className="wb-muted">管理模型服务的 API Key，支持测试连接、获取模型与 OpenRouter 思考强度。</BeText>
          </BeStack>
          <BeRow gap={8} wrap>
            <BeButton icon={<PlusOutlined />} onClick={startNew}>新增 API</BeButton>
            <BeButton icon={<ReloadOutlined />} loading={keysQuery.isFetching} onClick={() => void keysQuery.refetch()}>刷新配置</BeButton>
          </BeRow>
        </BeRow>

        <BeRow className="wb-apikey-grid" align="stretch" gap={16} wrap>
          <BePanel className="wb-apikey-profiles">
            <BeRow justify="space-between" align="center">
              <BeTitle className="wb-apikey-section-title">模型服务</BeTitle>
              <BeTag color={profiles.length > 0 ? 'processing' : 'default'}>{profiles.length > 0 ? `${profiles.length} 个 API` : '未添加'}</BeTag>
            </BeRow>
            {profiles.length === 0 ? (
              <BePanel className="wb-apikey-empty">
                <KeyOutlined />
                <BeText strong>还没有保存 API Key</BeText>
                <BeText type="secondary">右侧填写 OpenRouter 或任意 OpenAI-compatible 服务地址并保存。</BeText>
              </BePanel>
            ) : (
              <BeStack gap={10} className="wb-apikey-profile-list">
                {profiles.map((profile) => (
                  <BePanel
                    key={profile.id}
                    className={`wb-apikey-profile${editingId === profile.id ? ' is-editing' : ''}${profile.active ? ' is-active' : ''}`}
                    onClick={() => selectProfile(profile)}
                  >
                    <BeRow className="wb-apikey-profile-head" justify="space-between" align="center" gap={8} wrap="nowrap">
                      <BeText strong className="wb-apikey-profile-name" title={profile.name}>{profile.name}</BeText>
                      <BeRow className="wb-apikey-profile-actions" gap={2} align="center" wrap="nowrap">
                        {!profile.active ? (
                          <BeTooltip title="设为 Agent 当前使用的 API">
                            <BeIconButton aria-label="设为当前 API" icon={<ThunderboltOutlined />} loading={activateMutation.isPending && activateMutation.variables === profile.id} onClick={(event) => { event.stopPropagation(); activateMutation.mutate(profile.id); }} />
                          </BeTooltip>
                        ) : null}
                        <BePopconfirm
                          title="删除这个 API 配置？"
                          description="删除后该 API Key 将从本机移除。"
                          okText="删除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={(event) => { event?.stopPropagation(); deleteMutation.mutate(profile.id); }}
                        >
                          <BeIconButton danger aria-label="删除 API" icon={<DeleteOutlined />} onClick={(event) => event.stopPropagation()} />
                        </BePopconfirm>
                      </BeRow>
                    </BeRow>
                    <BeRow gap={6} align="center" wrap>
                      {profile.active ? <BeTag color="success">当前使用</BeTag> : null}
                      {profile.isOpenRouter ? <BeTag color="purple">OpenRouter</BeTag> : <BeTag>OpenAI 兼容</BeTag>}
                    </BeRow>
                    <BeText className="wb-apikey-url" type="secondary"><LinkOutlined /> {profile.baseUrl}</BeText>
                    <BeText className="wb-apikey-mask" type="secondary">Key · {profile.keyPreview || '未显示'}</BeText>
                  </BePanel>
                ))}
              </BeStack>
            )}
            {data.envFallback.configured ? (
              <BePanel className="wb-apikey-fallback">
                <BeRow justify="space-between" align="center" gap={8}>
                  <BeText strong>环境变量备用配置</BeText>
                  <BeTag>{data.envFallback.provider}</BeTag>
                </BeRow>
                <BeText type="secondary" className="wb-apikey-url">{data.envFallback.baseUrl || 'mock provider'}</BeText>
                <BeText type="secondary" className="wb-apikey-mask">模型 · {data.envFallback.model || '—'} · Key · {data.envFallback.keyPreview || '—'}</BeText>
              </BePanel>
            ) : null}
            <BeText type="secondary" className="wb-apikey-footnote">API Key 仅保存在本机 SQLite，页面不会显示明文。</BeText>
          </BePanel>

          <BeStack gap={16} className="wb-apikey-main">
            <BePanel className="wb-apikey-form-card">
              <BeRow justify="space-between" align="center" gap={10} wrap>
                <BeTitle className="wb-apikey-section-title">{isNew ? '添加 API' : `编辑 API · ${editingProfile?.name || ''}`}</BeTitle>
                {!isNew && editingProfile?.isOpenRouter ? <BeTag color="purple">OpenRouter</BeTag> : null}
              </BeRow>
              <BeStack gap={12} className="wb-apikey-form">
                <BeStack gap={5} className="wb-apikey-field">
                  <BeText as="label" strong>名称</BeText>
                  <BeInput value={form.name} onChange={(event) => updateForm({ name: event.target.value })} placeholder="例如：OpenRouter 主账号" maxLength={60} disabled={saveMutation.isPending} />
                </BeStack>
                <BeStack gap={5} className="wb-apikey-field">
                  <BeText as="label" strong>API 地址（Base URL）</BeText>
                  <BeInput value={form.baseUrl} onChange={(event) => updateForm({ baseUrl: event.target.value })} placeholder={DEFAULT_BASE_URL} maxLength={500} disabled={saveMutation.isPending} prefix={<ApiOutlined />} />
                </BeStack>
                <BeStack gap={5} className="wb-apikey-field">
                  <BeText as="label" strong>API Key</BeText>
                  <BePasswordInput value={form.apiKey} onChange={(event) => updateForm({ apiKey: event.target.value })} placeholder={isNew ? 'sk-or-v1-...' : `已保存（${editingProfile?.keyPreview || '••••'}），留空保持不变`} autoComplete="new-password" maxLength={500} disabled={saveMutation.isPending} />
                </BeStack>
                <BeRow gap={8} wrap className="wb-apikey-actions">
                  <BeButton type="primary" icon={<SaveOutlined />} loading={saveMutation.isPending} disabled={!form.name.trim() || !form.baseUrl.trim() || (isNew && !form.apiKey.trim())} onClick={() => saveMutation.mutate()}>
                    保存 API
                  </BeButton>
                  <BeButton icon={<LinkOutlined />} loading={testMutation.isPending} disabled={saveMutation.isPending || !form.baseUrl.trim() || (isNew && !form.apiKey.trim())} onClick={() => testMutation.mutate()}>
                    测试连接
                  </BeButton>
                  <BeButton icon={<ReloadOutlined />} loading={modelsMutation.isPending || modelsQuery.isFetching} disabled={isNew || saveMutation.isPending} onClick={() => {
                    if (isNew) { toast.warning('请先保存 API 配置'); return; }
                    modelsMutation.mutate(editingId);
                  }}>
                    一键获取模型 ID
                  </BeButton>
                </BeRow>
                {testResult ? (
                  <BePanel className={`wb-apikey-test-result ${testResult.ok ? 'is-ok' : 'is-fail'}`}>
                    <BeRow gap={7} align="center">
                      {testResult.ok ? <CheckCircleFilled /> : <ExclamationCircleFilled />}
                      <BeText strong>{testResult.ok ? '连接成功' : '连接失败'}</BeText>
                      {testResult.latencyMs > 0 ? <BeTag color="success">{testResult.latencyMs} ms</BeTag> : null}
                    </BeRow>
                    <BeText type="secondary">{testResult.message}</BeText>
                  </BePanel>
                ) : null}
              </BeStack>
            </BePanel>

            <BePanel className="wb-apikey-models-card">
              <BeRow justify="space-between" align="center" gap={10} wrap>
                <BeStack gap={2}>
                  <BeTitle className="wb-apikey-section-title">模型与思考强度</BeTitle>
                  <BeText type="secondary" className="wb-apikey-hint">
                    {isNew ? '保存 API 后自动获取模型列表与思考强度' : modelsMutation.isPending ? '正在自动获取模型 ID 与思考强度…' : modelsQuery.data?.fetchedAt ? `已获取 ${models.length} 个模型 · 思考强度随 OpenRouter 元数据自动读取` : '打开或保存该 API 后自动获取模型与思考强度'}
                  </BeText>
                </BeStack>
                {models.some((model) => model.reasoning) ? <BeTag color="processing">已自动读取思考强度</BeTag> : null}
              </BeRow>
              <BeDivider />
              <BeRow gap={10} align="flex-end" wrap className="wb-apikey-select-row">
                <BeStack gap={5} className="wb-apikey-field wb-apikey-field-grow">
                  <BeText as="label" strong>Agent 模型 ID</BeText>
                  <BeSelect
                    showSearch
                    allowClear={false}
                    value={selectedModel || undefined}
                    options={modelSelectOptions}
                    optionFilterProp="label"
                    placeholder="选择或输入模型 ID"
                    style={{ width: '100%' }}
                    onChange={(value) => {
                      const next = String(value || '');
                      setSelectedModel(next);
                      const info = models.find((model) => model.id === next);
                      setSelectedEffort(info?.reasoning ? (info.defaultReasoningEffort || info.reasoningEfforts[0] || '') : '');
                    }}
                    notFoundContent="暂无模型，可先点击“一键获取模型 ID”"
                  />
                </BeStack>
                <BeStack gap={5} className="wb-apikey-field wb-apikey-field-effort">
                  <BeText as="label" strong>思考强度</BeText>
                  <BeSelect
                    value={selectedEffort || ''}
                    options={effortOptions}
                    disabled={!modelInfo?.reasoning}
                    placeholder={modelInfo?.reasoning ? '选择思考强度' : '当前模型未提供'}
                    style={{ width: '100%' }}
                    onChange={(value) => setSelectedEffort(String(value || ''))}
                  />
                </BeStack>
                <BeButton type="primary" icon={<ThunderboltOutlined />} loading={applyModelMutation.isPending} disabled={!selectedModel || saveMutation.isPending || modelsMutation.isPending} onClick={() => applyModelMutation.mutate()}>
                  应用到 Agent
                </BeButton>
              </BeRow>
              <BeRow gap={8} align="center" wrap className="wb-apikey-current">
                <BeText type="secondary">当前模型：</BeText>
                <BeTag color="processing">{currentModel || '—'}</BeTag>
                {currentEffort ? <BeTag color="purple">思考强度 {currentEffort}</BeTag> : null}
                {modelInfo?.reasoning ? (
                  <BeRow gap={5} align="center" wrap>
                    <BeText type="secondary">该模型支持：</BeText>
                    {modelInfo.reasoningEfforts.map((effort) => <BeTag key={effort} color="purple">{effort}</BeTag>)}
                  </BeRow>
                ) : null}
              </BeRow>
              <BeDivider />
              <BeRow justify="space-between" align="center" gap={8} wrap>
                <BeInput allowClear value={modelSearch} onChange={(event) => setModelSearch(event.target.value)} placeholder="筛选模型 ID 或名称" style={{ maxWidth: 320 }} />
                <BeText type="secondary">显示 {filteredModels.length} / {models.length} 个</BeText>
              </BeRow>
              <BeStack gap={6} className="wb-apikey-model-list">
                {filteredModels.length === 0 ? (
                  <BeText type="secondary" className="wb-apikey-empty-text">{models.length === 0 ? '暂无模型，保存 API 或点击“一键获取模型 ID”' : '没有匹配的模型'}</BeText>
                ) : filteredModels.map((model) => (
                  <BeButton
                    key={model.id}
                    type="text"
                    className={`wb-apikey-model-row${selectedModel === model.id ? ' is-selected' : ''}`}
                    onClick={() => {
                      setSelectedModel(model.id);
                      setSelectedEffort(model.reasoning ? (model.defaultReasoningEffort || model.reasoningEfforts[0] || '') : '');
                    }}
                  >
                    <BeRow justify="space-between" align="center" gap={12} wrap className="wb-apikey-model-inner">
                      <BeStack gap={1} className="wb-apikey-model-copy">
                        <BeText as="span" strong>{model.id}</BeText>
                        <BeText as="span" type="secondary">{model.name}</BeText>
                      </BeStack>
                      <BeRow gap={6} align="center" wrap>
                        {model.contextLength ? <BeTag>{Math.round(model.contextLength / 1000)}K 上下文</BeTag> : null}
                        {model.reasoning ? <BeTag color="purple">思考 · {model.reasoningEfforts.join(' / ')}</BeTag> : <BeTag>无思考强度</BeTag>}
                      </BeRow>
                    </BeRow>
                  </BeButton>
                ))}
              </BeStack>
            </BePanel>
          </BeStack>
        </BeRow>
      </BeStack>
    </BeStack>
  );
}
