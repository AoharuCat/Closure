import { describe, expect, it } from 'vitest';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { registerStorageConformance } from '@earendil-works/pi-durable/testing';
import type { Storage } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable';
import { dbPathIn, makeTempDir, rmBestEffort } from './piDurableFixture';

// ── MR-3 D1 S-01：正式 Storage 全公开 conformance（BetterSqliteAdapter 后端）──
//
// 上游 `registerStorageConformance` 的每个 case 独立调用 withStorage：每 case 开一个
// 全新隔离 temp DB（adapter + stock SqliteStorage.open 自迁移），跑完关闭。这不是
// MemoryStorage 或 node:sqlite NORMAL 实验——是产品锁内 better-sqlite3 12.9.0 同一
// 连接层跑完整公开套件（g1-validation-matrix S-01；E-D01 的 D1 部分）。

let caseCount = 0;

registerStorageConformance(
  {
    describe: (name, suite) => describe(name, suite),
    it: (name, test) => {
      caseCount += 1;
      it(name, async () => {
        await test();
      });
    },
    expect,
  },
  'closure better-sqlite3 formal storage',
  async (use) => {
    const dir = makeTempDir('pi-durable-conformance-');
    try {
      const adapter = BetterSqliteAdapter.open(dbPathIn(dir));
      const storage = await SqliteStorage.open(adapter);
      try {
        await use(storage as unknown as Storage);
      } finally {
        // storage.close 关闭上游门面与底层连接（adapter.close 幂等兜底）。
        await storage.close(BACKGROUND_CONTEXT).catch(() => adapter.close().catch(() => undefined));
      }
    } finally {
      rmBestEffort(dir);
    }
  },
);

describe('closure better-sqlite3 formal storage (case accounting)', () => {
  it('registered the upstream conformance cases (suite files loaded)', () => {
    // 静态守门：registerStorageConformance 注册了 ≥1 个 case（上游 case 数随版本演进，
    // 不在此钉死具体数字；实际执行数由 vitest reporter 记录进 delivery）。
    expect(caseCount).toBeGreaterThan(0);
  });
});
