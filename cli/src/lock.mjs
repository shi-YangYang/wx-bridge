import fs from 'node:fs';
import path from 'node:path';

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readLock(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

/**
 * 服务器上防止 login/up/down 并发执行（例如 systemd 与人工同时操作）：
 * 使用 O_EXCL 原子创建 run/cli.lock；死进程遗留的锁会自动清理。
 */
export function acquireCommandLock(lockFile, command) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, command, startedAt: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        const current = readLock(lockFile);
        if (current && current.pid === process.pid) {
          try {
            fs.unlinkSync(lockFile);
          } catch {
            // 已被清理
          }
        }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const current = readLock(lockFile);
      if (current && pidAlive(Number(current.pid))) {
        const started = current.startedAt ? new Date(Number(current.startedAt)).toISOString() : '未知时间';
        throw new Error(`另一个 wx-bridge 命令正在运行：pid=${current.pid} command=${current.command || '?'} started=${started}；请等待其完成`);
      }
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // 另一个进程可能刚好清理了旧锁，继续重试
      }
    }
  }
  throw new Error(`无法获取 CLI 命令锁：${lockFile}（请检查目录权限或删除陈旧锁文件）`);
}

export async function withCommandLock(lockFile, command, task) {
  const release = acquireCommandLock(lockFile, command);
  try {
    return await task();
  } finally {
    release();
  }
}
