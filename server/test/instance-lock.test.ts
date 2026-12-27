import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acquireInstanceLock } from '../src/instance-lock.js';

test('核心实例锁：同数据目录禁止双进程，释放后可重新获取，死进程遗留锁自动清理且权限 600', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'wxbridge-instance-lock-'));
  try {
    const first = acquireInstanceLock(dataDir);
    assert.equal(first.file, path.join(dataDir, 'wx-bridge.lock'));
    assert.equal(existsSync(first.file), true);
    assert.throws(() => acquireInstanceLock(dataDir), /另一个 wx-bridge 核心已在使用该数据目录/);
    first.release();
    assert.equal(existsSync(first.file), false);

    writeFileSync(first.file, JSON.stringify({ pid: 999999, startedAt: Date.now() }), { mode: 0o600 });
    const second = acquireInstanceLock(dataDir, process.pid);
    assert.equal(existsSync(second.file), true);
    assert.equal(statSync(second.file).mode & 0o777, 0o600);
    second.release();
    assert.equal(existsSync(second.file), false);

    const third = acquireInstanceLock(dataDir);
    const other = acquireInstanceLock(path.join(dataDir, 'other'));
    assert.equal(other.file, path.join(dataDir, 'other', 'wx-bridge.lock'));
    third.release();
    other.release();
    assert.equal(existsSync(third.file), false);
    assert.equal(existsSync(other.file), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
