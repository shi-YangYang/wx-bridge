import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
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

  useEffect(() => {
    if (accountsQuery.isLoading) return;
    if (accounts.length === 0) {
      if (selectedId !== null) setSelectedIdState(null);
      return;
    }
    if (!selectedId || !accounts.some((account) => account.id === selectedId)) {
      const first = accounts[0].id;
      setSelectedIdState(first);
      try {
        window.localStorage.setItem(STORAGE_KEY, first);
      } catch {
        // 忽略存储不可用
      }
    }
  }, [accounts, accountsQuery.isLoading, selectedId]);

  const setSelectedId = useCallback((id: string) => {
    setSelectedIdState(id);
    try {
      window.localStorage.setItem(STORAGE_KEY, id);
    } catch {
      // 忽略存储不可用
    }
  }, []);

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
