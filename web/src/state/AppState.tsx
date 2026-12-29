import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { AccountView, Overview } from '@/lib/types';

const STORAGE_KEY = 'wxbridge.accountId';

interface AppStateValue {
  overview: Overview | undefined;
  accounts: AccountView[];
  loading: boolean;
  selectedId: string | null;
  selectedAccount: AccountView | null;
  setSelectedId: (id: string) => void;
}

const AppStateContext = createContext<AppStateValue | null>(null);

/** 全局状态：概览、账号列表与当前选中账号（持久化到 localStorage）。 */
export function AppStateProvider({ children }: { children: ReactNode }) {
  const overviewQuery = useQuery({
    queryKey: ['overview'],
    queryFn: () => api<Overview>('/api/overview'),
  });
  const accountsQuery = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api<{ accounts: AccountView[] }>('/api/accounts'),
  });
  const accounts = useMemo(() => accountsQuery.data?.accounts ?? [], [accountsQuery.data]);
  const [selectedId, setSelectedIdState] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  });
  const selectedIdRef = useRef<string | null>(selectedId);
  const pendingSelectionRef = useRef<string | null>(null);

  const persistSelectedId = (id: string | null) => {
    try {
      if (id) window.localStorage.setItem(STORAGE_KEY, id);
      else window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // 忽略存储不可用
    }
  };

  useEffect(() => {
    if (accountsQuery.isLoading) return;
    const current = selectedIdRef.current;
    if (accounts.length === 0) {
      if (accountsQuery.isFetching) return;
      pendingSelectionRef.current = null;
      if (current !== null) {
        selectedIdRef.current = null;
        setSelectedIdState(null);
        persistSelectedId(null);
      }
      return;
    }
    if (current && accounts.some((account) => account.id === current)) {
      if (pendingSelectionRef.current === current) pendingSelectionRef.current = null;
      return;
    }
    // 新建账号后先选再刷新列表时，等待这一轮账号列表请求落定，避免被旧缓存覆盖。
    if (current && pendingSelectionRef.current === current && accountsQuery.isFetching) return;
    const first = accounts[0].id;
    pendingSelectionRef.current = null;
    selectedIdRef.current = first;
    setSelectedIdState(first);
    persistSelectedId(first);
  }, [accounts, accountsQuery.isLoading, accountsQuery.isFetching]);

  const setSelectedId = useCallback((id: string) => {
    selectedIdRef.current = id;
    pendingSelectionRef.current = accounts.some((account) => account.id === id) ? null : id;
    setSelectedIdState(id);
    persistSelectedId(id);
  }, [accounts]);

  const selectedAccount = useMemo(
    () => accounts.find((account) => account.id === selectedId) ?? null,
    [accounts, selectedId],
  );

  const value = useMemo<AppStateValue>(
    () => ({
      overview: overviewQuery.data,
      accounts,
      loading: accountsQuery.isLoading || overviewQuery.isLoading,
      selectedId: accounts.length > 0 ? selectedId : null,
      selectedAccount,
      setSelectedId,
    }),
    [overviewQuery.data, accounts, accountsQuery.isLoading, overviewQuery.isLoading, selectedId, selectedAccount, setSelectedId],
  );

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
}

export function useAppState(): AppStateValue {
  const value = useContext(AppStateContext);
  if (!value) throw new Error('useAppState must be used inside AppStateProvider');
  return value;
}
