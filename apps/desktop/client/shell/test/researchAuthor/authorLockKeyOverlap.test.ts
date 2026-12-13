// ── MR-6 R5 Leaf A 追加：锁键形态重叠实证（root intake 2026-10-06 指定；case L1）──
//
// 缺陷前提（root 已复核 code 事实，本文件只做确定性实证，零计时竞态）：
// - withProjectLock 的 Map 键 = 调用方传入的字面 projectDir 串（projectWriteLock.ts:15-28）。
// - authorApplicationLane.ts:635 用 path.resolve(input.projectPath)（Windows → 反斜杠形态）。
// - fieldSyncIpc.ts:13/27/36（field:sync / apply-agent-patch / toggle-lock）用调用方
//   原样串（renderer 传正斜杠绝对串时即正斜杠键）。
// → 同一输入串下两把锁是不同 Map 键：lane 与 field 侧互不互斥。
//
// 本 case 用 field:toggle-lock 的真实调用形态（fieldSyncIpc.ts:36 逐字镜像：
// withProjectLock(P, () => toggleFieldLock(P, field))）持锁挂起，再启动 lane.apply，
// 断言正确的互斥语义：apply（resolve 形态键）应排队在 field 侧链（原样串键）之后
// ——两次 macrotask yield 后仍 pending。当前生产预期红：apply 已绕过 field 锁
// settle applied（红本身即缺陷取证；实际 settle 值/时序完整落日志）。
//
// 绿段终态（owner seam 修复后同文件转绿）：resolve gate → toggle 落盘（locked=true、
// 版本不动）→ apply 复核当下锁态 → typed 拒 baseline-conflict（observed locked:true
// vs expected locked:false；版本与 valueSha256 相等仅锁不同）+ 零效果。
//
// 独占文件（本 leaf 新增；零生产/共享写）。只读复用 authorProposalAuthorityFixture
// 的 host 开启/种子/观察辅助（不改它）。

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { withProjectLock } from '../../main/fs/projectWriteLock';
import { toggleFieldLock } from '../../main/sync';
import {
  authorOccurrenceRows,
  cleanupLater,
  creativeFieldTarget,
  decideAuthor,
  disposeFixtureDirs,
  fieldValueOf,
  observeBaselineOf,
  openAuthorDb,
  openAuthorHost,
  outcomeOf,
  projectYamlSha,
  rejectReasonOf,
  seedCreativeField,
  stageAuthorProposal,
} from './authorProposalAuthorityFixture';

afterAll(() => {
  disposeFixtureDirs();
});

describe('MR-6 R5 Leaf A：锁键形态重叠（lane resolve 键 vs field 原样串键）', () => {
  it('case L1 field 侧持锁挂起时 lane.apply 应排队（互斥）；红 = apply 绕锁 settle applied（缺陷取证）', async () => {
    // 1. mkdtemp 私有项目目录 → Windows 绝对正斜杠串 P（与 path.resolve(P) 的
    //    反斜杠形态构成两个不同 Map 键——本 case 的全部前提）。
    //    注：ELECTRON_RUN_AS_NODE 下 os.sep 是 undefined（实测），不能用
    //    split(sep)——直接 replaceAll 派生。
    const dir = mkdtempSync(path.join(tmpdir(), 'r5-leaf-a-lock-'));
    cleanupLater(dir);
    const P = dir.replaceAll('\\', '/');
    expect(P.includes('\\')).toBe(false); // 正斜杠绝对串
    expect(path.resolve(P)).not.toBe(P); // resolve 形态 ≠ 原样串（键分叉实证前提）

    // 2. projectPath = P（正斜杠串）开真实 host（私有 runtime DB；零网络/凭据）。
    const env = await openAuthorHost({ projectPath: P });
    const db = openAuthorDb(P);
    try {
      const lane = env.authorLane();

      // 3. 种子 + stage 恰好 1 个 creative-field 目标（case4 同款字段形态）。
      seedCreativeField(P, 'world_setting', { premise: 'lock-seed-世界' }, 2);
      const staged = await stageAuthorProposal(lane, P, [
        creativeFieldTarget({
          projectPath: P,
          field: 'world_setting',
          ops: [{ action: 'set', data: { premise: 'lock-提案-世界' } }],
          outputFieldVersion: 3,
        }),
      ]);
      const baseline = observeBaselineOf(P, 'world_setting');
      expect(baseline.fieldVersion).toBe(2);
      expect(baseline.locked).toBe(false);
      const baselineValueSha = baseline.valueSha256;
      const baselineYamlSha = projectYamlSha(P);

      // 4. decide 批准。
      await decideAuthor(lane, {
        projectPath: P,
        proposalId: staged.proposalId,
        proposalVersion: staged.version,
        actionKey: 'ak-lock-1',
        selectedTargetIds: ['world_setting'],
      });

      // 5. L1：field 侧（fieldSyncIpc.ts:36 逐字形态）持锁挂起，lane.apply 并发启动。
      let releaseGate: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const fieldPromise = withProjectLock(P, async () => {
        await gate;
        toggleFieldLock(P, 'world_setting');
      });
      const applyPromise = lane.apply({
        projectPath: P,
        proposalId: staged.proposalId,
        proposalVersion: staged.version,
        actionKey: 'ak-lock-1',
      });

      // 两次 macrotask yield（各 ~50ms）——确定性等待窗口，非竞态断言。
      // settle 探针用同步记录器（Promise.race + 已 resolve 分支有微任务跳数
      // 偏置，会掩盖已 settle 的事实——首轮红运行实测教训）。
      const yieldMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const settleFacts: { settled: boolean; result?: unknown; error?: string } = {
        settled: false,
      };
      applyPromise.then(
        (result) => {
          settleFacts.settled = true;
          settleFacts.result = result;
        },
        (error: unknown) => {
          settleFacts.settled = true;
          settleFacts.error =
            error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        },
      );
      await yieldMs(50);
      await yieldMs(50);

      // 此刻 gate 仍未放行（field 侧持锁中）。正确互斥 = apply 未 settle、
      // 零效果。红态取证：实际 settle 值 + 当下项目状态 + occurrence 行全量。
      const holdObserved = observeBaselineOf(P, 'world_setting');
      const holdRows = authorOccurrenceRows(db);
      const applyStatusOf = (value: unknown): unknown =>
        typeof value === 'object' && value !== null && 'status' in value
          ? (value as { readonly status: unknown }).status
          : undefined;
      // eslint-disable-next-line no-console -- 红态取证：实际 settle 值/时序进原始日志。
      console.log(
        '[L1 探针 @100ms, field 侧仍持锁未放行]',
        JSON.stringify({
          applySettled: settleFacts.settled,
          ...(settleFacts.result !== undefined
            ? { applyStatus: applyStatusOf(settleFacts.result), applyResult: settleFacts.result }
            : {}),
          ...(settleFacts.error !== undefined ? { applyError: settleFacts.error } : {}),
          fieldVersionNow: holdObserved.fieldVersion,
          lockedNow: holdObserved.locked,
          valueShaChanged: holdObserved.valueSha256 !== baselineValueSha,
          occurrenceRows: holdRows.map((row) => ({
            status: row.status,
            target: row.occurrence_key.split(':').at(-1),
          })),
        }),
      );
      // 预期（正确互斥）：未 settle。当前生产红：settled:true + status 'applied'。
      expect({ applySettled: settleFacts.settled }).toEqual({ applySettled: false });

      // ── 绿段终态断言（红段在上方断言处已失败，不达此处）──
      releaseGate();
      await fieldPromise; // toggle 已落盘：locked=true、版本不动。

      const afterToggle = observeBaselineOf(P, 'world_setting');
      expect(afterToggle.locked).toBe(true);
      expect(afterToggle.fieldVersion).toBe(baseline.fieldVersion); // toggle 不 bump 版本
      expect(afterToggle.valueSha256).toBe(baselineValueSha);

      const applied = await applyPromise;
      expect(applied.status).toBe('rejected');
      expect(rejectReasonOf(applied)).toBe('baseline-conflict');
      const outcome = outcomeOf(applied, 'world_setting');
      expect(outcome.status).toBe('rejected-conflict');
      if (outcome.status !== 'rejected-conflict') {
        throw new Error(`expected rejected-conflict, got: ${JSON.stringify(outcome)}`);
      }
      // root 第二断言：先持锁写者翻转后，lane 复核当下锁态必须拒——版本与值 hash
      // 相等、仅锁不同。
      expect(outcome.detail.observed).toEqual({
        fieldVersion: baseline.fieldVersion,
        valueSha256: baselineValueSha,
        locked: true,
      });
      expect(outcome.detail.expectedBaseline).toEqual({
        fieldVersion: baseline.fieldVersion,
        valueSha256: baselineValueSha,
        locked: false,
        schemaVersion: 1,
      });

      // 零效果：yaml 值 hash 与 baseline 相等（提案字节未写入）、locked=true、
      // 无 confirmed（applied）终态 occurrence 行（failed-no-effect 如实记录行除外）。
      expect(fieldValueOf(P, 'world_setting')).toMatchObject({ premise: 'lock-seed-世界' });
      expect(observeBaselineOf(P, 'world_setting').valueSha256).toBe(baselineValueSha);
      expect(projectYamlSha(P)).not.toBe(baselineYamlSha); // toggle 改的是锁，值字节不动
      const statuses = authorOccurrenceRows(db).map((row) => row.status);
      expect(statuses).not.toContain('confirmed');
    } finally {
      db.close();
      await env.host.close();
    }
  }, 30_000);
});
