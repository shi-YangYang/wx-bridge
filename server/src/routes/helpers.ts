import type { z } from 'zod';
import { badRequest } from '../domain/errors.js';

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  return schema.parse(body ?? {});
}

export function queryInt(value: unknown, fallback: number, min = 1, max = 1000): number {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export function queryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function queryNumber(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function accountIdFromQuery(accounts: { id: string }[], value: unknown, required = false): string | undefined {
  const provided = queryString(value);
  if (provided) return provided;
  if (!required) return undefined;
  if (accounts.length === 1) return accounts[0].id;
  throw badRequest('account_required', '请指定 accountId（存在多个账号或尚无账号）');
}
