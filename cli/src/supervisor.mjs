import { sleep } from './runtime.mjs';

const ORDER = ['agent', 'core'];
const LABELS = { agent: '原生协议 daemon', core: '核心' };

/**
 * 前台自愈守护（wx-bridge serve）：定期探测 agent 与 core 两层服务，仅对失活的一层调用 ensure 重启；
 * Native Worker 由核心按账号 spawn/重启，不作为独立层监管；
 * 重试失败只记录并等下一轮，不因单次失败退出守护进程。退出时由调用方 stopAll 清理全部子进程。
 */
export class StackSupervisor {
  constructor({ ensure, probe, rotateLogs = null, intervalMs = 5000, log = () => {}, now = () => new Date().toISOString() }) {
    if (!ensure || typeof ensure !== 'object') throw new Error('StackSupervisor 需要 ensure 依赖');
    if (typeof probe !== 'function') throw new Error('StackSupervisor 需要 probe 函数');
    this.ensure = ensure;
    this.probe = probe;
    this.intervalMs = Math.max(200, Number(intervalMs) || 5000);
    this.log = log;
    this.now = now;
    this.rotateLogs = rotateLogs;
    this.stopped = false;
  }

  async tick() {
    if (this.stopped) return { restarted: [], failed: [] };
    if (typeof this.rotateLogs === 'function') {
      try {
        await this.rotateLogs();
      } catch (error) {
        this.log(`[${this.now()}] 日志轮转失败：${error.message}`);
      }
    }
    let health;
    try {
      health = await this.probe();
    } catch (error) {
      this.log(`[${this.now()}] 健康探测失败：${error.message}`);
      return { restarted: [], failed: [] };
    }
    const restarted = [];
    const failed = [];
    for (const name of ORDER) {
      if (this.stopped) break;
      if (health?.[name] === true) continue;
      this.log(`[${this.now()}] ${LABELS[name]} 未就绪，尝试重新拉起…`);
      try {
        const result = await this.ensure[name]();
        restarted.push(name);
        this.log(`[${this.now()}] ${LABELS[name]} 已拉起${result?.pid ? `（pid=${result.pid}）` : ''}`);
      } catch (error) {
        failed.push(name);
        this.log(`[${this.now()}] ${LABELS[name]} 重启失败：${error.message}`);
      }
    }
    return { restarted, failed };
  }

  async waitTick() {
    let elapsed = 0;
    while (!this.stopped && elapsed < this.intervalMs) {
      const step = Math.min(100, this.intervalMs - elapsed);
      await sleep(step);
      elapsed += step;
    }
  }

  async run() {
    this.stopped = false;
    while (!this.stopped) {
      await this.tick();
      await this.waitTick();
    }
  }

  stop() {
    this.stopped = true;
  }
}
