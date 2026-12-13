import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  DurableChainNodeExecutionIdentity,
  DurableChainNodeExecutionRequest,
} from './durableRunBridge';
import { getDurableRunBridge } from './durableRunBridge';
import { logger } from '../logger';

/**
 * A1（MR-1 终检轮）：链节点执行身份的**进程内传播**（AsyncLocalStorage）。
 *
 * runChain 在每个节点 `def.node.run` 外建立 basis：identity 经 durableRunBridge 解析
 * 一次（redelivery 纯读复用 / 有意重入铸新 attempt——见 shell facade
 * beginChainNodeExecutionImpl 规则），随后节点内全部 tool 调用（含嵌套 await 的
 * agent-loop / 写手循环）在 lanes 派生 occurrence key 时同步读到（`chain:run:<runId>:
 * node:<nodeId>:attempt:<attempt>:<seq>`——seq 为该身份下进程内单增序，崩溃-重投递
 * 前缀调用重发同 key）。**零调用点签名改动**：26 个链车道调用方不逐个穿参。
 *
 * 无 basis（链外程序化调用 / 库形态 / bridge 未装 / 身份解析失败）→ lanes 降级进程
 * boot-lane key——诚实边界：无 durable 身份即不宣称跨进程去重（不伪 replay）。
 *
 * deliberateReentry 由 runner 单源声明（completedSet 已含该节点 = 有意重入），attempt
 * settle 事实（checkpoint 持久化时置 succeeded）由 store 侧持有——两者共同区分
 * 「崩溃-重投递」（复用）与「有意新操作」（铸新），attempt 铸造本身不把重投递变新操作。
 */

export interface ChainNodeScope {
  projectPath: string;
  parentSessionId: string;
  chainNodeId: string;
  /** Actual runner child session used by the existing durable effect scope; never native authority. */
  effectSessionId?: string;
  /** Actual presentation RunSnapshot identity; never an execution grant. */
  chainRunId?: string;
  /** bridge 解析的 durable 身份（null = 降级 boot-lane key）。 */
  identity: DurableChainNodeExecutionIdentity | null;
  nativeExecution?: { runId: string; nodeId: string; attempt: number };
}

const chainNodeScopeStorage = new AsyncLocalStorage<ChainNodeScope>();

/** lanes 同步读取当前节点执行身份（无 basis → null）。 */
export function currentChainNodeScope(): ChainNodeScope | null {
  return chainNodeScopeStorage.getStore() ?? null;
}

/**
 * 进入节点执行 scope：先经 bridge 解析 durable 身份（失败/未装 = null 降级，不阻断
 * 节点执行——效果面硬停语义在 facade，此处只影响 occurrence key 命名空间），再以
 * AsyncLocalStorage 运行 fn（identity 随 await 链传播至节点内全部 tool 调用）。
 */
export async function runWithChainNodeScope<T>(
  basis: {
    projectPath: string;
    parentSessionId: string;
    chainNodeId: string;
    effectSessionId?: string;
    chainRunId?: string;
    nativeExecution?: ChainNodeScope['nativeExecution'];
  },
  deliberateReentry: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  const bridge = getDurableRunBridge();
  let identity: DurableChainNodeExecutionIdentity | null = null;
  if (bridge && bridge.mode !== 'off' && bridge.beginChainNodeExecution) {
    const request: DurableChainNodeExecutionRequest = {
      projectPath: basis.projectPath,
      parentSessionId: basis.parentSessionId,
      chainNodeId: basis.chainNodeId,
      deliberateReentry,
    };
    try {
      identity = await bridge.beginChainNodeExecution(request);
    } catch (err) {
      logger.warn(
        {
          parentSessionId: basis.parentSessionId,
          chainNodeId: basis.chainNodeId,
          err: err instanceof Error ? err.message : String(err),
        },
        'chain node identity resolution failed — occurrence keys fall back to process boot lane (no cross-process dedupe advertised)',
      );
      identity = null;
    }
    if (identity === null) {
      logger.debug(
        {
          parentSessionId: basis.parentSessionId,
          chainNodeId: basis.chainNodeId,
          deliberateReentry,
        },
        'chain node identity unavailable — occurrence keys use process boot lane (no durable chain-node namespace)',
      );
    }
  }
  return chainNodeScopeStorage.run({ ...basis, identity }, fn);
}

/** 测试重置（AsyncLocalStorage store 无全局计数态，此函数仅为对称测试面保留 no-op）。 */
export function __clearChainNodeScopeForTest(): void {
  /* no-op：store 生命周期随 async 调用链，无跨测试残留 */
}
