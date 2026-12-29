import { useCallback, useRef, useState } from 'react';
import { ApiError, errorMessage } from '@/lib/api';

export interface UnknownWriteNotice {
  scope: string;
  key: string;
  error: string;
  refreshing: boolean;
  refreshed: boolean;
}

export type WriteResult<T> =
  | { ok: true; value: T; key: string }
  | { ok: false; error: string; unknown: boolean };

export function newWriteKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** 写请求超时、断网或服务端明确标记未知时，不能把“未收到响应”当作失败重发。 */
export function isUnknownWriteError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const details = error.details && typeof error.details === 'object'
    ? error.details as Record<string, unknown>
    : null;
  if (details?.outcomeUnknown === true || details?.status === 'unknown') return true;
  // 同键请求仍由服务端处理时，必须保留同一幂等键等待终态。
  if (details?.status === 'pending') return true;
  const code = error.code.toLowerCase();
  if (error.status === 0) return true;
  if (['timeout', 'transient', 'unknown', 'outcome_unknown', 'network_error', 'action_in_progress'].includes(code)) return true;
  if (code.endsWith('_uncertain') || code.endsWith('_unknown') || code.endsWith('_timeout')) return true;
  return error.status >= 500 && code !== 'offline';
}

interface AttemptRecord {
  key: string;
  signature: string;
}

const ATTEMPTS_STORAGE_KEY = 'wx-bridge.write-guard.attempts.v1';
const UNKNOWN_STORAGE_KEY = 'wx-bridge.write-guard.unknowns.v1';

function loadAttempts(): Map<string, AttemptRecord> {
  const result = new Map<string, AttemptRecord>();
  try {
    const raw = window.sessionStorage.getItem(ATTEMPTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : null;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Partial<AttemptRecord>;
        const scope = (item as { scope?: unknown }).scope;
        if (typeof scope !== 'string' || !scope || typeof record.key !== 'string' || typeof record.signature !== 'string') continue;
        result.set(scope, { key: record.key, signature: record.signature });
      }
    }
  } catch {
    // 存储不可用时退回内存态
  }
  return result;
}

function saveAttempts(records: Map<string, AttemptRecord>): void {
  try {
    window.sessionStorage.setItem(
      ATTEMPTS_STORAGE_KEY,
      JSON.stringify([...records.entries()].map(([scope, record]) => ({ scope, ...record }))),
    );
  } catch {
    // 存储不可用时仍保留内存态
  }
}

function loadUnknowns(): Map<string, UnknownWriteNotice> {
  const result = new Map<string, UnknownWriteNotice>();
  try {
    const raw = window.sessionStorage.getItem(UNKNOWN_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : null;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Partial<UnknownWriteNotice>;
        if (typeof record.scope !== 'string' || typeof record.key !== 'string' || typeof record.error !== 'string') continue;
        // 刷新/核对状态不跨刷新保留：重新打开页面必须重新核对远端状态。
        result.set(record.scope, {
          scope: record.scope,
          key: record.key,
          error: record.error,
          refreshing: false,
          refreshed: false,
        });
      }
    }
  } catch {
    // 存储不可用时退回内存态
  }
  return result;
}

function saveUnknowns(records: Map<string, UnknownWriteNotice>): void {
  try {
    const persisted = [...records.values()].map(({ scope, key, error }) => ({ scope, key, error }));
    if (persisted.length === 0) window.sessionStorage.removeItem(UNKNOWN_STORAGE_KEY);
    else window.sessionStorage.setItem(UNKNOWN_STORAGE_KEY, JSON.stringify(persisted));
  } catch {
    // 存储不可用时仍保留内存态
  }
}

/**
 * 为同一逻辑写操作维护稳定幂等键与未知结果状态。
 * - 同一 scope + signature 重试复用同一幂等键；
 * - 请求结果未知时阻止换键重发，必须先刷新核对并由用户确认后再开启新操作；
 * - 成功后清除该操作记录，下一次逻辑操作使用新键。
 */
export function useWriteGuard() {
  // 页面内跳转或刷新后仍保留同一操作的幂等键与未结案状态；标签页关闭即清除。
  const [initialStore] = useState(() => ({ attempts: loadAttempts(), unknowns: loadUnknowns() }));
  const attemptsRef = useRef(initialStore.attempts);
  const unknownRef = useRef(initialStore.unknowns);
  const pendingRef = useRef(new Set<string>());
  const [unknowns, setUnknowns] = useState<Record<string, UnknownWriteNotice>>(() => (
    Object.fromEntries(initialStore.unknowns.entries())
  ));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});

  const updateUnknown = useCallback((scope: string, notice: UnknownWriteNotice | null) => {
    if (notice) unknownRef.current.set(scope, notice);
    else unknownRef.current.delete(scope);
    saveUnknowns(unknownRef.current);
    setUnknowns((previous) => {
      const next = { ...previous };
      if (notice) next[scope] = notice;
      else delete next[scope];
      return next;
    });
  }, []);

  const setScopePending = useCallback((scope: string, value: boolean) => {
    if (value) pendingRef.current.add(scope);
    else pendingRef.current.delete(scope);
    setPending((previous) => {
      if (Boolean(previous[scope]) === value) return previous;
      const next = { ...previous };
      if (value) next[scope] = true;
      else delete next[scope];
      return next;
    });
  }, []);

  const clearError = useCallback((scope: string) => {
    setErrors((previous) => {
      if (!(scope in previous)) return previous;
      const next = { ...previous };
      delete next[scope];
      return next;
    });
  }, []);

  const run = useCallback(async <T,>(
    scope: string,
    signature: string,
    execute: (key: string) => Promise<T>,
  ): Promise<WriteResult<T>> => {
    const blocked = unknownRef.current.get(scope);
    if (blocked) return { ok: false, error: blocked.error, unknown: true };
    if (pendingRef.current.has(scope)) {
      return { ok: false, error: '操作正在处理中，请稍候', unknown: false };
    }
    let attempt = attemptsRef.current.get(scope);
    if (!attempt || attempt.signature !== signature) {
      attempt = { key: newWriteKey(), signature };
      attemptsRef.current.set(scope, attempt);
      saveAttempts(attemptsRef.current);
    }
    clearError(scope);
    setScopePending(scope, true);
    try {
      const value = await execute(attempt.key);
      attemptsRef.current.delete(scope);
      saveAttempts(attemptsRef.current);
      return { ok: true, value, key: attempt.key };
    } catch (error) {
      const message = errorMessage(error);
      const unknown = isUnknownWriteError(error);
      if (unknown) {
        const notice: UnknownWriteNotice = {
          scope,
          key: attempt.key,
          error: message,
          refreshing: false,
          refreshed: false,
        };
        updateUnknown(scope, notice);
      } else {
        // 已明确失败（未提交或可确认未生效）时，下一次重试应开启新的幂等键；
        // 服务端会拒绝复用与失败记录相同的键（409 failed），保留旧键会让重试永远失败。
        attemptsRef.current.delete(scope);
        saveAttempts(attemptsRef.current);
        setErrors((previous) => ({ ...previous, [scope]: message }));
      }
      return { ok: false, error: message, unknown };
    } finally {
      setScopePending(scope, false);
    }
  }, [clearError, setScopePending, updateUnknown]);

  const refresh = useCallback(async (scope: string, refreshAction: () => Promise<unknown>) => {
    const current = unknownRef.current.get(scope);
    if (!current) return;
    const refreshingNotice = { ...current, refreshing: true };
    updateUnknown(scope, refreshingNotice);
    try {
      await refreshAction();
      updateUnknown(scope, { ...refreshingNotice, refreshing: false, refreshed: true });
    } catch (error) {
      updateUnknown(scope, { ...current, refreshing: false });
      throw error;
    }
  }, [updateUnknown]);

  const verify = useCallback((scope: string): boolean => {
    const current = unknownRef.current.get(scope);
    if (!current?.refreshed) return false;
    updateUnknown(scope, null);
    attemptsRef.current.delete(scope);
    saveAttempts(attemptsRef.current);
    clearError(scope);
    return true;
  }, [clearError, updateUnknown]);

  const unknownFor = useCallback((scope: string): UnknownWriteNotice | null => {
    if (!scope) return null;
    return unknowns[scope] ?? null;
  }, [unknowns]);

  const errorFor = useCallback((scope: string): string | null => {
    if (!scope) return null;
    return errors[scope] ?? null;
  }, [errors]);

  const isPending = useCallback((scope: string): boolean => Boolean(scope && pending[scope]), [pending]);

  const unknownList = Object.values(unknowns);

  return {
    run,
    refresh,
    verify,
    clearError,
    unknownFor,
    errorFor,
    isPending,
    unknownList,
  };
}
