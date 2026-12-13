import { finiteHttpModelResolver } from './finiteModelResolver';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import type { GatewayDispatchFn } from '../../main/runtime/piDurable/modelsGateway';
import type {
  GenerationMessage,
  GenerateTextPayload,
  PiNativeCardRunRecord,
  PiNativeCardRunResult,
  PiNativeToolExecute,
} from '@closure/shared-contracts';

// ── MR-3 D2 fixture（i03-card-binding leaf）：coordinator-owned card task/run
// binding + owner fence + cumulative budget lineage ──
//
// 经 createGatewayModels({ gatewayDispatch }) 注入缝驱动生产 dialogueHost card
// 车道（零网络/零凭据）。本 leaf 锁 D2-I03 合同面：
//   1. 每个被接纳的新 run/follow-up 绑定一枚真实 native coordinator task
//      （closure.cardRun；行回填 native_task_id，run 间互异、非空）。
//   2. 在途同 command 同载荷重放 = 加入同一 run（非 conversation-busy、非冲突，
//      零新 generation，两调用同 runId 同内容）。
//   3. 在途同 command 异载荷重放 = typed payload conflict（零新派发，在途不受扰）。
//   4. ownerEpoch 门：stale owner 拒取消（run 照常完成）；当前 owner 取消 →
//      typed aborted + 行 aborted；follow-up 在同卡新 epoch 继续跑通；aborted
//      run 重放 = typed already-aborted，永不重执行。
//   5. late-result fencing：取消后的 aborted 行不可变；兄弟 completed 行原样。
//   6. cumulativeUsage = 本卡 conversation 已 settle attempts 的 usage 汇总
//      （follow-up 累计不重置；aborted attempt 贡献 0——只汇总 settled）。
//   7. 空转取消（无在途）+ sealed 幂等重放照常。
//
// 派发 stub 携带 usage（promptTokens 10 / completionTokens 5 / totalTokens 15
// per dispatch）：TextGenerationResponse.usage → modelsGateway mapUsage → pi
// Usage{input,output,totalTokens} → attempts 台账 usage_json →
// cumulativeCardUsage 汇总回 PiNativeUsage 形状（合同：promptTokens/completionTokens
// 精确数字，非近似）。
//
// 偏差修复记录（leaf 发现 → 集成 owner 本轮修复；详见 leaf 报告
// d2-implementation/leaves/i03-card-binding-result.md + delivery.md Phase-2）：
// A.【已修 2026-10-04】cumulative budget lineage 的 key 形状错配：
//   closure_pi_attempts.usage_json 存 pi-ai Usage 形状，而 cumulativeCardUsage
//   （dialogueHost.ts）曾按 PiNativeUsage 形状读取——除 totalTokens 外全落 0。
//   修复后 usage 汇总按 pi Usage key 正确映射（promptTokens←input、
//   completionTokens←output、thinkingTokens←reasoning、cacheReadTokens←cacheRead）；
//   用例 6 现实测 {10,5,15} 合同值。
// B.【已修 2026-10-04】cancelCardRuns 成功取消后同卡 wedge：宿主 abort 曾走
//   settleFailure → markUnknownPresent → domain gate 永久扣留后续 admission。
//   修复后宿主/运行时主动 abort settle 终态 'aborted'（不进 unknown 门；经
//   gateway error 事件 reason='aborted' 或 AbortSignal 判定），同卡 follow-up
//   照常接纳派发；用例 4/5 现在有界时间内收敛。

// ── 内联夹具（本 leaf 自持；不改 piDurableFixture.ts / d2CardRuns.test.ts）──

const MODEL_KEY = 'i03-card';
const MODEL_ID = 'i03-card-model';
const MODEL_REF = { keyId: MODEL_KEY, modelId: MODEL_ID } as const;

/** 每次派发的脚本化 usage（合同 6 的精确数字源）。 */
const STUB_USAGE = { promptTokens: 10, completionTokens: 5, totalTokens: 15 } as const;

const unusedExecute: PiNativeToolExecute = async () => ({
  output: 'i03 fixture: no tools expected',
});

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows EPERM：尽力清理，不阻断收尾。
    }
  }
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 慢派发闸：dispatch 抵达即放开 entered；release（或 runtime signal abort）放行/打断。 */
interface SlowGate {
  readonly entered: Promise<void>;
  release(): void;
}

function raceAbort(pending: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void =>
      reject(new Error('i03 fixture: dispatch aborted by runtime signal'));
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    if (signal?.aborted === true) {
      reject(new Error('i03 fixture: dispatch aborted by runtime signal'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.then(
      () => {
        cleanup();
        resolve();
      },
      (error: unknown) => {
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function lastUserText(messages: readonly GenerationMessage[]): string {
  let last = '';
  for (const message of messages) {
    if (message.role === 'user' && typeof message.content === 'string') last = message.content;
  }
  return last;
}

/** 命令标记：content 末尾形如 `... [cmd-xxx]`——按内容区分派发（D2 fixture 家族约定）。 */
function markerOf(text: string): string | undefined {
  return /\[(cmd-[a-z0-9-]+)\]/.exec(text)?.[1];
}

const answerFor = (marker: string): string => `model-answer:${marker}`;

interface DispatchObservation {
  readonly payload: GenerateTextPayload;
  readonly lastUser: string;
}

interface CardScript {
  readonly dispatch: GatewayDispatchFn;
  readonly calls: DispatchObservation[];
  gateFor(marker: string): SlowGate;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 有界等待：合同要求的目标（如 cancel 后 follow-up 完成）若在 ms 内不收敛，以带
 * label 的明确错误失败（正常路径 ~百 ms；界值为 25 倍余量）。原 promise 的终局仍
 * 被本函数消费，不会产生 unhandled rejection。
 */
function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`i03 fixture: ${label} did not settle within ${ms}ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function makeCardScript(): CardScript {
  const calls: DispatchObservation[] = [];
  // 显式类型：ReturnType<typeof deferred> 会把泛型 T 实例化为 unknown（忽略默认
  // void），resolve()/Promise<void> 赋值随之全部失配。
  interface DeferredVoid {
    readonly promise: Promise<void>;
    readonly resolve: (value: void) => void;
  }
  const gates = new Map<string, { entered: DeferredVoid; done: DeferredVoid }>();
  const dispatch: GatewayDispatchFn = async (call) => {
    // 脚本化响应的最小真实延迟（D2 fixture 家族统一约定，25ms）。
    await delay(25);
    const messages = call.payload.request.messages;
    const lastUser = lastUserText(messages);
    calls.push({ payload: call.payload, lastUser });
    const marker = markerOf(lastUser);
    const gate = marker !== undefined ? gates.get(marker) : undefined;
    if (gate !== undefined) {
      gate.entered.resolve();
      await raceAbort(gate.done.promise, call.signal);
    }
    return {
      model: call.payload.request.model,
      text: marker === undefined ? 'model-answer:unmarked' : answerFor(marker),
      finishReason: 'stop' as const,
      // 合同 6：stub 响应携带 per-dispatch usage（TextGenerationResponse.usage）。
      usage: { ...STUB_USAGE },
    };
  };
  return {
    dispatch,
    calls,
    gateFor: (marker) => {
      const gate = { entered: deferred(), done: deferred() };
      gates.set(marker, gate);
      return { entered: gate.entered.promise, release: () => gate.done.resolve() };
    },
  };
}

interface RunCardInput {
  readonly commandId: string;
  readonly content: string;
  readonly inputRevision: number;
  readonly cardId?: string;
  readonly budgetLineage?: string;
}

interface CardEnv {
  readonly host: ClosureDialogueHost;
  readonly projectPath: string;
  readonly script: CardScript;
  runCard(input: RunCardInput): Promise<PiNativeCardRunResult>;
}

async function withCardHost(fn: (env: CardEnv) => Promise<void>): Promise<void> {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'i03-card-binding-'));
  cleanupDirs.push(projectPath);
  const script = makeCardScript();
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([MODEL_REF]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
  });
  try {
    await fn({
      host,
      projectPath,
      script,
      runCard: (input) =>
        host.ports.runNativeCard(
          {
            cardId: input.cardId ?? 'card-i03',
            projectPath,
            commandId: input.commandId,
            content: input.content,
            inputRevision: input.inputRevision,
            tools: [],
            modelRef: MODEL_REF,
            permissionMode: 'write',
            budgetLineage: input.budgetLineage ?? 'bl-i03',
            abort: new AbortController().signal,
          },
          unusedExecute,
        ),
    });
  } finally {
    await host.close();
  }
}

/** 收窄 helper：非 completed/aborted/error 即失败并带出完整结果，保持断言处类型精确。 */
function requireCompleted(result: PiNativeCardRunResult): {
  run: PiNativeCardRunRecord;
  content: string;
} {
  if (result.status !== 'completed') {
    throw new Error(`expected completed card run, got: ${JSON.stringify(result)}`);
  }
  return result;
}

function requireAborted(result: PiNativeCardRunResult): { run: PiNativeCardRunRecord } {
  if (result.status !== 'aborted') {
    throw new Error(`expected aborted card run, got: ${JSON.stringify(result)}`);
  }
  return result;
}

function requireError(result: PiNativeCardRunResult): {
  run: PiNativeCardRunRecord;
  error: string;
} {
  if (result.status !== 'error') {
    throw new Error(`expected error card run, got: ${JSON.stringify(result)}`);
  }
  return result;
}

// ── 用例 ──

describe('MR-3 D2 i03: coordinator-owned card task binding, owner fence, budget lineage', () => {
  it('1. each accepted run gets a fresh native coordinator task: persisted, non-empty, distinct nativeTaskId; follow-up bumps ownerEpoch', async () => {
    await withCardHost(async ({ script, runCard }) => {
      const first = requireCompleted(
        await runCard({ commandId: 'cmd-i1a', content: 'I1-A [cmd-i1a]', inputRevision: 0 }),
      );
      expect(first.content).toBe('model-answer:cmd-i1a');
      // 首 run：真实 native task 绑定（行回填 native_task_id 非空字符串）。
      expect(typeof first.run.nativeTaskId).toBe('string');
      expect((first.run.nativeTaskId ?? '').length).toBeGreaterThan(0);
      expect(first.run.ownerEpoch).toBe(1);

      // follow-up（新 commandId + inputRevision+1）：自己的 fresh task + epoch 2。
      const second = requireCompleted(
        await runCard({ commandId: 'cmd-i1b', content: 'I1-B [cmd-i1b]', inputRevision: 1 }),
      );
      expect(second.content).toBe('model-answer:cmd-i1b');
      expect(typeof second.run.nativeTaskId).toBe('string');
      expect((second.run.nativeTaskId ?? '').length).toBeGreaterThan(0);
      expect(second.run.nativeTaskId).not.toBe(first.run.nativeTaskId);
      expect(second.run.ownerEpoch).toBe(2);
      expect(second.run.runId).not.toBe(first.run.runId);
      // 同卡 ownerless 持久会话：follow-up 复用同一 conversation。
      expect(second.run.conversationId).toBe(first.run.conversationId);
      // 每 run 恰好一次 generation。
      expect(script.calls.length).toBe(2);
    });
  });

  it('2. in-flight identical replay joins the same run: no busy, no conflict, zero new generation, same runId and content', async () => {
    await withCardHost(async ({ script, runCard }) => {
      const gate = script.gateFor('cmd-i2');
      const firstPromise = runCard({
        commandId: 'cmd-i2',
        content: 'I2-ONE [cmd-i2]',
        inputRevision: 0,
      });
      await gate.entered; // 在途 generation 已开始（run 行已落、task 已建并回填）。
      expect(script.calls.length).toBe(1);

      // 同 command + 字节相同载荷重放（在途）：加入同一 run，不拒、不冲突、不派发。
      const replayPromise = runCard({
        commandId: 'cmd-i2',
        content: 'I2-ONE [cmd-i2]',
        inputRevision: 0,
      });
      await delay(75); // 排队进 command lock 的接纳窗收口后再观察派发面。
      expect(script.calls.length).toBe(1);

      gate.release();
      const [first, replay] = await Promise.all([firstPromise, replayPromise]);
      const firstDone = requireCompleted(first);
      const replayDone = requireCompleted(replay);
      // 两调用同 runId、同 native task、同内容（重放经 native entry 原文重构）。
      expect(replayDone.run.runId).toBe(firstDone.run.runId);
      expect(replayDone.run.nativeTaskId).toBe(firstDone.run.nativeTaskId);
      expect(replayDone.run.ownerEpoch).toBe(firstDone.run.ownerEpoch);
      expect(firstDone.content).toBe('model-answer:cmd-i2');
      expect(replayDone.content).toBe(firstDone.content);
      // 全程零新 generation：只有首接纳的一次派发。
      expect(script.calls.length).toBe(1);
    });
  });

  it('3. changed payload against a running run is a typed payload conflict: zero new dispatch, in-flight run completes', async () => {
    await withCardHost(async ({ script, runCard }) => {
      const gate = script.gateFor('cmd-i3');
      const firstPromise = runCard({
        commandId: 'cmd-i3',
        content: 'I3-ONE [cmd-i3]',
        inputRevision: 0,
      });
      await gate.entered;
      expect(script.calls.length).toBe(1);

      // 同 commandId + 异载荷（在途）：typed conflict；零新派发、零新 run 行。
      const conflict = requireError(
        await runCard({ commandId: 'cmd-i3', content: 'I3-CHANGED [cmd-i3]', inputRevision: 0 }),
      );
      expect(conflict.error).toBe(
        'card command cmd-i3 payload conflict with recorded run; use a new commandId/inputRevision',
      );
      // 冲突面指向在途 run 行本身（此刻仍 running）。
      expect(conflict.run.status).toBe('running');
      expect(conflict.run.commandId).toBe('cmd-i3');
      expect(script.calls.length).toBe(1);

      // 在途 run 不受冲突重放影响：放行后正常完成。
      gate.release();
      const first = requireCompleted(await firstPromise);
      expect(first.content).toBe('model-answer:cmd-i3');
      expect(conflict.run.runId).toBe(first.run.runId);
      expect(script.calls.length).toBe(1);
    });
  });

  it('4. owner fence: stale epoch refuses (run completes); current epoch aborts; follow-up at next epoch completes; aborted replay never re-executes', async () => {
    await withCardHost(async ({ host, projectPath, script, runCard }) => {
      const cardId = 'card-i03';
      // run A（epoch 1）在途：epoch 0 的旧 owner 取消 → stale-owner，A 照常完成。
      const gateA = script.gateFor('cmd-i4a');
      const promiseA = runCard({
        commandId: 'cmd-i4a',
        content: 'I4-A [cmd-i4a]',
        inputRevision: 0,
      });
      await gateA.entered;
      const stale = await host.ports.cancelCardRuns({ cardId, projectPath, ownerEpoch: 0 });
      expect(stale).toEqual({ status: 'stale-owner', currentOwnerEpoch: 1 });
      expect(script.calls.length).toBe(1);
      gateA.release();
      const runA = requireCompleted(await promiseA);
      expect(runA.content).toBe('model-answer:cmd-i4a'); // 旧 owner 没能取消它。

      // run B（epoch 2，新 commandId）在途：当前 owner 以 epoch 2 取消 → aborted。
      const gateB = script.gateFor('cmd-i4b');
      const promiseB = runCard({
        commandId: 'cmd-i4b',
        content: 'I4-B [cmd-i4b]',
        inputRevision: 1,
      });
      await gateB.entered;
      const cancel = await host.ports.cancelCardRuns({ cardId, projectPath, ownerEpoch: 2 });
      if (cancel.status !== 'cancelled') {
        throw new Error(`expected cancelled, got: ${JSON.stringify(cancel)}`);
      }
      // 取消覆盖该卡全部 run 的 conversation（ownerless scope 逐会话显式 abort）。
      expect(cancel.cancelledConversations).toEqual([runA.run.conversationId]);
      const abortedB = requireAborted(await promiseB);
      expect(abortedB.run.status).toBe('aborted'); // 行真值 aborted（typed record）
      expect(abortedB.run.runId).not.toBe(runA.run.runId);
      expect(typeof abortedB.run.nativeTaskId).toBe('string');
      gateB.release(); // 卫生：即使 signal 已先行打断，闸口也无悬挂。

      // follow-up C（新 commandId，epoch 3）在同卡照常跑通（取消不废卡）。有界等待：
      // cancel 后 follow-up 若 wedge（无派发、不收敛），在此以明确断言失败暴露。
      const runC = requireCompleted(
        await withDeadline(
          runCard({ commandId: 'cmd-i4c', content: 'I4-C [cmd-i4c]', inputRevision: 2 }),
          5_000,
          'follow-up run cmd-i4c after cancelCardRuns',
        ),
      );
      expect(runC.content).toBe('model-answer:cmd-i4c');
      expect(runC.run.ownerEpoch).toBe(3);
      expect(runC.run.conversationId).toBe(runA.run.conversationId);
      expect(runC.run.nativeTaskId).not.toBe(runA.run.nativeTaskId);
      expect(runC.run.nativeTaskId).not.toBe(abortedB.run.nativeTaskId);

      // 被取消 run 的重放：typed already-aborted，永不重执行。
      const replayB = requireError(
        await runCard({ commandId: 'cmd-i4b', content: 'I4-B [cmd-i4b]', inputRevision: 1 }),
      );
      expect(replayB.error).toBe(
        'card command cmd-i4b already aborted; follow-ups need a new commandId/inputRevision',
      );
      expect(replayB.run.runId).toBe(abortedB.run.runId);
      expect(replayB.run.status).toBe('aborted');
      // 全程恰好 3 次 generation（A/B/C 各一）；取消/重放零新调用。
      expect(script.calls.length).toBe(3);
    });
  });

  it('5. late-result fencing: aborted run row stays aborted; sibling completed run row untouched', async () => {
    await withCardHost(async ({ host, projectPath, script, runCard }) => {
      const cardId = 'card-i03';
      // run A（epoch 1）在途被当前 owner 取消 → typed aborted。
      const gateA = script.gateFor('cmd-i5a');
      const promiseA = runCard({
        commandId: 'cmd-i5a',
        content: 'I5-A [cmd-i5a]',
        inputRevision: 0,
      });
      await gateA.entered;
      const cancel = await host.ports.cancelCardRuns({ cardId, projectPath, ownerEpoch: 1 });
      if (cancel.status !== 'cancelled') {
        throw new Error(`expected cancelled, got: ${JSON.stringify(cancel)}`);
      }
      const abortedA = requireAborted(await promiseA);
      expect(abortedA.run.status).toBe('aborted');
      gateA.release(); // 卫生。

      // follow-up B（epoch 2）在同卡完成（取消不废卡；行真值 + native task 留档）。
      // 有界等待：正常路径 ~百 ms；cancel 后同卡 follow-up 若 wedge（无派发、不
      // 收敛），在此以明确断言失败暴露，而不是挂满 test timeout。（旁证：wedge 是
      // 会话作用域——同宿主另一张卡在 cancel 后立即照常派发收敛。）
      const runB = requireCompleted(
        await withDeadline(
          runCard({ commandId: 'cmd-i5b', content: 'I5-B [cmd-i5b]', inputRevision: 1 }),
          5_000,
          'follow-up run cmd-i5b after cancelCardRuns',
        ),
      );
      expect(runB.content).toBe('model-answer:cmd-i5b');
      expect(runB.content).toBe('model-answer:cmd-i5b');

      // A 的重放（同载荷）：typed already-aborted；行不可变（status/nativeTaskId 原样）。
      const replayA = requireError(
        await runCard({ commandId: 'cmd-i5a', content: 'I5-A [cmd-i5a]', inputRevision: 0 }),
      );
      expect(replayA.error).toBe(
        'card command cmd-i5a already aborted; follow-ups need a new commandId/inputRevision',
      );
      expect(replayA.run.runId).toBe(abortedA.run.runId);
      expect(replayA.run.status).toBe('aborted');
      expect(replayA.run.nativeTaskId).toBe(abortedA.run.nativeTaskId);

      // B 的行未被 A 的重放/迟到终局触碰：重放 B（同载荷、未 seal）落 already-completed
      // 类型化错误，回执的行真值（runId/status/nativeTaskId）与完成时一致。
      const replayB = requireError(
        await runCard({ commandId: 'cmd-i5b', content: 'I5-B [cmd-i5b]', inputRevision: 1 }),
      );
      expect(replayB.error).toBe(
        'card command cmd-i5b already completed; follow-ups need a new commandId/inputRevision',
      );
      expect(replayB.run.runId).toBe(runB.run.runId);
      expect(replayB.run.status).toBe('completed');
      expect(replayB.run.nativeTaskId).toBe(runB.run.nativeTaskId);

      // 恰好 2 次 generation（A 被打断前已计入派发、B 一次）；重放零新调用。
      expect(script.calls.length).toBe(2);
    });
  });

  it('6. cumulative budget lineage: record carries the exact sum of settled attempts for the card conversation', async () => {
    await withCardHost(async ({ script, runCard }) => {
      // run 1 完成：cumulativeUsage = 首次 attempt 的 usage（精确，非近似）。
      const first = requireCompleted(
        await runCard({ commandId: 'cmd-i6a', content: 'I6-A [cmd-i6a]', inputRevision: 0 }),
      );
      expect(first.run.cumulativeUsage).toEqual({
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });

      // run 2（follow-up，同卡同 conversation）：累计 = 两次 settled attempts 之和
      //（lineage 不因 follow-up 重置）。
      const second = requireCompleted(
        await runCard({ commandId: 'cmd-i6b', content: 'I6-B [cmd-i6b]', inputRevision: 1 }),
      );
      expect(second.content).toBe('model-answer:cmd-i6b');
      expect(second.run.conversationId).toBe(first.run.conversationId);
      expect(second.run.budgetLineage).toBe(first.run.budgetLineage);
      expect(second.run.cumulativeUsage).toEqual({
        promptTokens: 20,
        completionTokens: 10,
        totalTokens: 30,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
      // 每 run 恰好一次 generation。
      expect(script.calls.length).toBe(2);
      // 注：aborted attempt 贡献 0（只汇总 settled）在本文件未作行为断言——cancel 后
      // follow-up 的 wedge（见用例 4/5 发现）使该探针不可达；源证明：
      // dialogueHost cumulativeCardUsage 只取 status='settled' 且 usage_json 非空
      //（dialogueHost.ts:1266-1267），aborted 派发经 models.ts settleFailure 落
      // status='unknown' 且不写 usage（models.ts:181-185）。
    });
  });

  it('7. cancel with nothing running is an empty cancelled result; sealed replay stays idempotent', async () => {
    await withCardHost(async ({ host, projectPath, script, runCard }) => {
      const first = requireCompleted(
        await runCard({ commandId: 'cmd-i7a', content: 'I7-A [cmd-i7a]', inputRevision: 0 }),
      );
      expect(first.content).toBe('model-answer:cmd-i7a');
      await expect(
        host.ports.sealCardRun(projectPath, first.run.runId, {
          content: 'SEALED-I7A',
          hash: 'sha256:i7a',
        }),
      ).resolves.toBe(true);

      // 当前 epoch（1）合法取消、无在途 run：cancelled + 空 conversation 列表。
      const cancel = await host.ports.cancelCardRuns({
        cardId: 'card-i03',
        projectPath,
        ownerEpoch: 1,
      });
      expect(cancel).toEqual({ status: 'cancelled', cancelledConversations: [] });

      // sealed 重放：幂等返回封存内容，零新 generation。
      const replay = requireCompleted(
        await runCard({ commandId: 'cmd-i7a', content: 'I7-A [cmd-i7a]', inputRevision: 0 }),
      );
      expect(replay.content).toBe('SEALED-I7A');
      expect(replay.run.runId).toBe(first.run.runId);
      expect(replay.run.status).toBe('completed');
      expect(replay.run.sealedResult).toEqual({ content: 'SEALED-I7A', hash: 'sha256:i7a' });
      expect(script.calls.length).toBe(1);
    });
  });
});
