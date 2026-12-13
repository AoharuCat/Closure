import { randomUUID } from 'node:crypto';
import type {
  ChainNodeDef,
  CheckpointDecision,
  CheckpointStage,
  RunChainDeps,
  RunChainOptions,
  RunSnapshot,
  RunSnapshotSummary,
} from '../contracts/run';
import { ChainAbortedError } from '../contracts/run';
import { logger } from '../logger';
import { readNativeChapterModelFacts } from '../nodes/native-chapter-operation';
import { runWithChainNodeScope } from './chainNodeScope';
import { isOptimizerFailedSignal, OPTIMIZER_FAILED_KEY } from '../nodes/revision-optimizer-node';
import { isWriterOutputIncomplete, WRITER_OUTPUT_KEY } from '../nodes/writer-node';
import { isDraftWriterNodeId, isRouteNodeId } from '../nodes/compactChapterChain';
import { isLintSourceMechanicallyConfirmed } from '../nodes/chapter-nodes';
import { projectStorySyncArtifactForReExtract } from '../nodes/story-sync-agent/settingMdBlindSync';
import type { PlanReviewFinding } from '../nodes/brief-reviewer-node';
import type {
  ArcBeat,
  EscalateFinding,
  NeedsVerificationItem,
  NovelStorySyncPayload,
} from '@closure/shared-contracts';
import {
  arcBeatSchema,
  archiveIssueSchema,
  compileReportSchema,
  researchSuspensionSchema,
  storyTimeDriftWarningSchema,
  REVIEW_ATTRIBUTION_VALUES,
  AUTHENTICITY_FLAG_VALUES,
  FINDING_BASIS_VALUES,
  isAuthenticityFindingLocator,
} from '@closure/shared-contracts';

export const FINAL_CHECKPOINT_SUPPLEMENTED_KEY = 'final_checkpoint_supplemented';
export const NATIVE_CHAIN_EXECUTION_KEY = 'native_chain_execution';

interface NativeChainExecutionState {
  version: 1;
  projectPath: string;
  parentSessionId: string;
  executionKey: string;
  nodes: Record<string, { attempt: number; completed: boolean }>;
  loops: Record<string, { from: string; through: string; cap: number; count: number }>;
  revisionCount?: number;
}

const nativeLoopKey = (from: string, through: string) => JSON.stringify([from, through]);

function nativeExecutionState(
  opts: RunChainOptions,
  projectPath: string,
): NativeChainExecutionState | undefined {
  const scope = opts.nativeChainScope;
  if (!scope) return undefined;
  const saved = opts.initialArtifacts[NATIVE_CHAIN_EXECUTION_KEY];
  if (saved !== undefined) {
    const state = saved as NativeChainExecutionState;
    if (
      !state ||
      state.version !== 1 ||
      state.projectPath !== projectPath ||
      state.parentSessionId !== scope.parentSessionId ||
      state.executionKey !== scope.executionKey ||
      !state.nodes ||
      Array.isArray(state.nodes) ||
      typeof state.nodes !== 'object' ||
      Object.values(state.nodes).some(
        (node) =>
          !node ||
          !Number.isSafeInteger(node.attempt) ||
          node.attempt < 1 ||
          typeof node.completed !== 'boolean',
      )
    ) {
      throw new Error('native-chain-execution:checkpoint-conflict');
    }
    const configured = opts.loops ?? [];
    if (
      !state.loops ||
      Array.isArray(state.loops) ||
      typeof state.loops !== 'object' ||
      Object.keys(state.loops).length !== configured.length ||
      configured.some((loop) => {
        const stored = state.loops[nativeLoopKey(loop.from, loop.through)];
        return (
          !stored ||
          stored.from !== loop.from ||
          stored.through !== loop.through ||
          stored.cap !== loop.cap ||
          !Number.isSafeInteger(stored.count) ||
          stored.count < 0 ||
          stored.count > loop.cap
        );
      }) ||
      (state.revisionCount !== undefined &&
        (!Number.isSafeInteger(state.revisionCount) || state.revisionCount < 0))
    ) {
      throw new Error('native-chain-execution:loop-checkpoint-conflict');
    }
    return structuredClone(state);
  }
  return {
    version: 1,
    projectPath,
    ...scope,
    nodes: {},
    loops: Object.fromEntries(
      (opts.loops ?? []).map((loop) => [
        nativeLoopKey(loop.from, loop.through),
        { ...loop, count: 0 },
      ]),
    ),
  };
}

/**
 * CR-2a①：escalate-pause 源于**规划环**（A2 灰区 / 规划环 cap 耗尽）时的裁决材料载荷。
 *
 * 自审环灰区走既有 `escalateFindings`（review.latest dimensions 抽取）——规划环灰区的裁决材料是
 * plan_review 的 findings（六维审核发现，保真不截断），入口层（write_chapter gate / IPC 裁决编排）
 * 据 `loopLabel: 'plan'` 识别规划环 pause 并分派。deliverable 豁免 context isolation（同 escalateFindings）。
 */
export interface PlanEscalatePayload {
  verdict: 'escalate';
  /** 环标签（当前唯一 'plan'——自审环灰区不产本载荷）。 */
  loopLabel: 'plan';
  summary: string;
  findings: PlanReviewFinding[];
}

declare module '../contracts/run' {
  interface RunSnapshotSummary {
    /** CR-2a①：escalate-pause 源于规划环时的裁决材料（入口层 gate 据 loopLabel 分派裁决编排）。 */
    planEscalate?: PlanEscalatePayload;
    /** CR-11：brief-reviewer graceful 跳过标记（「未审核」≠「审核通过」——leader 引导行/观测面消费）。 */
    planReviewSkipped?: boolean;
  }
}

// ── Story 4.0 写章战术链段：runChain 驱动器（design §4.1 / implement.md 4.2/4.3）──
//
// runChain = subgraph 战术层执行器（ADR-17 两层分层）：顺序驱动 ChainNodeDef[] 节点，经 RunSnapshot.artifacts
// 流转 artifact，挂 checkpoint（brief/draft/verdict + revision-guard 动态），through 节点判回环 verdict 后
// 驱动链内回环（auto_revise/revise → pointer 跳回环 from 续跑，上限 cap，超限强制 escalate-pause）。
//
// **不升一等概念**（spec line 126）：简单顺序驱动 + 声明式 loops 数组（双环并存），不建完整图引擎。
// 证明比裸 subgraph 好后再升。
//
// 链流程重排（09-13 W1a）核心语义变化：
// - **链内回环取代 break 交 leader**（翻 7.4 候选④）：auto_revise 不再以 status='auto_revise_pending'
//   break 出主循环交 leader 驱动 redo——环体（新链 C1-C7 含意图编译 + 保义护栏）在链内收敛，leader 只在
//   escalate-pause / stage checkpoint pause 介入。7.4 候选④反对的是「裸改稿不过护栏」，新环体含编译 +
//   护栏，反对理由消失。`auto_revise_pending` 状态退役。
// - **loops 数组化**：单 revisionLoop → 多环并存（规划环 [brief-compiler→brief-reviewer] cap 2 + 自审环
//   [revision-optimizer→route] cap 3）。两环 verdict 各读 through 产物（plan_review verdict 词表 /
//   route_decision decision 词表），readLoopVerdict 单源词汇映射（纯机械，范式判据 ✓——判决值归 LLM）。
// - **escalate-pause 统一机制**（R4b）：through 判 escalate / 环 cap 超限 → status='paused' +
//   run.escalatePause=true + persist（onCheckpoint 通道，pause 决策忽略——escalate-pause 无条件）。与
//   stage 人审暂停共用 paused 形态但 resume 路径不同：裁决 accept → resume 续跑 / revise → resume redo
//   回环；入口层（write_chapter）据 summary.escalatePause 分派裁决编排。
// - **环计数按 runChain 调用独立**：人审 redo / escalate 裁决 revise 重入 = 新 runChain 调用 → 计数归零
//   （design §2 M3 拍板：人已花注意力，重启预算；跨人审累计无意义）。
// - **optimizer_failed 信号消费（W1c 契约）**：C1 revision-optimizer 编译失败产 `optimizer_failed`
//   artifact → 失败圈的 through 判决强制升级 escalate-pause（R6① 永不假 pass）。信号圈作用域：
//   环 from 节点开跑时清上圈残留（新圈三入口统一：首圈 / 回环 / resume-redo）。
// - **CR 批（09-13 review findings）**：
//   - CR-1 环入口机械断路器：连续两圈入口指纹相同（draft.initial.text 未变 + guard 同判）= 确定性
//     空转 → 按 cap 超限矩阵短路 escalate（省每圈 ~7 节点 LLM 空烧；纯代码判据零 LLM）。
//   - CR-10 未知 verdict 不假 pass：through 节点产出词表外判决值 → escalate-pause（不再防御透传
//     前进——透传 = 把未知判决当 pass 跑完 E 段，违「永不假 pass」红线）。
//   - CR-3a escalate-accept 续跑补发终稿 checkpoint：route escalate-pause 裁决 accept 后 route 已在
//     completedNodes（终稿 checkpoint 结构性跳过）→ resume 入口补发一次 stage='final'（suggest/
//     readonly 档人审终稿；auto 档 continue 零行为差），标记 artifact 防补发死环。
//   - CR-2a 规划环灰区裁决材料：cap 耗尽不再 stub 覆写 plan_review（findings 保真），summarize 投影
//     planEscalate 载荷（loopLabel='plan'）+ planReviewSkipped 观测标记。
//
// 范式判据（ADR-3 / .trellis/spec/core/creative-vs-mechanical.md）：runChain 本身是纯代码编排（机械分派），
// 不做语义判断——回环 verdict 归 LLM（through 节点判），runChain 只机械执行 LLM 判定（跳回环体 /
// escalate-pause / 终态前进）。brief 编译节点的 #6 汇编也是纯代码（别处）。
//
// context isolation（ADR-17）：runChain 返完整 RunSnapshot，但 runChapterChain（Step 5）只把
// summarizeRunSnapshot(snapshot) 回给 leader（不灌内部 trace）。
//
// expected_downstream_consumers:
// - Story 4.0 Step 5：runChapterChain（workflow.ts）dispatchSubagent complete 回调调 runChain。
// - Story 4.3：onCheckpoint 扩 pause 行为（半自动模式配置）。
// - 链流程重排 W1c/W1d：brief-reviewer-node / revision-optimizer-node 节点工厂 + 双环装配。
//
/**
 * 顺序驱动链段节点（design §4.1）。
 *
 * 流程：
 * 1. 初始化 RunSnapshot（artifacts = initialArtifacts 浅拷贝；pendingNodes = chain ids 减 resumed）。
 * 2. （resume）跳过 resumedCompletedNodes 的连续 completed 前缀（initialArtifacts 须含其产出）。
 * 3. 顺序跑每节点：
 *    - abort 预检：signal.aborted → status='aborted' + onCheckpoint 持久 + 抛 ChainAbortedError。
 *    - DAG 依赖检查：contract.requiredArtifactKeys 缺失 → status='blocked' + errors 记录 + break。
 *    - node.run({run, requirement}) → {stateKey, artifact}。
 *    - error artifact 检查（artifact.error===true，Step 2 flag）→ status='error' + errors 记录 + break（链段不崩）。
 *    - 写 run.artifacts[stateKey]=artifact + completedNodes 记录。
 *    - **through 节点回环处理（loops 任一 through 命中 pointer，先于 checkpoint staging）**：
 *      verdict=loop 家族（auto_revise/revise）且环 cap 内 → pointer 跳回环 from + continue（链内回环，
 *      不 fire checkpoint——非暂停形态）；cap 超限 → 强制 escalate（覆写 through verdict artifact + errors
 *      记录）→ escalate-pause。verdict=escalate 家族 → escalate-pause（route 词表 escalate_user 先经 onAccept
 *      产 chapter_accept 裁决材料）。verdict=accept_as_truth → **终稿 checkpoint fire**（checkpointStage
 *      'final'，W2——onAccept 已移 E 段完成后；pause → break，否则自然前进 E 段）。verdict=pass（规划环）→
 *      落穿 generic staging 正常前进。
 *    - checkpoint stage（brief/draft，以及非 through 节点的 final/verdict）→ **await** onCheckpoint(stage, run)；
 *      返 {action:'pause'} → status='paused' + currentNodeId 停该 checkpoint 节点 + break（design §3.2 / §2 Option A，Story 4.3）。
 *      **through 节点的终稿 checkpoint 不在此 fire**——accept 路径在上方回环处理段终态处理后 fire
 *      （CR-08-02-autonomy-modes-001，防 readonly 模式 final pause 抢断终态处理致 silent data loss）。
 *
 * escalate-pause（灰区裁决暂停，R4b 统一机制）：
 * - 触发：through 判 escalate 家族（route=escalate_user / plan_review=escalate）/ 环 cap 超限强制 escalate。
 * - 动作：route 词表先 onAccept 产 chapter_accept（裁决材料，D4 v2 对称）→ persist（onCheckpoint 通道，
 *   pause 决策忽略）→ status='paused' + escalatePause=true + break（currentNodeId 停 through 节点）。
 * - resume 语义（入口层分派）：裁决 accept → resume 续跑（旧链无剩节点即完成；新链续 D→E→F）；
 *   裁决 revise → resume redo 回环（feedback 注入）；auto 档 auto-trust → 链内直接继续（不暂停的档位
 *   处置在入口层 hardEscalatePolicy，chainRunner 只提供暂停形态）。
 *
 * abort/resume（design §4.1 / §4.6）：
 * - abort：signal.aborted → status='aborted' + onCheckpoint(lastStage, run)（让 Step 5 持久 chainSnapshot）
 *   + 抛 ChainAbortedError（携 snapshot，runChapterChain catch 后可读 .snapshot）。
 * - resume：resumedCompletedNodes 跳过已完成节点（节点重跑须 idempotent——LLM 节点重跑产出可能不同，4.0 接受）。
 *   4.0 in-memory 持久（resume 跨 abort 不跨进程重启）；disk 持久 follow-up（design §4.6 记档）。
 */
/**
 * Optional upstream enhancement artifacts whose absence should degrade with a warning
 * rather than aborting the entire chapter chain, unless explicitly declared in `hardRequiredKeys`.
 */
export const DEFAULT_SOFT_INPUT_ARTIFACT_KEYS: ReadonlySet<string> = new Set([
  'settings_context',
  'world_state.snapshot',
  'world_state.events',
  'cognition_snapshot',
  'emotion_curve',
  'promise_registry',
  'info_release_map',
  'lint_report',
  'world_sim_precheck',
  'mention_ledger',
  'chapter_summary',
  'feedback_ledger',
  'arc_registry',
]);

export interface PartitionedArtifactRequirements {
  readonly hardRequiredKeys: readonly string[];
  readonly softInputs: readonly string[];
  readonly missingHard: readonly string[];
  readonly missingSoft: readonly string[];
}

export function partitionNodeArtifactRequirements(
  def: ChainNodeDef & {
    readonly hardRequiredKeys?: readonly string[];
    readonly softInputs?: readonly string[];
  },
  artifacts: Record<string, unknown>,
): PartitionedArtifactRequirements {
  const contract = def.node.contract as
    | (typeof def.node.contract & {
        readonly hardRequiredKeys?: readonly string[];
        readonly softInputs?: readonly string[];
      })
    | null
    | undefined;
  const declaredRequired = contract?.requiredArtifactKeys ?? [];
  const explicitHard = new Set<string>([
    ...(def.hardRequiredKeys ?? []),
    ...(contract?.hardRequiredKeys ?? []),
  ]);
  const explicitSoft = new Set<string>([
    ...(def.softInputs ?? []),
    ...(contract?.softInputs ?? []),
  ]);

  const hardRequiredKeys: string[] = [];
  const softInputs: string[] = [];

  for (const key of explicitHard) {
    if (!hardRequiredKeys.includes(key)) hardRequiredKeys.push(key);
  }
  for (const key of declaredRequired) {
    if (explicitHard.has(key)) continue;
    if (explicitSoft.has(key) || DEFAULT_SOFT_INPUT_ARTIFACT_KEYS.has(key)) {
      if (!softInputs.includes(key)) softInputs.push(key);
    } else if (!hardRequiredKeys.includes(key)) {
      hardRequiredKeys.push(key);
    }
  }
  for (const key of explicitSoft) {
    if (!explicitHard.has(key) && !softInputs.includes(key)) softInputs.push(key);
  }

  const missingHard = hardRequiredKeys.filter(
    (k) => !Object.prototype.hasOwnProperty.call(artifacts, k),
  );
  const missingSoft = softInputs.filter((k) => !Object.prototype.hasOwnProperty.call(artifacts, k));
  return { hardRequiredKeys, softInputs, missingHard, missingSoft };
}

export const SOFT_INPUT_WARNINGS_ARTIFACT_KEY = '__soft_input_warnings';

export async function runChain(opts: RunChainOptions, deps: RunChainDeps): Promise<RunSnapshot> {
  const { chain, initialArtifacts, requirement } = opts;

  const loops = (opts.loops ?? []).map((loop, i) => {
    const fromIdx = chain.findIndex((c) => c.id === loop.from);
    const throughIdx = chain.findIndex((c) => c.id === loop.through);
    if (fromIdx < 0 || throughIdx < 0) {
      throw new Error(
        `runChain: loops[${i}].from("${loop.from}") or .through("${loop.through}") not found in chain`,
      );
    }
    if (fromIdx > throughIdx) {
      throw new Error(
        `runChain: loops[${i}].from index (${fromIdx}) must be <= through index (${throughIdx}); re-order chain so the loop body is a contiguous forward slice`,
      );
    }
    if (loop.cap < 0) {
      throw new Error(`runChain: loops[${i}].cap must be >= 0 (got ${loop.cap})`);
    }
    return { fromIdx, throughIdx, cap: loop.cap, count: 0, throughId: loop.through };
  });
  // through 节点命中表（pointer → 环）。多环 through 互异（装配约束），Map 单射。
  const loopByThroughIdx = new Map<number, (typeof loops)[number]>();
  for (const loop of loops) loopByThroughIdx.set(loop.throughIdx, loop);
  // 环 from 节点集合（圈作用域信号清理触发点——新圈开始的三种入口统一：首圈 / 回环 / resume-redo）。
  const loopFromIdxSet = new Set<number>(loops.map((l) => l.fromIdx));
  const loopByFromIdx = new Map<number, (typeof loops)[number]>(loops.map((l) => [l.fromIdx, l]));
  const lapEntryFingerprints = new Map<
    number,
    { draftText: string; guardVerdict: string | undefined }
  >();
  const planLoopBriefFingerprints = new Map<number, string>();

  const completedSet = new Set<string>(opts.resumedCompletedNodes ?? []);
  const everCompletedSet = new Set<string>(opts.resumedCompletedNodes ?? []);

  const nativeExecution = nativeExecutionState(opts, deps.sessionContext.projectPath);
  if (nativeExecution)
    for (const loop of loops)
      loop.count =
        nativeExecution.loops[nativeLoopKey(chain[loop.fromIdx].id, loop.throughId)].count;
  const run: RunSnapshot = {
    runId: randomUUID(),
    status: 'running',
    currentNodeId: null,
    projectPath: deps.sessionContext.projectPath,
    completedNodes: [...completedSet],
    pendingNodes: chain.map((c) => c.id).filter((id) => !completedSet.has(id)),
    artifacts: { ...initialArtifacts },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    errors: [],
    ...(completedSet.size > 0 ? { completedNodeCount: completedSet.size } : {}),
    ...(nativeExecution?.revisionCount === undefined
      ? {}
      : { revisionCount: nativeExecution.revisionCount }),
  };

  if (nativeExecution) run.artifacts[NATIVE_CHAIN_EXECUTION_KEY] = nativeExecution;
  opts.onRunStarted?.(run);
  let lastCheckpointStage: CheckpointStage | undefined;
  // Callers read signal synchronously at their state/effect/return boundary.
  // Only actual cancellation may yield for the finite metadata closeout.
  const abortChain = async (): Promise<never> => {
    run.status = 'aborted';
    await emitAbortCheckpoint(run, lastCheckpointStage, opts, deps.sessionContext.id);
    throw new ChainAbortedError(run);
  };
  const checkpoint = async (
    stage: CheckpointStage,
  ): Promise<PromiseSettledResult<CheckpointDecision | undefined>> => {
    lastCheckpointStage = stage;
    // Retain rejection until the caller resumes and checks Stop. Throwing here
    // would skip that caller-side check; our own abort barrier is never caught.
    try {
      return { status: 'fulfilled', value: await opts.onCheckpoint?.(stage, run) };
    } catch (reason) {
      return { status: 'rejected', reason };
    }
  };
  const escalate = (def: ChainNodeDef, routeVocab: boolean): Promise<void> => {
    if (deps.signal.aborted) return abortChain();
    return enterEscalatePause(run, def, routeVocab, opts, checkpoint, deps.signal, abortChain);
  };

  // abort 预检（signal 已 abort，如 resume 一个被取消的链段）
  if (deps.signal.aborted) {
    run.status = 'aborted';
    await emitAbortCheckpoint(run, lastCheckpointStage, opts, deps.sessionContext.id);
    throw new ChainAbortedError(run);
  }

  let pointer = 0;
  // resume：跳过已完成节点
  while (pointer < chain.length && completedSet.has(chain[pointer].id)) pointer++;

  {
    const finalIdx = chain.findIndex(
      (c) => c.checkpointStage === 'final' || c.checkpointStage === 'verdict',
    );
    const finalDef = finalIdx >= 0 ? chain[finalIdx] : undefined;
    const supplementRoute = recordOf(run.artifacts['route_decision']) as
      | { decision?: string }
      | undefined;
    if (
      finalDef?.checkpointStage !== undefined &&
      finalIdx < pointer &&
      completedSet.has(finalDef.id) &&
      supplementRoute?.decision === 'escalate_user' &&
      run.artifacts[FINAL_CHECKPOINT_SUPPLEMENTED_KEY] === undefined &&
      opts.onCheckpoint
    ) {
      run.artifacts[FINAL_CHECKPOINT_SUPPLEMENTED_KEY] = true;
      run.currentNodeId = finalDef.id;
      lastCheckpointStage = finalDef.checkpointStage;
      const settlement = await checkpoint(finalDef.checkpointStage);
      if (deps.signal.aborted) await abortChain();
      const decision = checkpointDecision(settlement);
      if (decision?.action === 'pause') {
        run.status = 'paused';
        return run;
      }
    }
  }

  while (pointer < chain.length) {
    // abort 中途检查（每节点前）
    if (deps.signal.aborted) {
      run.status = 'aborted';
      await emitAbortCheckpoint(run, lastCheckpointStage, opts, deps.sessionContext.id);
      throw new ChainAbortedError(run);
    }

    const def = chain[pointer];
    run.currentNodeId = def.id;

    if (loopFromIdxSet.has(pointer)) {
      if (run.artifacts[OPTIMIZER_FAILED_KEY] !== undefined) {
        delete run.artifacts[OPTIMIZER_FAILED_KEY];
      }
      const entryLoop = loopByFromIdx.get(pointer);
      if (entryLoop) {
        const throughDef = chain[entryLoop.throughIdx];
        const throughStateKey =
          throughDef.node.contract?.producedArtifactKeys?.[0] ?? throughDef.id;
        const { value: throughValue } = readLoopVerdict(run.artifacts[throughStateKey]);
        const fp = revisionLapFingerprint(run);
        const prev = lapEntryFingerprints.get(pointer);
        if (
          throughValue === 'auto_revise' &&
          fp !== undefined &&
          prev !== undefined &&
          fp.draftText === prev.draftText &&
          fp.guardVerdict === prev.guardVerdict
        ) {
          run.currentNodeId = throughDef.id;
          run.artifacts[throughStateKey] = {
            decision: 'escalate_user',
            reason: '环内修订未改变草稿且 guard 同判（确定性空转）——按环超限矩阵短路升级',
          };
          emitVerdictOverwritten(run, opts, throughDef.id, throughStateKey);
          pushError(
            run,
            `loop cap short-circuit (deterministic stall: draft.initial.text unchanged + revision_guard verdict "${fp.guardVerdict ?? ''}" repeated) at "${throughDef.id}"; forced escalate`,
          );
          await escalate(throughDef, true);
          break;
        }
        if (fp !== undefined) lapEntryFingerprints.set(pointer, fp);
      }
    }

    // ── DAG 依赖检查（区分 hardRequiredKeys 与 softInputs：仅硬依赖缺失阻断，可选软输入降级告警）──
    const { missingHard, missingSoft } = partitionNodeArtifactRequirements(def, run.artifacts);
    if (missingSoft.length > 0) {
      logger.warn(
        { nodeId: def.id, missingSoftInputs: missingSoft },
        'runChain: missing optional soft input artifacts; degrading gracefully without blocking chain',
      );
      const existingWarnings = Array.isArray(run.artifacts[SOFT_INPUT_WARNINGS_ARTIFACT_KEY])
        ? (run.artifacts[SOFT_INPUT_WARNINGS_ARTIFACT_KEY] as Array<{
            nodeId: string;
            missingSoftInputs: readonly string[];
          }>)
        : [];
      run.artifacts[SOFT_INPUT_WARNINGS_ARTIFACT_KEY] = [
        ...existingWarnings,
        { nodeId: def.id, missingSoftInputs: [...missingSoft] },
      ];
    }
    if (missingHard.length > 0) {
      run.status = 'blocked';
      const blockedMessage = `node "${def.id}" blocked: missing required artifacts [${missingHard.join(', ')}]`;
      pushError(run, blockedMessage);
      try {
        opts.onNodeBlocked?.(def.id, blockedMessage);
      } catch (err) {
        logger.debug(
          { nodeId: def.id, err: err instanceof Error ? err.message : String(err) },
          'runChain: onNodeBlocked emit failed (ignored — blocked flow continues)',
        );
      }
      opts.onNodeDone?.(def.id, 'blocked');
      markInterruptedSnapshotState(run, def.id);
      run.currentNodeId = null;
      if (run.resumable) await persistStepSnapshot(run, opts);
      break;
    }

    let result: { stateKey: string; artifact: unknown };
    try {
      const previous = nativeExecution?.nodes[def.id];
      const nodeExecution = nativeExecution
        ? {
            attempt: previous ? previous.attempt + (previous.completed ? 1 : 0) : 1,
            completed: false,
          }
        : undefined;
      if (nativeExecution && nodeExecution) nativeExecution.nodes[def.id] = nodeExecution;
      const scope = opts.nativeChainScope ?? opts.durableChainScope;
      result = scope
        ? await runWithChainNodeScope(
            {
              projectPath: deps.sessionContext.projectPath,
              parentSessionId: scope.parentSessionId,
              chainNodeId: def.id,
              effectSessionId: deps.sessionContext.id,
              chainRunId: run.runId,
              ...(nativeExecution && nodeExecution
                ? {
                    nativeExecution: {
                      runId: nativeExecution.executionKey,
                      nodeId: def.id,
                      attempt: nodeExecution.attempt,
                    },
                  }
                : {}),
            },
            everCompletedSet.has(def.id),
            () => def.node.run({ run, requirement }),
          )
        : await def.node.run({ run, requirement });
    } catch (err) {
      // abort（节点内部取消，如 generate 被 signal abort）→ 走统一 abort 路径（status='aborted' +
      // onCheckpoint 持久 + ChainAbortedError，与 signal.aborted 预检一致——runChapterChain catch 后返 aborted summary）
      if (deps.signal.aborted || isAbortError(err)) {
        run.status = 'aborted';
        await emitAbortCheckpoint(run, lastCheckpointStage, opts, deps.sessionContext.id);
        throw new ChainAbortedError(run);
      }
      const msg = err instanceof Error ? err.message : String(err);
      // synthesize error artifact（用节点 producedArtifactKeys[0] 或 def.id 作 stateKey）；不在此 pushError，
      // 让下方 isErrorArtifact 路径统一簿记一次（避免 throw + error-artifact 双记）。
      const errorStateKey = def.node.contract?.producedArtifactKeys?.[0] ?? def.id;
      result = {
        stateKey: errorStateKey,
        artifact: { error: true, nodeId: def.id, message: `threw: ${msg}` },
      };
    }

    if (deps.signal.aborted) {
      run.status = 'aborted';
      await emitAbortCheckpoint(run, lastCheckpointStage, opts, deps.sessionContext.id);
      throw new ChainAbortedError(run);
    }
    if (isErrorArtifact(result.artifact)) {
      run.artifacts[result.stateKey] = result.artifact;
      run.status = 'error';
      const msg = (result.artifact as { message?: string }).message ?? 'unknown error';
      pushError(run, `node "${def.id}" error: ${msg}`);
      opts.onNodeDone?.(def.id, 'error');
      markInterruptedSnapshotState(run, def.id);
      run.currentNodeId = null;
      if (run.resumable) await persistStepSnapshot(run, opts);
      break;
    }

    if (
      isDraftWriterNodeId(def.id) &&
      result.stateKey === WRITER_OUTPUT_KEY &&
      isWriterOutputIncomplete(result.artifact)
    ) {
      run.artifacts[result.stateKey] = result.artifact;
      run.status = 'paused';
      pushError(
        run,
        'writer output limit: incomplete output retained in draft.continuation; no final candidate',
      );
      const settlement = await checkpoint(def.checkpointStage ?? 'draft');
      if (deps.signal.aborted) await abortChain();
      checkpointDecision(settlement);
      // The writer is unfinished: retain its original native attempt and resume
      // at this node, before guard/review/route/derived effects or onAccept.
      break;
    }

    // ── 写 artifact + completedNodes（去重，闭环重跑不重复 push）──
    run.artifacts[result.stateKey] = result.artifact;
    if (nativeExecution) nativeExecution.nodes[def.id].completed = true;
    everCompletedSet.add(def.id);
    if (!completedSet.has(def.id)) {
      completedSet.add(def.id);
      run.completedNodes.push(def.id);
    }
    run.pendingNodes = run.pendingNodes.filter((id) => id !== def.id);
    run.completedNodeCount = run.completedNodes.length;
    run.failedNodeId = undefined;
    run.resumable = undefined;
    opts.onNodeDone?.(def.id, 'done');

    const planFromLoop = loopByFromIdx.get(pointer);
    if (planFromLoop && planFromLoop.count >= 1 && result.stateKey === 'chapter_brief') {
      const prevPlanFp = planLoopBriefFingerprints.get(pointer);
      const nextPlanFp = planBriefStructuralFingerprint(run);
      if (prevPlanFp !== undefined && nextPlanFp !== undefined && nextPlanFp === prevPlanFp) {
        const throughDef = chain[planFromLoop.throughIdx]!;
        const throughStateKey =
          throughDef.node.contract?.producedArtifactKeys?.[0] ?? throughDef.id;
        const prevPlanReview = recordOf(run.artifacts[throughStateKey]) ?? {};
        const prevSummary =
          typeof prevPlanReview.summary === 'string' ? prevPlanReview.summary : '';
        const earlyExitNote =
          '规划环 Pass 2 重编后核心结构（goal/pov/plotPoints/promiseTasks/infoControl/characterProgressions）无实质变化，立即停损早退，升级裁决';
        run.currentNodeId = throughDef.id;
        run.artifacts[throughStateKey] = {
          ...prevPlanReview,
          verdict: 'escalate',
          earlyExited: true,
          summary: prevSummary.length > 0 ? `${prevSummary}；${earlyExitNote}` : earlyExitNote,
        };
        emitVerdictOverwritten(run, opts, throughDef.id, throughStateKey);
        pushError(
          run,
          `plan loop early-exit (structural fingerprint unchanged after Pass 1 revise) at "${throughDef.id}"; forced escalate`,
        );
        await escalate(throughDef, false);
        break;
      }
      if (prevPlanFp !== undefined && nextPlanFp !== undefined) {
        planLoopBriefFingerprints.set(pointer, nextPlanFp);
      }
    }

    const activeLoop = loopByThroughIdx.get(pointer);
    if (opts.onStepPersist && !def.checkpointStage && !activeLoop) {
      await persistStepSnapshot(run, opts);
    }

    if (activeLoop) {
      const { kind, value } = readLoopVerdict(result.artifact);
      const routeVocab =
        value === 'auto_revise' || value === 'accept_as_truth' || value === 'escalate_user';

      if (isOptimizerFailedSignal(run.artifacts[OPTIMIZER_FAILED_KEY])) {
        run.artifacts[result.stateKey] = routeVocab
          ? {
              decision: 'escalate_user',
              reason: 'revision-optimizer 编译失败（optimizer_failed），升级裁决',
            }
          : {
              verdict: 'escalate',
              reason: 'revision-optimizer 编译失败（optimizer_failed），升级裁决',
            };
        emitVerdictOverwritten(run, opts, def.id, result.stateKey);
        pushError(
          run,
          `revision intent compile failed (optimizer_failed) at "${def.id}"; forced escalate`,
        );
        await escalate(def, routeVocab);
        break;
      }

      // CR-10（永不假 pass 红线）：through 节点产出未知/缺失 verdict 值——旧「防御透传正常前进」会把
      // 未知判决当 pass 跑完整个 E 段（无 checkpoint/onAccept/escalate、垃圾 routeDecision 上报）= 假
      // pass。改为响错进 escalate-pause（升级裁决人可见），错误信息标注未知值。词汇归属按 artifact
      // 实际携带字段定（.decision 在 → route 词表；否则 plan 词表——未知值不在任一词表内，routeVocab
      // 值判对它恒 false）。
      if (kind === undefined) {
        const escalateRouteVocab = routeVocab || speaksRouteVocab(result.artifact);
        pushError(
          run,
          `unknown loop verdict "${value}" at through node "${def.id}" → forced escalate`,
        );
        run.artifacts[result.stateKey] = escalateRouteVocab
          ? { decision: 'escalate_user', reason: `through 节点产出未知判决值 "${value}"，升级裁决` }
          : { verdict: 'escalate', reason: `through 节点产出未知判决值 "${value}"，升级裁决` };
        emitVerdictOverwritten(run, opts, def.id, result.stateKey);
        await escalate(def, escalateRouteVocab);
        break;
      }

      if (kind === 'loop') {
        // auto_revise（自审环）/ revise（规划环）→ 链内回环（翻 7.4 候选④：不再 break 交 leader——
        // 新链环体含意图编译 + 保义护栏，链内收敛；cap 内 → pointer 跳回环 from 续跑）。
        if (activeLoop.count < activeLoop.cap) {
          if (!routeVocab && hasHardPlanReviewFinding(result.artifact)) {
            const passFp = planBriefStructuralFingerprint(run);
            if (passFp !== undefined) {
              planLoopBriefFingerprints.set(activeLoop.fromIdx, passFp);
            }
          }
          activeLoop.count += 1;
          if (nativeExecution)
            nativeExecution.loops[
              nativeLoopKey(chain[activeLoop.fromIdx].id, activeLoop.throughId)
            ].count = activeLoop.count;
          if (routeVocab) {
            run.revisionCount = activeLoop.count;
            if (nativeExecution) nativeExecution.revisionCount = activeLoop.count;
          }
          // 回环跳步前：清退环体 [fromIdx..throughIdx] 在本圈的 completed 标记，确保若下一圈中途报错/中断，
          // resume 能精确停在下一圈尚未跑完的节点而非直接跳过整条环体进入 E 段。
          for (let loopIdx = activeLoop.fromIdx; loopIdx <= activeLoop.throughIdx; loopIdx += 1) {
            const loopNodeId = chain[loopIdx]?.id;
            if (loopNodeId) completedSet.delete(loopNodeId);
          }
          run.completedNodes = run.completedNodes.filter((id) => completedSet.has(id));
          run.pendingNodes = chain.map((c) => c.id).filter((id) => !completedSet.has(id));
          run.completedNodeCount = run.completedNodes.length;
          run.currentNodeId = chain[activeLoop.fromIdx]!.id;
          await persistStepSnapshot(run, opts);
          pointer = activeLoop.fromIdx;
          continue;
        }
        // cap 超限 → 强制 escalate（ADR-17「超限升级」防死循环）。词汇随环：自审环（route 词表）→
        // 'escalate_user'；规划环（plan_review 词表）→ 'escalate'。覆写 through verdict artifact +
        // errors 记录（机械信号可观测），落进 escalate-pause。
        if (routeVocab) {
          run.artifacts[result.stateKey] = {
            decision: 'escalate_user',
            reason: `loop cap (${activeLoop.cap}) reached; escalating to user`,
          };
        } else {
          const prevPlan = recordOf(result.artifact) ?? {};
          const prevSummary = typeof prevPlan.summary === 'string' ? prevPlan.summary : '';
          const capNote = `规划环回环上限（cap ${activeLoop.cap}）耗尽，升级裁决`;
          run.artifacts[result.stateKey] = {
            ...prevPlan,
            verdict: 'escalate',
            summary: prevSummary.length > 0 ? `${prevSummary}；${capNote}` : capNote,
          };
        }
        emitVerdictOverwritten(run, opts, def.id, result.stateKey);
        pushError(run, `loop cap (${activeLoop.cap}) reached at "${def.id}"; forced escalate`);
        await escalate(def, routeVocab);
        break;
      }

      if (kind === 'escalate') {
        // 灰区 escalate（route=escalate_user / plan_review=escalate）→ escalate-pause（R4b 统一机制）。
        // route 词表先 onAccept 产 chapter_accept（裁决材料，D4 v2 对称——cap-escalate 与 LLM escalate
        // 同形）；persist-before-pause（onCheckpoint 通道，pause 决策忽略——escalate-pause 无条件；入口层
        // 据 summary.escalatePause 分派裁决 resume：accept → 续跑 / revise → redo 回环）。
        await escalate(def, value === 'escalate_user');
        break;
      }

      if (kind === 'accept') {
        if (def.checkpointStage === 'final' || def.checkpointStage === 'verdict') {
          lastCheckpointStage = def.checkpointStage;
          const settlement = opts.onCheckpoint ? await checkpoint(def.checkpointStage) : undefined;
          if (deps.signal.aborted) await abortChain();
          const finalDecision =
            settlement === undefined ? undefined : checkpointDecision(settlement);
          if (finalDecision?.action === 'pause') {
            run.status = 'paused';
            break;
          }
        }
        // 自然前进（pointer += 1 在主循环尾部）。
      }
      // kind === 'pass'（规划环 pass-through）→ 落穿 generic staging 正常前进（undefined 未知 verdict
      // 已在上方 CR-10 分支 escalate-pause，不再「防御透传」假 pass 前进）。
    }

    const stage = def.checkpointStage;
    const isThroughNode = activeLoop !== undefined;
    if (stage && !((stage === 'final' || stage === 'verdict') && isThroughNode)) {
      lastCheckpointStage = stage;
      const settlement = opts.onCheckpoint ? await checkpoint(stage) : undefined;
      if (deps.signal.aborted) await abortChain();
      const decision = settlement === undefined ? undefined : checkpointDecision(settlement);
      if (decision?.action === 'pause') {
        run.status = 'paused';
        break;
      }
    }

    pointer += 1;
  }

  if (deps.signal.aborted) await abortChain();
  if (run.status === 'paused') {
    return run;
  }

  // 跑完所有节点未触 route 终止 → 正常完成
  if (run.status === 'running') {
    run.status = 'completed';
    const completedRoute = recordOf(run.artifacts['route_decision']) as
      | { decision?: string }
      | undefined;
    if (completedRoute?.decision === 'accept_as_truth' && opts.onAccept) {
      const acceptResult = opts.onAccept(run, { nowISO: opts.nowISO ?? '' });
      if (acceptResult && 'chapterId' in acceptResult) {
        run.artifacts['chapter_accept'] = acceptResult;
      }
    }
  }
  if (deps.signal.aborted) await abortChain();
  run.currentNodeId = null;
  return run;
}

/**
 * 抽 RunSnapshot 摘要（context isolation，design §4.3 / ADR-17）。
 *
 * **只抽** {status, routeDecision, reviewVerdict, draftTitle/wordCount/text, errors, paused payload}——**不抽内部 trace /
 * 全量 artifacts**（防 leader 长程上下文爆炸）。runChapterChain（Step 5）只把此 summary 回给 leader。
 *
 * CR-15a 落地公理：`draftText`（初稿/修订稿正文）**是 deliverable 非 internal trace**——读者/dogfood
 * 须能检视产出正文（[[project-prose-landing-axiom]]），故 prose 豁免 context isolation。reviewer 原 wording
 * 「摘要剥 text 是把 deliverable 隔掉了」修正：剥内部 trace（scene_graph/chapter_brief/story.sync），
 * 不剥正文。持久化正文到 chapter .md（CR-15b）defer 4.1/chapter-integration。
 *
 * CR-3：删 revision.output 死 fallback——targeted-revision 节点 overwrite draft.initial（design §4 决断），
 * 链段不再产 revision.output artifact；旧 fallback 是 dormant 遗留（STATE_KEY_MAP 的 'revision.output'
 * 是 legacy DEFAULT_CHAIN 映射，链段用节点契约 producedArtifactKeys，见 registry.ts 注释）。
 *
 * Story 4.3 Step 2（design §3.4）：`status='paused'` 时抽 pause-review payload——`pausedStage`（从 pauseHint
 * 传入；summarize 无 chain 上下文，runChapterChain 持 chain 据 currentNodeId 经 checkpointStage 解析后透传，
 * honors「从 currentNodeId/checkpointStage 推」）+ `draftContent`（draft checkpoint 的正文，豁免 isolation 同
 * CR-15a）+ `briefContent`（brief checkpoint 的 chapter_brief）。非 paused 缺省（零回归）。
 *
 * @param pauseHint Story 4.3：paused summary 的 pausedStage 来源（runChapterChain 解析；缺省 → pausedStage
 *   undefined，仍产 draftContent/briefContent 若 artifact 在）。
 */
export function summarizeRunSnapshot(
  snapshot: RunSnapshot,
  pauseHint?: { pausedStage?: CheckpointStage },
): RunSnapshotSummary {
  const routeDecision = recordOf(snapshot.artifacts['route_decision']) as
    | {
        decision?: string;
        reason?: string;
        deviation?: boolean;
        auditRescueSuggestion?: { tool?: string; reason?: string };
      }
    | undefined;
  const review = recordOf(snapshot.artifacts['review.latest']);
  const draft = recordOf(snapshot.artifacts['draft.initial']);
  const planReview = recordOf(snapshot.artifacts['plan_review']) as
    | { verdict?: unknown; summary?: unknown; findings?: unknown; skipped?: unknown }
    | undefined;
  const chapterAccept = snapshot.artifacts['chapter_accept'];

  const summary: RunSnapshotSummary = {
    status: snapshot.status,
    runId: snapshot.runId,
    ...readNativeChapterModelFacts(snapshot.artifacts),
    routeDecision:
      routeDecision?.decision !== undefined
        ? {
            decision: routeDecision.decision,
            reason: routeDecision.reason ?? '',
            // dogfood R2 #107 / R1.1c：deviation 投影——no-chapter 自动建章时入口层补产
            // storyDecisions 需要（buildAcceptStoryDecisions 单源；修前 summary 只有 decision+reason，
            // 补产只能静默降级不登记——用户拍板不降级）。只在 true 时带（false/缺省省略，零噪音）。
            ...(routeDecision.deviation === true ? { deviation: true } : {}),
            ...(routeDecision.auditRescueSuggestion?.tool === 'run_audit_rescue'
              ? {
                  auditRescueSuggestion: {
                    tool: 'run_audit_rescue' as const,
                    reason:
                      typeof routeDecision.auditRescueSuggestion.reason === 'string'
                        ? routeDecision.auditRescueSuggestion.reason
                        : '检测到平台合规红线风险',
                  },
                }
              : {}),
          }
        : undefined,
    reviewVerdict: typeof review?.verdict === 'string' ? review.verdict : undefined,
    draftTitle: typeof draft?.title === 'string' ? draft.title : undefined,
    draftWordCount: typeof draft?.wordCount === 'number' ? draft.wordCount : undefined,
    draftText: typeof draft?.text === 'string' ? draft.text : undefined,
    errors: snapshot.errors ?? [],
  };
  if (chapterAccept && typeof chapterAccept === 'object' && !Array.isArray(chapterAccept)) {
    summary.chapter_accept = chapterAccept as RunSnapshotSummary['chapter_accept'];
  }
  if (routeDecision?.decision === 'escalate_user') {
    const escalateFindings = extractEscalateFindings(review);
    if (escalateFindings) summary.escalateFindings = escalateFindings;
  }
  {
    const needsVerification = extractNeedsVerificationItems(review);
    if (needsVerification) {
      summary.needsVerification = needsVerification.items;
      summary.needsVerificationTotal = needsVerification.total;
    }
  }
  if (snapshot.status === 'paused' && snapshot.escalatePause === true) {
    summary.escalatePause = true;
  }
  if (
    snapshot.status === 'paused' &&
    snapshot.escalatePause === true &&
    routeDecision?.decision !== 'escalate_user' &&
    planReview?.verdict === 'escalate'
  ) {
    const findings: PlanReviewFinding[] = Array.isArray(planReview.findings)
      ? planReview.findings.flatMap((f): PlanReviewFinding[] => {
          const rec = recordOf(f);
          if (!rec) return [];
          return [
            {
              dimension: typeof rec.dimension === 'string' ? rec.dimension : '',
              // 值域窄化（'hard'|'soft' 外的坏值降 'soft'——mirror 节点 normalizePlanReviewSeverity
              // 保守缺省：severity 是分流标记非回环主信号）。
              severity: rec.severity === 'hard' ? 'hard' : 'soft',
              grounding: typeof rec.grounding === 'string' ? rec.grounding : '',
              note: typeof rec.note === 'string' ? rec.note : '',
            },
          ];
        })
      : [];
    summary.planEscalate = {
      verdict: 'escalate',
      loopLabel: 'plan',
      summary: typeof planReview.summary === 'string' ? planReview.summary : '',
      findings,
    };
  }
  if (planReview?.skipped === true) {
    summary.planReviewSkipped = true;
  }
  if (
    routeDecision?.decision === 'accept_as_truth' ||
    routeDecision?.decision === 'escalate_user'
  ) {
    const storySync = recordOf(snapshot.artifacts['story.sync']);
    const chId = typeof storySync?.chapterId === 'string' ? storySync.chapterId : '';
    const projected = projectStorySyncArtifactForReExtract(storySync, snapshot.runId, chId);
    if (projected) summary.storySync = projected;
  }
  {
    const arcEmergence = recordOf(snapshot.artifacts['arc_emergence']) as
      | { beats?: unknown }
      | undefined;
    const rawBeats = arcEmergence && Array.isArray(arcEmergence.beats) ? arcEmergence.beats : [];
    const beats: ArcBeat[] = rawBeats.flatMap((b) => {
      const parsed = arcBeatSchema.safeParse(b);
      return parsed.success ? [parsed.data] : [];
    });
    summary.arcEmergenceBeats = beats;
  }
  {
    const researchBrief = recordOf(snapshot.artifacts['research_brief']) as
      | { verdict?: { archive_issues?: unknown } }
      | undefined;
    const rawIssues =
      researchBrief?.verdict && Array.isArray(researchBrief.verdict.archive_issues)
        ? researchBrief.verdict.archive_issues
        : [];
    const archiveIssues = rawIssues.flatMap((i) => {
      const parsed = archiveIssueSchema.safeParse(i);
      return parsed.success ? [parsed.data] : [];
    });
    if (archiveIssues.length > 0) summary.archiveIssues = archiveIssues;
  }
  // Story 8.4 C2（design §3.3）：storyTime 漂移 warning 透传（源 artifacts['storytime_drift'].warnings，
  // storytime-drift-node 产——chapter-summary 链位旁守卫；mirror archiveIssues 透传形态：deliverable 非
  // internal trace，write_chapter 文案行呈现进 3.3 校验议题通道）。逐条 storyTimeDriftWarningSchema
  // safeParse 守性（坏条目丢好条目留，mirror arcEmergenceBeats per-element 哲学）；空/缺不抽（零噪音）。
  {
    const drift = recordOf(snapshot.artifacts['storytime_drift']) as
      | { warnings?: unknown }
      | undefined;
    const rawWarnings = drift !== undefined && Array.isArray(drift.warnings) ? drift.warnings : [];
    const driftWarnings = rawWarnings.flatMap((w) => {
      const parsed = storyTimeDriftWarningSchema.safeParse(w);
      return parsed.success ? [parsed.data] : [];
    });
    if (driftWarnings.length > 0) summary.driftWarnings = driftWarnings;
  }
  {
    const rawReport = recordOf(snapshot.artifacts['compile_report']);
    if (rawReport !== undefined) {
      const parsedReport = compileReportSchema.safeParse(rawReport);
      if (parsedReport.success) summary.compileReport = parsedReport.data;
    }
  }
  if (
    hasConfirmedLintFinding(snapshot.artifacts['review.latest'], snapshot.artifacts['lint_report'])
  ) {
    summary.lintUnresolved = true;
  }
  if (
    snapshot.status === 'error' &&
    routeDecision?.decision === 'accept_as_truth' &&
    Array.isArray(snapshot.completedNodes) &&
    snapshot.completedNodes.some(isRouteNodeId) &&
    typeof draft?.text === 'string' &&
    draft.text.length > 0
  ) {
    summary.derivationStale = true;
  }
  if (snapshot.resumable === true) {
    summary.resumable = true;
    if (snapshot.failedNodeId) summary.failedNodeId = snapshot.failedNodeId;
    summary.completedNodeCount =
      typeof snapshot.completedNodeCount === 'number'
        ? snapshot.completedNodeCount
        : snapshot.completedNodes.length;
    if (snapshot.completedNodes.length > 0) {
      summary.completedNodes = [...snapshot.completedNodes];
    }
  } else if (snapshot.resumable === false) {
    summary.resumable = false;
    if (snapshot.failedNodeId) summary.failedNodeId = snapshot.failedNodeId;
  }
  if (snapshot.partialDraftSaved === true) {
    summary.partialDraftSaved = true;
  }
  {
    const rawCandidates = Array.isArray(snapshot.artifacts['draft.candidate_titles'])
      ? snapshot.artifacts['draft.candidate_titles']
      : Array.isArray(draft?.candidateTitles)
        ? draft.candidateTitles
        : undefined;
    if (rawCandidates) {
      const cleanedCandidates = rawCandidates
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (cleanedCandidates.length > 0) {
        summary.candidateTitles = cleanedCandidates;
      }
    }
  }
  {
    const interruptedWriterOut = recordOf(snapshot.artifacts[WRITER_OUTPUT_KEY]);
    if (
      snapshot.status !== 'completed' &&
      isWriterOutputIncomplete(interruptedWriterOut) &&
      typeof interruptedWriterOut?.rawContent === 'string'
    ) {
      summary.incompleteOutput = {
        reason:
          interruptedWriterOut.reason === 'stream-interrupted'
            ? 'stream-interrupted'
            : 'output-limit',
        rawContent: interruptedWriterOut.rawContent,
        ...(typeof draft?.text === 'string'
          ? {
              previousCompleteDraft: {
                text: draft.text,
                ...(typeof draft.title === 'string' ? { title: draft.title } : {}),
                ...(typeof draft.wordCount === 'number' ? { wordCount: draft.wordCount } : {}),
              },
            }
          : {}),
      };
    }
  }
  if (snapshot.status === 'paused' && snapshot.escalatePause !== true) {
    summary.pausedStage = pauseHint?.pausedStage;
    const output = recordOf(snapshot.artifacts[WRITER_OUTPUT_KEY]);
    if (isWriterOutputIncomplete(output) && typeof output?.rawContent === 'string') {
      summary.incompleteOutput = {
        reason: output.reason === 'stream-interrupted' ? 'stream-interrupted' : 'output-limit',
        rawContent: output.rawContent,
        ...(typeof draft?.text === 'string'
          ? {
              previousCompleteDraft: {
                text: draft.text,
                ...(typeof draft.title === 'string' ? { title: draft.title } : {}),
                ...(typeof draft.wordCount === 'number' ? { wordCount: draft.wordCount } : {}),
              },
            }
          : {}),
      };
    }
    if (typeof draft?.text === 'string') summary.draftContent = draft.text;
    const briefArtifact = snapshot.artifacts['chapter_brief'];
    if (briefArtifact !== undefined) summary.briefContent = briefArtifact;
    if (pauseHint?.pausedStage === 'revision-guard') {
      const guardArtifact = snapshot.artifacts['revision_guard'];
      if (guardArtifact && typeof guardArtifact === 'object' && !Array.isArray(guardArtifact)) {
        summary.revisionGuard = guardArtifact as RunSnapshotSummary['revisionGuard'];
      }
    }
    {
      const research = recordOf(snapshot.artifacts['research_brief']) as
        | { suspended?: unknown }
        | undefined;
      if (research?.suspended !== undefined) {
        const parsed = researchSuspensionSchema.safeParse(research.suspended);
        if (parsed.success) summary.researchSuspension = parsed.data;
      }
    }
    if (pauseHint?.pausedStage === 'final') {
      const reasons = [
        routeDecision?.reason,
        typeof review?.summary === 'string' ? review.summary : '',
      ].filter((r): r is string => typeof r === 'string' && r.length > 0);
      summary.reviewSummary = {
        verdict: typeof review?.verdict === 'string' ? review.verdict : '',
        reasons,
        loopCount: typeof snapshot.revisionCount === 'number' ? snapshot.revisionCount : 0,
        capExhausted: (snapshot.errors ?? []).some((e) => e.includes('loop cap')),
      };
      summary.lintReport = formatLintReportDigest(snapshot.artifacts['lint_report']);
    }
  }
  return summary;
}

/**
 * Story 4.3 Step 2：从链定义解析某节点 id 的 checkpointStage（runChapterChain 检测 status='paused' 后，据
 * snapshot.currentNodeId（停在 checkpoint 节点）经 chain 映射出 pausedStage，传给 summarizeRunSnapshot 作
 * pauseHint）。
 *
 * honors design §3.4「pausedStage 从 currentNodeId/checkpointStage 推」——summarize 无 chain 上下文，故
 * runChapterChain（持 chain）解析后以 pauseHint 传值（不耦合 summarize 到具体节点 id 子串，守 CR-13 精神）。
 * 无匹配 / 节点无 checkpointStage → undefined（defensive：pause 只在 checkpoint 节点触发，正常必有匹配）。
 */
export function resolveCheckpointStage(
  chain: ChainNodeDef[],
  nodeId: string | null,
): CheckpointStage | undefined {
  if (!nodeId) return undefined;
  return chain.find((c) => c.id === nodeId)?.checkpointStage;
}

// ── helpers ──

/** error artifact 判定（Step 2 createLlmNode 兜底产出 {error:true,...}；链段不崩，标记 + break）。 */
function isErrorArtifact(artifact: unknown): boolean {
  return Boolean(
    artifact && typeof artifact === 'object' && (artifact as { error?: unknown }).error === true,
  );
}

/** AbortError 判定（节点内部取消传播；mirror createLlmNode.isAbortError）。 */
function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError';
}

/**
 * 链流程重排（09-13 W1a）：从 through 节点产出读回环 verdict（多环词表单源映射）。
 *
 * 两环 verdict artifact 各有词表：route_decision 用 `.decision`（auto_revise / accept_as_truth /
 * escalate_user——route-agent.yaml 契约）；plan_review 用 `.verdict`（pass / revise / escalate——
 * brief-reviewer 契约，W1c 落地）。本函数把两词表归一为回环处置族：
 * - 'loop'：auto_revise / revise → 回环体重跑（cap 内）。
 * - 'escalate'：escalate_user / escalate → escalate-pause（灰区裁决）。
 * - 'accept'：accept_as_truth → 自审环终态（onAccept + verdict checkpoint）。
 * - 'pass'：pass → 规划环 pass-through（正常前进）。
 * - undefined：字段缺 / 未知值 → **不再防御透传**（CR-10：透传前进 = 把未知判决当 pass 跑完 E 段
 *   = 假 pass 违红线）——caller（through 处理段）响错进 escalate-pause。
 *
 * 范式判据（ADR-3）：纯字符串→处置族的机械映射；「判什么值」归 through 节点 LLM（route 判决 /
 * brief-reviewer 审核裁决），runChain 只执行。
 */
function readLoopVerdict(artifact: unknown): {
  kind: 'loop' | 'escalate' | 'accept' | 'pass' | undefined;
  value: string;
} {
  const rec = recordOf(artifact);
  const value =
    typeof rec?.decision === 'string' && rec.decision.length > 0
      ? rec.decision
      : typeof rec?.verdict === 'string' && rec.verdict.length > 0
        ? rec.verdict
        : '';
  switch (value) {
    case 'auto_revise':
    case 'revise':
      return { kind: 'loop', value };
    case 'escalate_user':
    case 'escalate':
      return { kind: 'escalate', value };
    case 'accept_as_truth':
      return { kind: 'accept', value };
    case 'pass':
      return { kind: 'pass', value };
    default:
      return { kind: undefined, value };
  }
}

/**
 * through artifact 是否说 route 词表（`.decision` 字段在场）——CR-10 未知 verdict 强制升级时定
 * 覆写词汇用（未知值不在任一词表，routeVocab 值判恒 false；按 artifact 实际携带字段归属）。
 */
function speaksRouteVocab(artifact: unknown): boolean {
  const rec = recordOf(artifact);
  return rec !== undefined && typeof rec.decision === 'string' && rec.decision.length > 0;
}

/**
 * CR-1 环入口机械断路器的圈指纹：draft.initial.text（正文本体）+ revision_guard.verdict（护栏判定）。
 * 纯机械读取（范式判据 ✓——不做任何语义判断）；draft.initial.text 非串（未产/坏形态）→ undefined
 * （不判——规划环体内无 draft 天然豁免）。
 */
function revisionLapFingerprint(
  run: RunSnapshot,
): { draftText: string; guardVerdict: string | undefined } | undefined {
  const draft = recordOf(run.artifacts['draft.initial']);
  if (!draft || typeof draft.text !== 'string') return undefined;
  const guard = recordOf(run.artifacts['revision_guard']);
  return {
    draftText: draft.text,
    guardVerdict:
      guard !== undefined && typeof guard.verdict === 'string' ? guard.verdict : undefined,
  };
}

/**
 * 链流程重排（09-13 W1a R4b）：escalate-pause 统一入口（灰区 / 环 cap 超限强制 escalate 共用）。
 *
 * 动作序列：
 * 1. route 词表（escalate_user 家族）先 onAccept 产 chapter_accept（裁决材料候选，D4 v2 对称——
 *    cap-escalate 与 LLM escalate 同形；规划环词表无此步——plan 灰区无章候选语义）。
 * 2. persist-before-pause：经 onCheckpoint（through 节点的 checkpointStage，缺省 'verdict'）触发
 *    persistChainSnapshot（workflow.ts onCheckpoint 闭包 persist 副作用；decision 忽略——escalate-pause
 *    无条件，与 stage 人审暂停的 policy 判定无关）。
 * 3. status='paused' + escalatePause=true（currentNodeId 已停在 through 节点，caller break）。
 */
function checkpointDecision(
  settlement: PromiseSettledResult<CheckpointDecision | undefined>,
): CheckpointDecision | undefined {
  if (settlement.status === 'rejected') throw settlement.reason;
  return settlement.value;
}

async function enterEscalatePause(
  run: RunSnapshot,
  def: ChainNodeDef,
  routeVocab: boolean,
  opts: RunChainOptions,
  checkpoint: (
    stage: CheckpointStage,
  ) => Promise<PromiseSettledResult<CheckpointDecision | undefined>>,
  signal: AbortSignal,
  abortChain: () => Promise<never>,
): Promise<void> {
  if (signal.aborted) await abortChain();
  if (routeVocab && opts.onAccept) {
    const acceptResult = opts.onAccept(run, { nowISO: opts.nowISO ?? '' });
    if (acceptResult && 'chapterId' in acceptResult) {
      run.artifacts['chapter_accept'] = acceptResult;
    }
  }
  if (signal.aborted) await abortChain();
  if (opts.onCheckpoint) {
    const settlement = await checkpoint(def.checkpointStage ?? 'verdict');
    if (signal.aborted) await abortChain();
    checkpointDecision(settlement);
  }
  if (signal.aborted) await abortChain();
  run.status = 'paused';
  run.escalatePause = true;
}

/** 安全取 record（过滤非对象/数组）。 */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * CR 批 CR-3：through verdict 强制覆写分支（环 cap 超限 / optimizer_failed 强制升级 / CR-10
 * 未知 verdict / CR-1 空转断路）改写 through 产物后的快照重发钩——携带覆写后的 result 调
 * `opts.onVerdictOverwritten`（workflow 注入：经 emitChainNodeArtifactFor 按发射形态表重投影
 * 转 chain-node-artifact 帧——时间线末帧姿态与真实终态一致，wrapper 已发的原始 verdict 帧
 * 如 auto_revise 不再 stale）。回调缺省 no-op（mock 链零回归）；发射失败由消费方 helper
 * 内部兜底（不破链）。
 */
function emitVerdictOverwritten(
  run: RunSnapshot,
  opts: RunChainOptions,
  nodeId: string,
  stateKey: string,
): void {
  if (!opts.onVerdictOverwritten) return;
  opts.onVerdictOverwritten(nodeId, run, { stateKey, artifact: run.artifacts[stateKey] });
}

/**
 * 链流程重排 W2：lint_report artifact 防御性读取（summary 计数 + issues 摘录面；坏形态 → undefined，
 * 消费侧按「无报告」处理）。纯机械投影。
 */
function readLintReport(artifact: unknown):
  | {
      degraded?: boolean;
      summary: { total: number; high: number; medium: number; low: number };
      issues: Array<{ level?: unknown; title?: unknown; match?: unknown; detail?: unknown }>;
    }
  | undefined {
  const rec = recordOf(artifact);
  if (!rec) return undefined;
  const summary = recordOf(rec.summary) as Record<string, unknown> | undefined;
  if (!summary) return undefined;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const issues = Array.isArray(rec.issues)
    ? rec.issues.flatMap((i) => {
        const r = recordOf(i);
        return r ? [{ level: r.level, title: r.title, match: r.match, detail: r.detail }] : [];
      })
    : [];
  return {
    ...(rec.degraded === true ? { degraded: true } : {}),
    summary: {
      total: num(summary.total),
      high: num(summary.high),
      medium: num(summary.medium),
      low: num(summary.low),
    },
    issues,
  };
}

/**
 * 链流程重排 W3（R2 去味门禁真判决）：review.latest 是否含 L2 确认的 lint 来源未清条目。
 *
 * 机械判据（判源不判义，范式判据 ADR-3）：dimensions[].findings[] 中 source==='lint'（Reader-Audit
 * 对 lintReport 静态命中清单判真时按 yaml 契约携带的来源标记）且 severity ∈ {block, warn}（info 是
 * 观察非缺陷）→ true。「真伪判断」已由 multi-review L2 完成（静态命中 ≠ 定罪），本函数只读结果标记。
 * review 缺 / dimensions 非 array / 无 lint 确认条目 → false（门禁过——保守采信语义）。
 * CR-5（09-13 CR 修复批）：source 标记须过 isLintSourceMechanicallyConfirmed 机械交叉核对
 * （chapter-nodes 单源 helper——quote/ruleId 对 lint_report 匹配），防 LLM 自报标签直通豁免面；
 * 未核对通过的 lint 声明条目按 agent 来源处理（不计入 lint 门禁信号）。
 */
function hasConfirmedLintFinding(reviewArtifact: unknown, lintReportArtifact?: unknown): boolean {
  const review = recordOf(reviewArtifact);
  if (!review || !Array.isArray(review.dimensions)) return false;
  for (const dim of review.dimensions) {
    const d = recordOf(dim);
    if (!d || !Array.isArray(d.findings)) continue;
    for (const f of d.findings) {
      const finding = recordOf(f);
      if (!finding) continue;
      if (finding.source !== 'lint') continue;
      if (finding.severity === 'block' || finding.severity === 'warn') {
        if (!isLintSourceMechanicallyConfirmed(finding, lintReportArtifact)) continue;
        return true;
      }
    }
  }
  return false;
}

/** lint digest 高优命中摘录上限（防终稿卡载荷膨胀；命中形态样例非全量）。 */
const LINT_DIGEST_ISSUE_CAP = 5;

/**
 * 链流程重排 W2（R2 去味门禁）：lint 终态报告 digest（终稿卡 ChapterReviewMetadata.lintReport 源）。
 * 纯机械投影——命中计数 + 高优（high/medium）命中摘录（规则标签 + 命中原句）；degraded = 引擎缺位
 * 占位说明（诚实标注「未扫描」非假零命中）。渲染归子3，本 digest 是载荷非排版。
 */
function formatLintReportDigest(artifact: unknown): string {
  const lint = readLintReport(artifact);
  if (!lint) return '';
  if (lint.degraded === true) {
    return 'lint 引擎缺位（rulesets 装载失败）——本章无去味终态扫描。';
  }
  const { total, high, medium, low } = lint.summary;
  if (total === 0) return '去味终态：0 命中（干净）。';
  const lines = [`去味终态：${total} 条命中（high ${high} / medium ${medium} / low ${low}）。`];
  const top = lint.issues
    .filter((i) => i.level === 'high' || i.level === 'medium')
    .slice(0, LINT_DIGEST_ISSUE_CAP);
  for (const issue of top) {
    const title = typeof issue.title === 'string' ? issue.title : '';
    const match = typeof issue.match === 'string' ? issue.match : '';
    const detail = typeof issue.detail === 'string' ? issue.detail : '';
    lines.push(
      `  · [${String(issue.level)}] ${title}："${match}"${detail ? `（${detail}）` : ''}`.trimEnd(),
    );
  }
  if (high + medium > LINT_DIGEST_ISSUE_CAP) {
    lines.push(`  · ……等 high/medium 共 ${high + medium} 条。`);
  }
  return lines.join('\n');
}

/**
 * Story 4.6：route=escalate_user 时从 Reader-Audit `review.latest.dimensions[].findings` 抽灰区 findings。
 *
 * 过滤 severity=block|warn（drop info 噪声——info 非灰区不需裁决器/用户关注）+ grounding 硬要求（quote/
 * location/explanation 缺则跳过，mirror reviewOutputSchema .min(1)）+ 控量 ≤8（防裁决器 prompt 爆）。
 *
 * 范式判据（ADR-3 / creative-vs-mechanical）：纯机械投影（过滤 + 字段抽取），不判「finding 多严重」
 * （归裁决器 LLM）。
 *
 * Story 8.4 Step 6（A11）：attribution 三态（审核对照归因）随字段透传——裁决器/用户判「正文 vs 计划哪个好」
 * 需知问题出在哪层（执行漏可改稿 / 规划盲需补查 / 计划层缺口须改上游）。枚举单源 shared
 * REVIEW_ATTRIBUTION_VALUES（值外字面量机械丢弃不透传——下游 EscalateFinding type 即契约）。
 */
function extractEscalateFindings(reviewArt: unknown): EscalateFinding[] | undefined {
  const review = recordOf(reviewArt);
  if (!review || !Array.isArray(review.dimensions)) return undefined;
  const findings: EscalateFinding[] = [];
  for (const dim of review.dimensions) {
    const d = recordOf(dim);
    if (!d || !Array.isArray(d.findings)) continue;
    for (const f of d.findings) {
      const finding = recordOf(f);
      if (!finding) continue;
      const severity = finding.severity;
      if (severity !== 'block' && severity !== 'warn') continue; // drop info 噪声
      const quote = typeof finding.quote === 'string' ? finding.quote : '';
      const location = typeof finding.location === 'string' ? finding.location : '';
      const explanation = typeof finding.explanation === 'string' ? finding.explanation : '';
      if (!quote || !location || !explanation) continue; // grounding 硬要求（CR-Edge-6：quote/location/explanation 空串均跳过——reviewOutputSchema 对 explanation 无 .min(1)，抽取严于 schema 是有意的 grounding 要求）
      if (findings.length >= 8) return findings; // 控量（防裁决器 prompt 爆）
      const attribution = REVIEW_ATTRIBUTION_VALUES.find((v) => v === finding.attribution);
      const flag = AUTHENTICITY_FLAG_VALUES.find((v) => v === finding.flag);
      const basis = FINDING_BASIS_VALUES.find((v) => v === finding.basis);
      findings.push({
        severity,
        quote,
        location,
        explanation,
        ...(typeof finding.subClass === 'string' ? { subClass: finding.subClass } : {}),
        ...(attribution !== undefined ? { attribution } : {}),
        ...(flag !== undefined ? { flag } : {}),
        ...(basis !== undefined ? { basis } : {}),
      });
    }
  }
  return findings.length > 0 ? findings : undefined;
}

/**
 * Story 9.6（复审 B1 选型 b）：「需查证」清单抽取——severity=info ∧ flag='needs-verification' ∧
 * **authenticity 维归属**（09-25 CR 批 CR-10 第三条件，判据 shared isAuthenticityFindingLocator
 * 单源——与 chapter-nodes 钳位同源 trim+lowercase 双条件，防两处漂移）的 finding 机械投影
 * （NeedsVerificationItem：quote + subClass? + explanation? + basis?）。
 *
 * 与 extractEscalateFindings 的分工：需查证是**研究 TODO 非裁决项**——drop-info 的 EscalateFinding
 * 通道不载它（成文决策维持）；本清单**全路径抽取**（auto_revise/accept/escalate 都带——leader 在
 * 任何 route 结果下都要能看见「本章哪些地方建议查证」，W4 查证回路纪律触发面），呈现走 write_chapter
 * 输出文案段。判据纯机械（severity + flag 两字段在场性 + 维归属判据，判源不判义——范式安全）：
 * flag 只由 authenticity 维产出（yaml 契约）+ needs-verification 被节点机械钳恒 info + 维归属门
 * （他维 LLM 误标 flag 不混进查证清单）三条件互为防线。
 *
 * 控量 ≤10（mirror escalateFindings cap 8 精神——防 summary 膨胀，write_chapter 渲染侧再 cap 5）
 * 但**全量扫描计真总数**（09-25 CR 批 CR-7）：两层 cap 叠加会静默缩水真值（15 条真命中 → 抽 10 →
 * 渲染报「共 10」）——返回 `{ items, total }`，渲染头行用 total 如实报数。
 */
function extractNeedsVerificationItems(
  reviewArt: unknown,
): { items: NeedsVerificationItem[]; total: number } | undefined {
  const review = recordOf(reviewArt);
  if (!review || !Array.isArray(review.dimensions)) return undefined;
  const items: NeedsVerificationItem[] = [];
  let total = 0;
  for (const dim of review.dimensions) {
    const d = recordOf(dim);
    if (!d || !Array.isArray(d.findings)) continue;
    for (const f of d.findings) {
      const finding = recordOf(f);
      if (!finding) continue;
      if (finding.severity !== 'info' || finding.flag !== 'needs-verification') continue;
      if (!isAuthenticityFindingLocator(d.name, finding.subClass)) continue;
      const quote = typeof finding.quote === 'string' ? finding.quote : '';
      if (!quote) continue; // grounding 硬要求（mirror extractEscalateFindings）
      total += 1;
      if (items.length >= 10) continue; // 控量（渲染侧 cap 5）；total 继续计真值
      const basis = FINDING_BASIS_VALUES.find((v) => v === finding.basis);
      const explanationRaw =
        typeof finding.explanation === 'string' ? finding.explanation.trim() : '';
      const explanation =
        explanationRaw.length > 0
          ? truncateNeedsVerificationExplanation(explanationRaw)
          : undefined;
      items.push({
        quote,
        ...(typeof finding.subClass === 'string' ? { subClass: finding.subClass } : {}),
        ...(explanation !== undefined ? { explanation } : {}),
        ...(basis !== undefined ? { basis } : {}),
      });
    }
  }
  return total > 0 ? { items, total } : undefined;
}

/** 需查证理由显示截断（CR-6 ~80 字：理由是弹药不是全文复刻，完整 explanation 活在 review.latest）。 */
const NEEDS_VERIFICATION_EXPLANATION_MAX_CHARS = 80;
function truncateNeedsVerificationExplanation(explanation: string): string {
  return explanation.length > NEEDS_VERIFICATION_EXPLANATION_MAX_CHARS
    ? `${explanation.slice(0, NEEDS_VERIFICATION_EXPLANATION_MAX_CHARS)}……`
    : explanation;
}

/** 累积错误到 run.errors（additive，不覆盖）。 */
function pushError(run: RunSnapshot, message: string): void {
  if (!run.errors) run.errors = [];
  run.errors.push(message);
}

/**
 * abort 时持久 checkpoint（design §4.1/§4.6）。
 * 调 onCheckpoint（若提供 + 有 lastStage）让 Step 5 runChapterChain 把 chainSnapshot 写入 RunStateStore
 * （resume 恢复 artifacts + completedNodes）。无 lastStage（abort 在任何 checkpoint 前）→ 不调（无 stage 可持久）。
 *
 * Cancellation is already authoritative. Await only metadata closeout, with a
 * finite cleanup bound; this does not extend a generation/effect deadline.
 * Failure stays on the aborted summary and cannot claim durable closure.
 */
function hasResumableChainProgress(run: RunSnapshot): boolean {
  return (
    run.completedNodes.length > 0 ||
    run.partialDraftSaved === true ||
    isWriterOutputIncomplete(run.artifacts[WRITER_OUTPUT_KEY])
  );
}

function markInterruptedSnapshotState(run: RunSnapshot, failedNodeId?: string | null): void {
  run.completedNodeCount = run.completedNodes.length;
  if (failedNodeId) {
    run.failedNodeId = failedNodeId;
  }
  run.resumable = hasResumableChainProgress(run);
}

async function persistStepSnapshot(run: RunSnapshot, opts: RunChainOptions): Promise<void> {
  if (!opts.onStepPersist) return;
  try {
    await opts.onStepPersist(run);
  } catch (err) {
    logger.warn(
      {
        runId: run.runId,
        currentNodeId: run.currentNodeId,
        err: err instanceof Error ? err.message : String(err),
      },
      'runChain: onStepPersist failed (best-effort; chain continues)',
    );
  }
}

async function emitAbortCheckpoint(
  run: RunSnapshot,
  lastStage: CheckpointStage | undefined,
  opts: RunChainOptions,
  sessionId: string,
): Promise<void> {
  markInterruptedSnapshotState(run, run.currentNodeId);
  // dogfood R2 #105 R2.5：abort 出口留痕（sessionId + 中断时节点 + 最近 checkpoint stage）——
  // 修前 abort 路径全线零日志（「中断原因未上日志」诊断盲区）。只记不重试，abort 语义不变。
  // sessionId = 链段 child session（runChain 作用域唯一 id 源）；projectPath 是跨层日志（workflow
  // 守卫/收口日志）可对齐的 join key。
  logger.info(
    {
      sessionId,
      projectPath: run.projectPath,
      currentNodeId: run.currentNodeId,
      lastCheckpointStage: lastStage,
      resumable: run.resumable === true,
    },
    'chapter chain aborted — emitting checkpoint for resume',
  );
  if (lastStage && opts.onCheckpoint) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Error('chapter-abort-checkpoint-timeout');
    try {
      await Promise.race([
        Promise.resolve().then(() => opts.onCheckpoint!(lastStage, run)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeout), 5000);
        }),
      ]);
    } catch (error) {
      const code =
        error === timeout ? 'chapter-abort-checkpoint-timeout' : 'chapter-abort-checkpoint-failed';
      pushError(run, code);
      logger.warn({ sessionId, code }, 'chapter cancellation checkpoint did not close');
    } finally {
      clearTimeout(timer);
    }
    return;
  }
  if (run.resumable && opts.onStepPersist) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Error('chapter-abort-checkpoint-timeout');
    try {
      await Promise.race([
        Promise.resolve().then(() => opts.onStepPersist!(run)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeout), 5000);
        }),
      ]);
    } catch (error) {
      const code =
        error === timeout ? 'chapter-abort-checkpoint-timeout' : 'chapter-abort-checkpoint-failed';
      pushError(run, code);
      logger.warn({ sessionId, code }, 'chapter cancellation step-persist did not close');
    } finally {
      clearTimeout(timer);
    }
  }
}

function hasHardPlanReviewFinding(artifact: unknown): boolean {
  const rec = recordOf(artifact);
  if (!rec || !Array.isArray(rec.findings)) return false;
  return rec.findings.some((item) => {
    const f = recordOf(item);
    const sev = typeof f?.severity === 'string' ? f.severity.trim().toLowerCase() : '';
    return sev === 'hard' || sev === 'block' || sev === 'critical';
  });
}

/**
 * Wave 2 / P2-1 + P2-9：计算 `chapter_brief` 核心结构指纹——纳入 `goal`、`pov`、`plotPoints`、
 * `promiseTasks`、`infoControl`（含 `mustReveal`/`mustHide`/`hintOnly`/`manipulationDirectives`）与
 * `characterProgressions`，仍忽略 `doNotWrite`、`recompileHints` 等纯文本追加字段，用于规划环 Pass 1 -> Pass 2 停损早退。
 */
export function planBriefStructuralFingerprint(
  run: Pick<RunSnapshot, 'artifacts'>,
): string | undefined {
  const brief = recordOf(run.artifacts['chapter_brief']);
  if (!brief) return undefined;
  const infoControlRec = recordOf(brief.infoControl);
  const hasAnyStructuralField =
    brief.goal !== undefined ||
    brief.pov !== undefined ||
    Array.isArray(brief.plotPoints) ||
    Array.isArray(brief.promiseTasks) ||
    infoControlRec !== undefined ||
    brief.mustReveal !== undefined ||
    brief.mustHide !== undefined ||
    brief.hintOnly !== undefined ||
    Array.isArray(brief.manipulationDirectives) ||
    Array.isArray(brief.characterProgressions);
  if (!hasAnyStructuralField) return undefined;
  const normStr = (v: unknown): string =>
    typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  const normValue = (v: unknown): unknown => {
    if (typeof v === 'string') return normStr(v);
    if (Array.isArray(v))
      return v.map((item) => normValue(item)).filter((item) => item !== '' && item !== undefined);
    const rec = recordOf(v);
    if (rec) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(rec).sort()) {
        const next = normValue(rec[key]);
        if (next !== undefined && next !== '') sorted[key] = next;
      }
      return sorted;
    }
    return v;
  };
  const normPlotPoints = Array.isArray(brief.plotPoints)
    ? brief.plotPoints
        .map((p) => {
          if (typeof p === 'string') return normStr(p);
          const rec = recordOf(p);
          if (!rec) return '';
          return JSON.stringify({
            id: normStr(rec.id),
            sceneId: normStr(rec.sceneId),
            summary: normStr(rec.summary ?? rec.text ?? rec.beat ?? rec.description),
          });
        })
        .filter(Boolean)
    : [];
  const normPromiseTasks = Array.isArray(brief.promiseTasks)
    ? brief.promiseTasks
        .map((t) => {
          if (typeof t === 'string') return normStr(t);
          const rec = recordOf(t);
          if (!rec) return '';
          return JSON.stringify({
            promiseId: normStr(rec.promiseId),
            action: normStr(rec.beatKind ?? rec.action),
            title: normStr(rec.title),
            sceneRef: normStr(rec.sceneRef),
            arrangementId: normStr(rec.arrangementId),
          });
        })
        .filter(Boolean)
    : [];
  const povRec = recordOf(brief.pov);
  const normPov =
    typeof brief.pov === 'string'
      ? normStr(brief.pov)
      : povRec
        ? JSON.stringify({
            id: normStr(povRec.id ?? povRec.characterId),
            name: normStr(povRec.name),
          })
        : '';
  const normInfoControl = {
    mustReveal: normValue(infoControlRec?.mustReveal ?? brief.mustReveal),
    mustHide: normValue(infoControlRec?.mustHide ?? brief.mustHide),
    hintOnly: normValue(infoControlRec?.hintOnly ?? brief.hintOnly),
    manipulationDirectives: normValue(
      infoControlRec?.manipulationDirectives ?? brief.manipulationDirectives,
    ),
  };
  const normCharacterProgressions = Array.isArray(brief.characterProgressions)
    ? brief.characterProgressions
        .map((cp) => {
          if (typeof cp === 'string') return normStr(cp);
          const rec = recordOf(cp);
          if (!rec) return '';
          return JSON.stringify({
            characterId: normStr(rec.characterId ?? rec.id),
            characterName: normStr(rec.characterName ?? rec.name),
            from: normStr(rec.from),
            to: normStr(rec.to),
            turningPoint: normStr(rec.turningPoint),
          });
        })
        .filter(Boolean)
    : [];
  return JSON.stringify({
    goal: normStr(brief.goal),
    pov: normPov,
    plotPoints: normPlotPoints,
    promiseTasks: normPromiseTasks,
    infoControl: normInfoControl,
    characterProgressions: normCharacterProgressions,
  });
}
