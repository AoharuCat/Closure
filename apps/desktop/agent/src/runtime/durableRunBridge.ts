import type { DurableRunsMode } from '@closure/shared-contracts';
import type { RunSnapshot } from '../contracts/run';

/**
 * MR-1 S3/S4/S6（mr1-impl）：durable 运行桥注入缝（mirror setGenerateTextFn 姿态）。
 *
 * agent 侧运行时（workflow.ts 链生命周期 / resume 冷恢复）经本 seam 消费 shell 拥有的
 * DurableRunStore——agent 不 import shell、不触碰 better-sqlite3（ADR-2 全注入边界；
 * async facade 合同见 shared-contracts durableRuntime.ts「agent 注入 seam 形态」）。
 *
 * 装配点唯一：shell durableGatewayInstall（main/index.ts whenReady 装配区）。未装配
 * （库形态/测试/off 档）= getDurableRunBridge() 返回 null，一切调用点 best-effort 跳过
 * ——旧行为（chainSnapshot 仅内存持久、无 durable 落账）字节级保持。
 *
 * 失败语义（合同冻结 research/durable-run-store.md + implementation-contract-freeze）：
 * - persistChainCheckpoint 失败：响亮报错但不顶替链执行（效果面的硬停在 gateway
 *   recordEffectIntent——intent 写失败效果不执行；checkpoint 是状态面非效果面）；
 * - 冷恢复读不到 / 形态不对：返回 null，调用方 graceful 降级（从头跑 + warn），
 *   不静默认错；
 * - cancelChainRun / sealChainRun：best-effort（迟到提交留 observation，不丢事实）。
 */
export interface DurableChainCheckpointInput {
  projectPath: string;
  /** chainSnapshot 持久键（runChapterChain 的 parent 会话——resume 读回同键）。 */
  parentSessionId: string;
  /** 链实际执行所在的 child 会话（效果 scope 绑定用；持久时可缺席）。 */
  childSessionId?: string;
  stage: string;
  /** persist 时 RunSnapshot.status（'paused' = 可冷恢复的暂停点）。 */
  status: string;
  snapshot: RunSnapshot;
}

export interface DurableChainNodeExecutionRequest {
  projectPath: string;
  /** 链 ctx 锚（runChapterChain 的 parent 会话——与 bindChainEffectScope 同键）。 */
  parentSessionId: string;
  /** runChain 节点 def.id（durable node 行 `chain-node:<id>`）。 */
  chainNodeId: string;
  /**
   * runner 声明的有意重入（completedSet 已含该节点——同进程闭环重跑 / redo directive
   * strip 后重跑）：即使 attempt 未 settle 也铸新 attempt（有意新操作同 args 也 distinct）。
   * false = 崩溃-重投递语义——attempt 行 running 时**复用同 attempt**（恢复尝试 ≠ 新操作）。
   */
  deliberateReentry: boolean;
}

/** A1：链节点执行身份（occurrence key 命名空间单源）。 */
export interface DurableChainNodeExecutionIdentity {
  runId: string;
  nodeId: string;
  attempt: number;
}

export interface DurableRunBridge {
  readonly mode: DurableRunsMode;
  /**
   * A1（MR-1 终检轮）：链节点执行身份解析/铸造——occurrence key 的 durable 命名空间
   * （`chain:run:<runId>:node:<nodeId>:attempt:<attempt>`）跨进程稳定：崩溃-确认效果-
   * 未 checkpoint 窗口内重投递同 key → confirmed 行回放 receipt 零新 I/O；有意重入铸新
   * attempt。null = 无 durable 身份（off/未装/run 接棒不了）——调用方降级进程 boot-lane
   * key 并按无跨进程去重边界执行（不宣称不可证的 replay）。
   */
  beginChainNodeExecution?(
    input: DurableChainNodeExecutionRequest,
  ): Promise<DurableChainNodeExecutionIdentity | null>;
  /**
   * 链 checkpoint 落盘（onCheckpoint 边界调用，awaited）：segment commit + controlState
   * （RunSnapshot 全量——completedNodes/artifacts/revisionCount 等恢复所需态）。
   */
  persistChainCheckpoint(input: DurableChainCheckpointInput): Promise<void>;
  /**
   * 冷恢复读回：内存 chainSnapshot 缺失（进程重启）时从 durable checkpoint 取最近
   * paused 快照。无 run / 无 checkpoint / 形态不对 → null（调用方 graceful 降级）。
   * B08/F14：revisionCount / escalatePause 随快照全量恢复，环预算不重置。
   */
  loadChainSnapshotForResume(input: {
    projectPath: string;
    parentSessionId: string;
  }): Promise<RunSnapshot | null>;
  /** 链终态封存（completed/failed=error|blocked/cancelled=aborted；paused 不封存——保持可恢复）。 */
  sealChainRun(input: {
    projectPath: string;
    parentSessionId: string;
    status: 'completed' | 'failed' | 'cancelled';
  }): Promise<void>;
  /** 链取消（clearChainSnapshot abort / 外部 signal 中止）→ requestCancel：cancelGeneration+1，迟到提交转 observation。 */
  cancelChainRun(input: {
    projectPath: string;
    parentSessionId: string;
    reason: string;
  }): Promise<void>;
  /** 链 run 活跃窗口的子会话效果 scope 绑定（链内 gateway effects 归属链 run 而非 dialogue run）。mode='resume' 时采纳最近未终态链 run 续跑（冷恢复接续），'fresh' 时清理同会话滞留未终态 run。 */
  bindChainEffectScope(input: {
    projectPath: string;
    parentSessionId: string;
    childSessionId: string;
    mode: 'fresh' | 'resume';
  }): Promise<void>;
  unbindChainEffectScope(input: { childSessionId: string }): void;
  /**
   * B5a（MR-1 残余修复）：sessionId → 项目根的**store 级**解析（不依赖 agent 内存
   * 会话缓存）。workflow.ts 的 persist/seal/cancel 在会话缓存被逐出（20 条 LRU）后
   * 仍需项目根路由 durable store——宿主实现经 store 查询（runs 表 canonical root）
   * 或 sessionScopes 投影。解析不到 → undefined（调用方 warn + best-effort 跳过）。
   */
  resolveSessionProjectScope?(sessionId: string): string | undefined;
  /**
   * dialogue run 信封终局封存（runLoop 终局 barrier 调用，best-effort）：本 turn 效果
   * 全部 confirmed → seal completed 并关闭信封（后续 turn 开新信封，lineage 链接）；
   * 存在 unknown/dispatching 效果 → seal 被拒，信封保持 open（恢复路径呈报，claims 不放）。
   * 无活跃信封（本 turn 无持久效果的会话）= no-op。
   */
  sealDialogueRun(input: { projectPath: string; sessionId: string }): Promise<void>;
}

let installedBridge: DurableRunBridge | null = null;

/** shell 装配唯一入口（durableGatewayInstall；测试间 __clear 后可重装）。 */
export function setDurableRunBridge(bridge: DurableRunBridge | null): void {
  installedBridge = bridge;
}

export function getDurableRunBridge(): DurableRunBridge | null {
  return installedBridge;
}

export function __clearDurableRunBridgeForTest(): void {
  installedBridge = null;
}
