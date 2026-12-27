import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLock(file: string): { pid?: number; startedAt?: number } | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as { pid?: number; startedAt?: number };
  } catch {
    return null;
  }
}

export interface InstanceLock {
  file: string;
  pid: number;
  release(): void;
}

/**
 * 防止同一数据目录被两个核心进程同时调度（会重复发送 outbox）。
 * 使用 O_EXCL 原子创建锁文件；异常退出遗留的死进程锁会在下次启动自动清理。
 */
export function acquireInstanceLock(dataDir: string, pid: number = process.pid): InstanceLock {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'wx-bridge.lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      try {
        writeFileSync(fd, `${JSON.stringify({ pid, startedAt: Date.now() })}\n`);
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        file,
        pid,
        release() {
          if (released) return;
          released = true;
          const current = readLock(file);
          if (current?.pid === pid) {
            try {
              unlinkSync(file);
            } catch {
              // 锁已被清理
            }
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const current = readLock(file);
      if (current?.pid && pidAlive(current.pid)) {
        throw new Error(`另一个 wx-bridge 核心已在使用该数据目录（pid=${current.pid}，数据目录=${dataDir}）；请先停止它或使用不同的 WX_BRIDGE_DATA_DIR`);
      }
      try {
        unlinkSync(file);
      } catch {
        // 另一个进程可能刚好清理了陈旧锁，继续重试
      }
    }
  }
  throw new Error(`无法获取核心实例锁：${file}（请检查数据目录权限或手动删除陈旧锁文件）`);
}
