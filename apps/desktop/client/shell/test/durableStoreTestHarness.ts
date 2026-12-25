import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Lease } from '@closure/shared-contracts';
import {
  defaultDurableStoreClock,
  DurableRunStoreHandle,
  openStoreBase,
} from '@closure/shell-core/core/storeRuntimeCore';

// better-sqlite3 ABI gate（mirror arcSummaryRepository.test.ts）：plain-Node vitest 下
// native addon 装载失败时整族 skip 而非假红；Electron-as-Node 真跑自然放行：
//   ELECTRON_RUN_AS_NODE=1 <electron.exe> node_modules/vitest/vitest.mjs run test/durableStore*.test.ts
//   （cwd = shell 包）
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

/** 可注入 store clock：lease 过期 / heartbeat 语义测试用（不赌墙钟）。 */
export class TestClock {
  private ms: number;
  constructor(startMs = 1_700_000_000_000) {
    this.ms = startMs;
  }
  readonly now = () => this.ms;
  advance(deltaMs: number): void {
    this.ms += deltaMs;
  }
}

/** throwaway 项目根（mkdtempSync 隔离根；永不触碰用户盘根——testing-discipline）。 */
export function makeTempProjectRoot(label = 'mr1-durable'): string {
  return mkdtempSync(path.join(os.tmpdir(), `${label}-`));
}

export function rmBestEffortDir(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Windows 并行负载下 EPERM 可忽略（testing-discipline teardown 纪律）
  }
}

export const TEST_PROJECT_ID = '00042';

export function openStore(root: string, clock: TestClock): DurableRunStoreHandle {
  const result = openStoreBase({
    projectId: TEST_PROJECT_ID,
    canonicalProjectRoot: root,
    clock: { now: clock.now },
  });
  if (!result.ok) throw new Error(`openStore failed: ${result.reason}:${result.detail}`);
  return result.handle;
}

/** stale lease 形态：把 expiresAt/heartbeatAt 挪到过去（模拟接棒/过期后的旧凭证）。 */
export function staleCopy(lease: Lease): Lease {
  return {
    ...lease,
    expiresAt: lease.expiresAt - 10_000_000,
    heartbeatAt: lease.heartbeatAt - 10_000_000,
  };
}

export { sqliteUsable, defaultDurableStoreClock };
