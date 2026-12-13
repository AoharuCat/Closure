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
  PiNativeTurnEvent,
  PiNativeToolExecute,
} from '@closure/shared-contracts';

// ── MR-3 D2 fixture（d2CardRuns leaf）：card/run binding + serial follow-up ──
//
// 经 createGatewayModels({ gatewayDispatch }) 测试注入缝驱动生产 dialogueHost 的
// card 车道（零网络/零凭据）：ownerless 持久会话、typed command/inputRevision/
// attempt/ownerEpoch/budget lineage、sealed 不可变 + 幂等重放（E-D04）、
// serial follow-up（E-D18）、ConversationBusy 拒绝、cancelCardRuns 的 ownerEpoch 门。
//
// 合同偏差记录（fixture 只锁实际保证，不弱化断言；详见 leaf 报告）：
// 1)【已修复 2026-10-04】sealed/终态行重放原不比对载荷（异载荷静默幂等返回封存
//    内容）。现 closure_pi_card_runs.payload_hash 在 host 行侧比较：异载荷一律
//    typed `payload conflict`；同载荷保持幂等/终态语义。
// 2)【已修复 2026-10-04】cancelCardRuns 后在途 run 的返回 record 原标 'failed'
//    而持久行真值 'aborted'。现三处 outcome 分支均重读持久行回传真值。
// 3) 事件投影 message_end role 门（dialogueHost.ts:431-438）是本 leaf 探针定位、
//    当日 src 修复的缺陷：无门时 UserMessage.provider undefined → realKeyIdOf 抛
//    TypeError → CommittedWatch 静默 listener_error 终止，assistant/tool 帧全丢
//    （completed content 恒 ''）。修复后本文件 7 用例全绿。

// ── 内联夹具（本 leaf 自持；不改 piDurableFixture.ts）──

const MODEL_KEY = 'd2-card';
const MODEL_ID = 'd2-card-model';
const MODEL_REF = { keyId: MODEL_KEY, modelId: MODEL_ID } as const;

const unusedExecute: PiNativeToolExecute = async () => ({
  output: 'd2-card fixture: no tools expected',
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
      reject(new Error('d2-card fixture: dispatch aborted by runtime signal'));
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    if (signal?.aborted === true) {
      reject(new Error('d2-card fixture: dispatch aborted by runtime signal'));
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

function transcriptText(messages: readonly GenerationMessage[]): string {
  return messages
    .map((message) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    )
    .join('\n');
}

/** 命令标记：content 末尾形如 `... [cmd-xxx]`——按内容区分派发（同 D2 注入约定）。 */
function markerOf(text: string): string | undefined {
  return /\[(cmd-[a-z0-9-]+)\]/.exec(text)?.[1];
}

const answerFor = (marker: string): string => `model-answer:${marker}`;

interface DispatchObservation {
  readonly payload: GenerateTextPayload;
  readonly lastUser: string;
  readonly transcript: string;
}

interface CardScript {
  readonly dispatch: GatewayDispatchFn;
  readonly calls: DispatchObservation[];
  gateFor(marker: string): SlowGate;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function makeCardScript(): CardScript {
  const calls: DispatchObservation[] = [];
  // 显式类型：ReturnType<typeof deferred> 会把泛型 T 实例化为 unknown（忽略
  // 默认 void），resolve()/Promise<void> 赋值随之全部失配。
  interface DeferredVoid {
    readonly promise: Promise<void>;
    readonly resolve: (value: void) => void;
  }
  const gates = new Map<string, { entered: DeferredVoid; done: DeferredVoid }>();
  const dispatch: GatewayDispatchFn = async (call) => {
    // 脚本化响应的最小真实延迟：真实模型调用恒有网络延迟，脚本层以 25ms 模拟
    //（D2 fixture 家族统一约定）。注：早期「零延迟丢全部投影帧」的诊断实为
    // message_end 缺 role 门的 src 缺陷（见文件头偏差 3），已修复；本延迟保留
    // 为真实语义，非竞态规避。
    await delay(25);
    const messages = call.payload.request.messages;
    const lastUser = lastUserText(messages);
    calls.push({ payload: call.payload, lastUser, transcript: transcriptText(messages) });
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
  readonly onEvent?: (event: PiNativeTurnEvent) => void;
}

interface CardEnv {
  readonly host: ClosureDialogueHost;
  readonly projectPath: string;
  readonly script: CardScript;
  runCard(input: RunCardInput): Promise<PiNativeCardRunResult>;
}

async function withCardHost(fn: (env: CardEnv) => Promise<void>): Promise<void> {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'd2-card-runs-'));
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
            cardId: input.cardId ?? 'card-alpha',
            projectPath,
            commandId: input.commandId,
            content: input.content,
            inputRevision: input.inputRevision,
            tools: [],
            modelRef: MODEL_REF,
            permissionMode: 'write',
            budgetLineage: input.budgetLineage ?? 'bl-alpha',
            abort: new AbortController().signal,
            ...(input.onEvent !== undefined ? { onEvent: input.onEvent } : {}),
          },
          unusedExecute,
        ),
    });
  } finally {
    await host.close();
  }
}

/** 收窄 helper：非 completed 即失败并带出完整结果，保持断言处类型精确。 */
function requireCompleted(result: PiNativeCardRunResult): {
  run: PiNativeCardRunRecord;
  content: string;
} {
  if (result.status !== 'completed') {
    throw new Error(`expected completed card run, got: ${JSON.stringify(result)}`);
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

describe('MR-3 D2 card run binding (gateway-dispatch injected host)', () => {
  it('first run completes on the background lane with typed run record; sealCardRun stores once', async () => {
    await withCardHost(async ({ host, projectPath, script, runCard }) => {
      const events: PiNativeTurnEvent[] = [];
      const first = requireCompleted(
        await runCard({
          commandId: 'cmd-a1',
          content: 'A-ONE [cmd-a1]',
          inputRevision: 0,
          budgetLineage: 'bl-a',
          onEvent: (event) => events.push(event),
        }),
      );
      expect(first.content).toBe('model-answer:cmd-a1');
      // typed run record（card/run binding 域合同字段全量）。
      expect(first.run).toEqual(
        expect.objectContaining({
          cardId: 'card-alpha',
          commandId: 'cmd-a1',
          inputRevision: 0,
          attempt: 1,
          ownerEpoch: 1,
          budgetLineage: 'bl-a',
          status: 'completed',
        }),
      );
      expect(first.run.runId).toBeTruthy();
      expect(first.run.conversationId).toBeTruthy();
      // D2-I03：completed run 绑定真实 native coordinator task（行回填非空）。
      expect(typeof first.run.nativeTaskId).toBe('string');
      // completed 未 seal：record 不携带 sealedResult。
      expect(first.run.sealedResult).toBeUndefined();
      // 派发面：恰好一次 generation，::bg 后台孪生已剥后缀（modelsGateway lane 契约）。
      expect(script.calls.length).toBe(1);
      expect(script.calls[0]?.payload.request.lane).toBe('background');
      expect(script.calls[0]?.payload.ref.keyId).toBe(MODEL_KEY);
      expect(script.calls[0]?.payload.ref.modelId).toBe(MODEL_ID);
      // 事件投影：终稿 assistant 事件携带完整答案文本。
      expect(
        events.some((event) => event.kind === 'assistant' && event.text === 'model-answer:cmd-a1'),
      ).toBe(true);
      // seal 写入一次成功；再 seal（异内容）被 write-once 拒绝返回 false。
      const sealed = { content: 'SEALED-A1', review: 'approved', hash: 'sha256:deadbeef' };
      await expect(host.ports.sealCardRun(projectPath, first.run.runId, sealed)).resolves.toBe(
        true,
      );
      await expect(
        host.ports.sealCardRun(projectPath, first.run.runId, { content: 'MUTATED-A1' }),
      ).resolves.toBe(false);
    });
  });

  it('sealed replay is idempotent: same command returns the sealed content with zero new generation', async () => {
    await withCardHost(async ({ host, projectPath, script, runCard }) => {
      const first = requireCompleted(
        await runCard({ commandId: 'cmd-b1', content: 'B-ONE [cmd-b1]', inputRevision: 0 }),
      );
      expect(first.content).toBe('model-answer:cmd-b1');
      await expect(
        host.ports.sealCardRun(projectPath, first.run.runId, {
          content: 'SEALED-B1',
          hash: 'sha256:b1',
        }),
      ).resolves.toBe(true);

      // E-D04 同 command 同载荷重放：幂等返回封存内容（不是再生成的新答案）。
      const replay = requireCompleted(
        await runCard({ commandId: 'cmd-b1', content: 'B-ONE [cmd-b1]', inputRevision: 0 }),
      );
      expect(replay.content).toBe('SEALED-B1');
      expect(replay.run.runId).toBe(first.run.runId);
      expect(replay.run.status).toBe('completed');
      expect(replay.run.sealedResult).toEqual({ content: 'SEALED-B1', hash: 'sha256:b1' });
      // 零新 model 调用：重放走 host 早返回，gatewayDispatch 不再被触发。
      expect(script.calls.length).toBe(1);

      // 同 command 异载荷（sealed 后）：payload_hash 行侧比较 → typed conflict，
      // 零新 generation、零新 run 行（E-D04/D-FR-06；修复见文件头偏差 1）。
      const changed = requireError(
        await runCard({ commandId: 'cmd-b1', content: 'B-CHANGED [cmd-b1]', inputRevision: 0 }),
      );
      expect(changed.error).toBe(
        'card command cmd-b1 payload conflict with recorded run; use a new commandId/inputRevision',
      );
      expect(changed.run.runId).toBe(first.run.runId);
      expect(script.calls.length).toBe(1);
    });
  });

  it('same commandId with changed payload before seal is a typed conflict: no new run, no model call', async () => {
    await withCardHost(async ({ script, runCard }) => {
      const first = requireCompleted(
        await runCard({ commandId: 'cmd-c1', content: 'C-ONE [cmd-c1]', inputRevision: 0 }),
      );
      expect(script.calls.length).toBe(1);

      // 同 commandId + 异载荷（completed 未 seal）→ payload conflict typed 错误
      //（host 行侧比较先于 already-completed 泛化错误；追问走新 commandId/
      // inputRevision——E-D18）；零新 run、零 model 调用。
      const conflict = requireError(
        await runCard({ commandId: 'cmd-c1', content: 'C-CHANGED [cmd-c1]', inputRevision: 0 }),
      );
      expect(conflict.error).toBe(
        'card command cmd-c1 payload conflict with recorded run; use a new commandId/inputRevision',
      );
      expect(conflict.run.runId).toBe(first.run.runId);
      expect(conflict.run.status).toBe('completed');
      expect(script.calls.length).toBe(1);

      // 同载荷重放但未 seal：幂等面以 sealed 为真值——落 already-completed 类型化
      // 错误（不是重生成，也不是 payload conflict）。
      const unsealedReplay = requireError(
        await runCard({ commandId: 'cmd-c1', content: 'C-ONE [cmd-c1]', inputRevision: 0 }),
      );
      expect(unsealedReplay.error).toBe(
        'card command cmd-c1 already completed; follow-ups need a new commandId/inputRevision',
      );
      expect(script.calls.length).toBe(1);
    });
  });

  it('follow-up with new commandId runs on the same card conversation with history and budget lineage', async () => {
    await withCardHost(async ({ script, runCard }) => {
      const first = requireCompleted(
        await runCard({
          commandId: 'cmd-d1',
          content: 'D-ONE [cmd-d1]',
          inputRevision: 0,
          budgetLineage: 'bl-d',
        }),
      );
      const second = requireCompleted(
        await runCard({
          commandId: 'cmd-d2',
          content: 'D-TWO [cmd-d2]',
          inputRevision: 1,
          budgetLineage: 'bl-d',
        }),
      );
      expect(second.content).toBe('model-answer:cmd-d2');
      // 同卡片 ownerless 持久会话：follow-up 复用同一 conversation，新 run 行。
      expect(second.run.conversationId).toBe(first.run.conversationId);
      expect(second.run.runId).not.toBe(first.run.runId);
      expect(second.run.inputRevision).toBe(1);
      expect(second.run.attempt).toBe(1);
      // D2-I03：每 run/follow-up 单调推进 ownerEpoch（首 run=1，follow-up=2）——
      // 旧 run 的 owner 对新 run 的取消/回执天然 stale。
      expect(second.run.ownerEpoch).toBe(2);
      expect(second.run.budgetLineage).toBe('bl-d');
      // D2-I03：每个 run 绑定自己的 fresh coordinator task（不复用前 run 任务）。
      expect(typeof first.run.nativeTaskId).toBe('string');
      expect(typeof second.run.nativeTaskId).toBe('string');
      expect(second.run.nativeTaskId).not.toBe(first.run.nativeTaskId);
      // 两次 run 各恰好一次 generation。
      expect(script.calls.length).toBe(2);
      // C2 的脚本化派发在同卡片会话历史里看到 C1 的提问与回答（serial follow-up 上下文）。
      const secondCall = script.calls[1];
      expect(secondCall?.lastUser).toContain('D-TWO [cmd-d2]');
      expect(secondCall?.transcript).toContain('D-ONE [cmd-d1]');
      expect(secondCall?.transcript).toContain('model-answer:cmd-d1');
    });
  });

  it('second run on a busy card conversation is rejected typed (conversation-busy) without a model call', async () => {
    await withCardHost(async ({ script, runCard }) => {
      const gate = script.gateFor('cmd-e1');
      const slowPromise = runCard({
        commandId: 'cmd-e1',
        content: 'E-ONE [cmd-e1]',
        inputRevision: 0,
      });
      await gate.entered; // 在途 generation 已开始（会话确为 busy）。

      const second = requireError(
        await runCard({ commandId: 'cmd-e2', content: 'E-TWO [cmd-e2]', inputRevision: 1 }),
      );
      // ConversationBusy（dialogueHost.ts:751-753）映射的类型化错误串。
      expect(second.error).toBe('conversation-busy');
      expect(second.run.commandId).toBe('cmd-e2');
      // 被拒 admission 的 run 行同步落 failed（不滞留 running 幽灵行）。
      expect(second.run.status).toBe('failed');
      // busy 拒绝发生在 submit 准入，不触达模型面。
      expect(script.calls.length).toBe(1);

      // 在途 run 不受影响：放行后正常完成。
      gate.release();
      const slow = requireCompleted(await slowPromise);
      expect(slow.content).toBe('model-answer:cmd-e1');
      expect(slow.run.commandId).toBe('cmd-e1');
      expect(script.calls.length).toBe(1);
    });
  });

  it('cancelCardRuns: stale ownerEpoch refuses without cancelling; current epoch aborts the running run', async () => {
    await withCardHost(async ({ host, projectPath, script, runCard }) => {
      const first = requireCompleted(
        await runCard({ commandId: 'cmd-f1', content: 'F-ONE [cmd-f1]', inputRevision: 0 }),
      );
      expect(first.run.ownerEpoch).toBe(1);

      // 在途 run（cmd-f2 = epoch 2）+ stale owner（epoch 0 ≠ 当前 2）：拒取消，仅回报当前 epoch。
      const gate2 = script.gateFor('cmd-f2');
      const slow2 = runCard({ commandId: 'cmd-f2', content: 'F-TWO [cmd-f2]', inputRevision: 1 });
      await gate2.entered;
      const stale = await host.ports.cancelCardRuns({
        cardId: 'card-alpha',
        projectPath,
        ownerEpoch: 0,
      });
      expect(stale).toEqual({ status: 'stale-owner', currentOwnerEpoch: 2 });
      gate2.release();
      const second = requireCompleted(await slow2); // stale owner 没有取消它
      expect(second.content).toBe('model-answer:cmd-f2');

      // 当前 owner 取消：cmd-f3 = epoch 3 是当前代——以 3 取消成功（epoch 1/2 的旧
      // dispatcher 此刻已是 stale owner，D2-I03 单调代语义）。
      const gate3 = script.gateFor('cmd-f3');
      const slow3 = runCard({ commandId: 'cmd-f3', content: 'F-THREE [cmd-f3]', inputRevision: 2 });
      await gate3.entered;
      const cancel = await host.ports.cancelCardRuns({
        cardId: 'card-alpha',
        projectPath,
        ownerEpoch: 3,
      });
      if (cancel.status !== 'cancelled') {
        throw new Error(`expected cancelled, got: ${JSON.stringify(cancel)}`);
      }
      expect(cancel.cancelledConversations).toEqual([first.run.conversationId]);

      // 在途 turn 收敛：cancelCardRuns 先 abort conversation（background 边）+ abortTask
      // （coordinator task abort 标记）→ run invocation 的 commit 被拒 → task abort
      // handler 终局 aborted → runNativeCard 回传**类型化 aborted**（D2-I03 前是
      // 'unanswered: aborted' 错误串；typed record 携带行真值 + nativeTaskId）。
      const aborted = await slow3;
      if (aborted.status !== 'aborted') {
        throw new Error(`expected aborted card run, got: ${JSON.stringify(aborted)}`);
      }
      expect(aborted.run.runId).not.toBe(first.run.runId);
      expect(aborted.run.status).toBe('aborted');
      expect(typeof aborted.run.nativeTaskId).toBe('string');
      gate3.release(); // 卫生：即使 signal 已先行打断，闸口也无悬挂。

      // 持久行真值 = aborted：重放 cmd-f3 落「already aborted」类型化错误，零新 generation。
      const replayAborted = requireError(
        await runCard({ commandId: 'cmd-f3', content: 'F-THREE [cmd-f3]', inputRevision: 2 }),
      );
      expect(replayAborted.error).toBe(
        'card command cmd-f3 already aborted; follow-ups need a new commandId/inputRevision',
      );
      // 全程恰好 3 次 generation（f1/f2/f3 各一）；取消/重放零新调用。
      expect(script.calls.length).toBe(3);
    });
  });

  it('sealed immutability: a later follow-up does not mutate the original sealed run', async () => {
    await withCardHost(async ({ host, projectPath, script, runCard }) => {
      const first = requireCompleted(
        await runCard({ commandId: 'cmd-g1', content: 'G-ONE [cmd-g1]', inputRevision: 0 }),
      );
      await expect(
        host.ports.sealCardRun(projectPath, first.run.runId, { content: 'SEALED-G1' }),
      ).resolves.toBe(true);

      const second = requireCompleted(
        await runCard({ commandId: 'cmd-g2', content: 'G-TWO [cmd-g2]', inputRevision: 1 }),
      );
      expect(second.content).toBe('model-answer:cmd-g2');
      await expect(
        host.ports.sealCardRun(projectPath, second.run.runId, { content: 'SEALED-G2' }),
      ).resolves.toBe(true);

      // C1 的封存不被 follow-up/seal 触碰：重放仍返回原始封存内容与原始 run 行。
      const replayFirst = requireCompleted(
        await runCard({ commandId: 'cmd-g1', content: 'G-ONE [cmd-g1]', inputRevision: 0 }),
      );
      expect(replayFirst.content).toBe('SEALED-G1');
      expect(replayFirst.run.runId).toBe(first.run.runId);
      expect(replayFirst.run.sealedResult).toEqual({ content: 'SEALED-G1' });

      const replaySecond = requireCompleted(
        await runCard({ commandId: 'cmd-g2', content: 'G-TWO [cmd-g2]', inputRevision: 1 }),
      );
      expect(replaySecond.content).toBe('SEALED-G2');
      expect(replaySecond.run.runId).toBe(second.run.runId);

      // 每个 command 恰好一次 generation；两次重放零新调用。
      expect(script.calls.length).toBe(2);
    });
  });
});
