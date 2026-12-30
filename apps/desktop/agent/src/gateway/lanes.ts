import { randomUUID } from 'node:crypto';
import { narrowReadContext, type NativeReadContext } from '@closure/shared-contracts';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import { logger } from '../logger';
import { registry } from '../tool/registry';
import {
  assertToolAllowed,
  normalizeWorkbenchWriteParameters,
  type SessionPermissionMode,
} from '../runtime/toolPolicy';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import { executeGrantedTool, runExternalConfirmationGate } from './dispatch';
import { isDelegatedLiveFacadeContext } from './liveFacadeBrand';
import { manifestQuarantineError, externalToolScopeError } from './manifests';
import { getGatewayServices } from './seam';
import type { GatewayActiveSkillSnapshot } from './types';
import { currentNativeChapterOperation } from '../nodes/native-chapter-operation';

/**
 * MR-1 AC-01：程序化 lane 的窄门入口。
 *
 * 范围决定（execution-path-audit + B07/B09 基线）：
 * - VM tool step（skill workflowExecutor 'tool' 节点）：补齐既有缺口——assertToolAllowed
 *   （session mode + activeSkill 取严）+ manifest 检疫 + autoApply 档位强制。suggest 档
 *   VM diff 工具 autoApply=true 此前直穿（真实 AC-01 缺口），经此修复。
 * - 链车道（agent-loop 模型循环 / arc-emergence / write-chapter 程序化写）：宿主已授权
 *   （config.toolIds 只读集 / 已批准链阶段），不加 session-mode 门、不加模型 selfReview
 *   （B07：已授权 chain 程序化 autoApply 无需模型自审）——但 manifest 检疫 + origin 审计
 *   + durable 落账统一生效。
 * - 方法论 A/C/B 门是模型起源语义，仅 runLoop/桥两车道（pipeline.ts / agyBridge）——
 *   程序化 lane 不套用（VM confirm 步骤与 ask_author 是分立业务，B09）。
 *
 * A1/A8 + B7/F09（MR-1 修复轮）：两车道统一在此铸造稳定 occurrence key（per-session
 * 执行序），经 runExternalConfirmationGate 绑定外部确认，再入 executeGrantedTool。
 *
 * A1（MR-1 残余修复）：key 以宿主 per-boot id（services.occurrenceBootId，shell
 * facade ownerInstanceId）作进程命名空间——新进程/服务重装 = 新 boot = 新 key 空间，
 * 进程内计数器归零不与旧进程撞键；同进程内计数器永不重置（重置即身份伪造）。缺省
 * 'no-boot-id' 仅出现在库形态（无 durable 面，key 只作日志投影）。
 */

/** A1/A8：程序化车道 occurrence 执行序（per-scope 单增计数器）。 */
const laneSequences = new Map<string, number>();

/** 终检轮（Edge-E8）：宿主装了 durable 面但漏配 occurrenceBootId 时的进程级随机兜底
 *  ——常数 'no-boot-id' 在两进程同值 = 同 key 空间（跨进程撞键：旧结算行被伪复用/伪
 * 冲突）。进程内单次铸造、永不重置；库形态（无 services）仍用常数（key 仅日志投影）。 */
let processBootIdFallback: string | null = null;
function lazyProcessBootId(): string {
  if (processBootIdFallback === null) processBootIdFallback = `proc:${randomUUID()}`;
  return processBootIdFallback;
}

function nextLaneSequence(namespace: string, scopeId: string): number {
  const key = `${namespace}:${scopeId}`;
  const next = (laneSequences.get(key) ?? 0) + 1;
  laneSequences.set(key, next);
  return next;
}

/** 测试重置（occurrence 序清零；生产进程不重置——执行序即身份，重置即撞键）。 */
export function __clearLaneSequencesForTest(): void {
  laneSequences.clear();
}

/** 测试重置（Edge-E8 兜底 boot 重新铸造——模拟新进程；生产进程内永不重置，进程身份
 *  必须稳定，重置即身份伪造）。 */
export function __resetLaneProcessBootIdForTest(): void {
  processBootIdFallback = null;
}

function laneOccurrenceKey(namespace: 'vm' | 'chain', ctx: ToolContext): string {
  // 空串 sessionId（链只读工具的 project-scope 语境——节点无 session 引用）以项目根
  // 作命名空间，防跨会话/跨项目串号；新执行必新 seq（程序化车道进程内无重投递）。
  // boot 段 = 进程命名空间（文件头 A1 注——跨进程/重装后计数器归零不与旧进程撞键）。
  // Edge-E8：services 面在但 occurrenceBootId 缺配 → 进程级随机兜底（两进程必异 key
  // 空间，不会跨进程伪复用/伪冲突）；真库形态（无 services）才用常数（key 仅日志投影）。
  //
  // A1（MR-1 终检轮）：链节点执行身份优先——chainRunner 在 `def.node.run` 外经
  // AsyncLocalStorage 建立 basis（bridge 解析的 durable 身份，跨进程稳定），节点内
  // 程序化调用（vm/chain 两车道均可能——写手 agent 循环 / 节点内 skill VM step）落
  // `chain:run:<runId>:node:<nodeId>:attempt:<attempt>:<seq>` 命名空间：崩溃-确认效果-
  // 未 checkpoint 窗口内**重投递同 key** → 宿主 confirmed 行回放 receipt 零新 I/O；
  // 有意重入（completedSet/redone）由 facade 铸新 attempt → 新 key 空间（同 args 新操作）。
  // seq 为该身份下进程内单增序（重投递方按同调用序重发即同 key——程序化车道确定性重放）。
  const chainScope = currentChainNodeScope();
  if (chainScope?.identity) {
    const { runId, nodeId, attempt } = chainScope.identity;
    return `chain:run:${runId}:node:${nodeId}:attempt:${attempt}:${nextLaneSequence(`chain:run:${runId}:node:${nodeId}:attempt:${attempt}`, '')}`;
  }
  const services = getGatewayServices();
  const boot = services ? (services.occurrenceBootId ?? lazyProcessBootId()) : 'no-boot-id';
  const scope = ctx.sessionId !== '' ? ctx.sessionId : `proj:${ctx.projectPath ?? 'no-project'}`;
  return `${namespace}:boot:${boot}:${scope}:${nextLaneSequence(namespace, scope)}`;
}

/** VM tool step 入口：门 + 执行。拒绝全部经 throw（VM 既有错误通道）。 */
export async function executeVmToolCall(input: {
  toolName: string;
  /** VM step 参数（workflowExecutor 透传，unknown——normalizeWorkbenchWriteParameters/tool.execute 均按 unknown 收）。 */
  params: unknown;
  ctx: ToolContext;
  sessionMode: SessionPermissionMode | undefined;
  activeSkill: GatewayActiveSkillSnapshot;
}): Promise<ToolResult> {
  assertToolAllowed({
    toolName: input.toolName,
    sessionMode: input.sessionMode,
    activeSkillAllowedTools: input.activeSkill.allowedTools,
    activeSkillPermission: input.activeSkill.permission,
    activeSkillKind: input.activeSkill.kind,
  });
  const quarantineError = manifestQuarantineError(input.toolName);
  if (quarantineError) {
    logger.warn(
      { tool: input.toolName, sessionId: input.ctx.sessionId },
      'gateway manifest quarantine: VM tool step blocked',
    );
    throw new Error(quarantineError);
  }
  // MR-1 AC-02 follow-up：外部 manifest scope 门（跨项目 / 不可证 fail-closed）。
  const vmScopeError = externalToolScopeError(input.toolName, input.ctx.projectPath);
  if (vmScopeError) {
    logger.warn(
      { tool: input.toolName, sessionId: input.ctx.sessionId, projectPath: input.ctx.projectPath },
      'gateway external tool scope gate: VM tool step denied',
    );
    throw new Error(vmScopeError);
  }
  const tool = registry.get(input.toolName);
  if (!tool) {
    throw new Error(`tool "${input.toolName}" not found`);
  }
  const enforced = normalizeWorkbenchWriteParameters(
    input.toolName,
    input.params,
    input.sessionMode,
    input.activeSkill.permission,
  );
  // A1/A8 + B7/F09：occurrence 身份先行 → 外部确认门（绑定本次 invocation；tier 后
  // 最终有效参数进 canonical args hash）→ 统一执行内核（ begunInvocation 复用）。
  const occurrenceKey = laneOccurrenceKey('vm', input.ctx);
  const gate = await runExternalConfirmationGate({
    toolId: input.toolName,
    origin: 'skill-step',
    ctx: input.ctx,
    params: enforced,
    occurrenceKey,
  });
  if (gate.result) return gate.result; // occurrence 复用/冲突（error-as-data，不执行 handler）
  if (gate.denied) {
    logger.warn(
      { tool: input.toolName, sessionId: input.ctx.sessionId },
      'gateway external tool confirmation gate: VM tool step denied',
    );
    throw new Error(gate.denied);
  }
  return executeGrantedTool({
    tool,
    toolId: input.toolName,
    params: enforced,
    ctx: input.ctx,
    origin: 'skill-step',
    occurrenceKey,
    ...(gate.begunInvocationId !== undefined ? { begunInvocationId: gate.begunInvocationId } : {}),
  });
}

type ReadContextWithAdultFlag = NativeReadContext & { readonly allowAdult?: boolean };

/**
 * CR-wave-b-3：单调合并链内只读上下文。
 * - `scopeReadContext`（来自 `chapterOperation.readToolContext()`）具有最高权威；
 * - 调用方 `callerReadContext` 严禁放宽 `allowAdult`、`pov`、`h`、`t` 或替换不同操作请求上下文；
 * - 仅当 `scopeReadContext` 缺席时透传 `callerReadContext`，或当 `callerReadContext`
 *   对同一操作构成严格单调收窄时采纳收窄视图（`allowAdult` 严格逻辑与）。
 */
export function resolveAuthoritativeReadContext(
  scopeReadContext: ToolContext['readContext'],
  callerReadContext: ToolContext['readContext'],
): ToolContext['readContext'] {
  if (scopeReadContext === undefined) return callerReadContext;
  if (callerReadContext === undefined || callerReadContext === scopeReadContext) {
    return scopeReadContext;
  }
  const scopeAllowAdult = (scopeReadContext as ReadContextWithAdultFlag).allowAdult === true;
  const callerAllowAdultRaw = (callerReadContext as ReadContextWithAdultFlag).allowAdult;
  if (!scopeAllowAdult && callerAllowAdultRaw === true) {
    return scopeReadContext;
  }
  const sameOperationIdentity =
    typeof scopeReadContext.workId === 'string' &&
    typeof callerReadContext.workId === 'string' &&
    typeof scopeReadContext.projectPath === 'string' &&
    typeof callerReadContext.projectPath === 'string' &&
    typeof scopeReadContext.originalRequestId === 'string' &&
    typeof callerReadContext.originalRequestId === 'string' &&
    scopeReadContext.originalRequestId === callerReadContext.originalRequestId &&
    typeof scopeReadContext.presentationOrder?.witnessSha256 === 'string' &&
    typeof callerReadContext.presentationOrder?.witnessSha256 === 'string' &&
    scopeReadContext.h !== undefined &&
    callerReadContext.h !== undefined &&
    scopeReadContext.pov !== undefined &&
    callerReadContext.pov !== undefined &&
    scopeReadContext.t !== undefined &&
    callerReadContext.t !== undefined;
  if (sameOperationIdentity) {
    const checkTarget =
      callerReadContext.pov.kind === 'unavailable' && scopeReadContext.pov.kind !== 'unavailable'
        ? ({ ...callerReadContext, pov: scopeReadContext.pov } as NativeReadContext)
        : callerReadContext;
    if (narrowReadContext(scopeReadContext, checkTarget).ok) {
      const hasAdultFlag =
        'allowAdult' in (scopeReadContext as Record<string, unknown>) ||
        'allowAdult' in (callerReadContext as Record<string, unknown>);
      if (!hasAdultFlag) return callerReadContext;
      const effectiveAllowAdult = scopeAllowAdult && callerAllowAdultRaw === true;
      if ((callerReadContext as ReadContextWithAdultFlag).allowAdult === effectiveAllowAdult) {
        return callerReadContext;
      }
      return Object.freeze({
        ...callerReadContext,
        allowAdult: effectiveAllowAdult,
      }) as NativeReadContext;
    }
  }
  return scopeReadContext;
}

/**
 * Read-only tools whose `readContext` / `nativeTurnReference` must inherit from
 * the active `chapterOperation` scope (monotonic narrowing only).
 */
const CHAIN_READ_ONLY_CONTEXT_TOOLS: ReadonlySet<string> = new Set([
  'query_story',
  'query_relations',
  'query_world_state',
  'query_world_slice',
  'query_cognition',
  'query_cognition_graph',
  'build_world_snapshot',
  'query_chapter_summary',
  'query_mentions',
  'query_promise',
  'query_arc',
  'find_world_refs',
  'catalog_entries',
  'get_entry',
  'diagnose_impacts',
  'query_world_tables',
  'outline_read',
  'scene_graph_read',
  'emotion_curve_read',
  'growth_curve_read',
  'pacing_curve_read',
  'feedback_ledger_read',
  'info_release_map_read',
  'memory_query',
  'chapter_archive_read',
  'chapter_read',
  'review_episode_batch',
  'world_sim_read',
  'card_schema_read',
  'list_stale_fields',
  'atlas_capabilities',
  'atlas_read',
  'atlas_scene_readback',
  'atlas_route',
  'atlas_check',
  'material_library_read',
]);

/** 链车道入口：调用方已完成宿主授权（toolIds 只读集 / 链阶段 grant），此处管检疫 + 审计 + durable。 */
export async function executeChainToolCall(input: {
  tool: ToolDefinition;
  toolId: string;
  params: unknown;
  ctx: ToolContext;
  grant?: { workflowId: string; stage: string };
}): Promise<ToolResult> {
  const chapterOperation =
    input.ctx.nativeOccurrence === undefined ? currentNativeChapterOperation() : undefined;
  if (
    chapterOperation?.projectPath === input.ctx.projectPath &&
    CHAIN_READ_ONLY_CONTEXT_TOOLS.has(input.toolId)
  ) {
    const scope = chapterOperation.readToolContext();
    const resolvedReadContext = resolveAuthoritativeReadContext(
      scope.readContext,
      input.ctx.readContext,
    );
    const hasDelegatedLive = isDelegatedLiveFacadeContext(input.ctx);
    const resolvedTurnRef = hasDelegatedLive
      ? (input.ctx.nativeTurnReference ?? scope.nativeTurnReference)
      : (scope.nativeTurnReference ?? input.ctx.nativeTurnReference);
    const resolvedSessionId = hasDelegatedLive
      ? input.ctx.sessionId
      : (scope.sessionId ?? input.ctx.sessionId);
    input = {
      ...input,
      ctx: {
        ...input.ctx,
        ...scope,
        sessionId: resolvedSessionId,
        ...(resolvedReadContext !== undefined ? { readContext: resolvedReadContext } : {}),
        ...(resolvedTurnRef !== undefined ? { nativeTurnReference: resolvedTurnRef } : {}),
        abort: AbortSignal.any([scope.abort, input.ctx.abort]),
      },
    };
  }
  // diagnose_impacts is the only in-process agent tool here; shell-backed proxies resolve in toolExecution.ts.
  if (
    input.toolId === 'diagnose_impacts' &&
    !input.ctx.readContext &&
    input.ctx.nativeTurnReference &&
    input.ctx.skillExecutor?.resolveNativeReadContext
  ) {
    const resolved = await input.ctx.skillExecutor.resolveNativeReadContext(
      input.ctx.sessionId,
      input.ctx.nativeTurnReference,
      undefined,
    );
    input.ctx.abort?.throwIfAborted?.();
    if (resolved?.status === 'qualified') {
      input = {
        ...input,
        ctx: { ...input.ctx, readContext: resolved.context },
      };
    }
  }
  const runNativeTool =
    input.ctx.nativeOperationTool ??
    (chapterOperation?.projectPath === input.ctx.projectPath
      ? chapterOperation.runTool.bind(chapterOperation)
      : undefined);
  if (
    input.ctx.nativeOccurrence === undefined &&
    runNativeTool &&
    [
      'write_world_events',
      'amend_world_state',
      'chapter_write',
      'story_sync_apply',
      'promise_ledger_update',
      'arc_ledger_update',
      'info_release_map_update',
      'emotion_curve_update',
      'record_episode_mentions',
      'relationship_graph_apply',
    ].includes(input.toolId)
  ) {
    if (input.toolId === 'record_episode_mentions') {
      if (!chapterOperation) throw new Error('native-mention-current-chain-required');
      const owner = chapterOperation.derivativeToolContext();
      input = {
        ...input,
        ctx: { ...input.ctx, ...owner, abort: AbortSignal.any([owner.abort, input.ctx.abort]) },
      };
    } else if (
      input.toolId === 'relationship_graph_apply' &&
      chapterOperation?.projectPath === input.ctx.projectPath
    ) {
      const owner = chapterOperation.derivativeToolContext();
      input = {
        ...input,
        ctx: { ...input.ctx, ...owner, abort: AbortSignal.any([owner.abort, input.ctx.abort]) },
      };
    }
    return runNativeTool({ toolId: input.toolId, params: input.params }, (nativeOccurrence) =>
      executeChainToolCall({ ...input, ctx: { ...input.ctx, nativeOccurrence } }),
    );
  }
  const quarantineError = manifestQuarantineError(input.toolId);
  if (quarantineError) {
    logger.warn(
      { tool: input.toolId, sessionId: input.ctx.sessionId },
      'gateway manifest quarantine: chain tool call blocked',
    );
    throw new Error(quarantineError);
  }
  const chainScopeError = externalToolScopeError(input.toolId, input.ctx.projectPath);
  if (chainScopeError) {
    logger.warn(
      { tool: input.toolId, sessionId: input.ctx.sessionId, projectPath: input.ctx.projectPath },
      'gateway external tool scope gate: chain tool call denied',
    );
    throw new Error(chainScopeError);
  }
  // A1/A8 + B7/F09：occurrence 身份先行 → 外部确认门（绑定本次 invocation；链车道
  // 参数由调用方预强制——tier 面归调用方合同）。链预授权不含确认语义（B07），宿主
  // 确认决定仍必需；未装决定缝 = fail-closed 拒。
  // The native wrapper has already prepared this exact occurrence. Reuse it;
  // a second lane identity cannot supply or replace its source/authority facts.
  const occurrenceKey =
    input.ctx.nativeOccurrence?.occurrenceKey ?? laneOccurrenceKey('chain', input.ctx);
  const gate = await runExternalConfirmationGate({
    toolId: input.toolId,
    origin: 'workflow-node',
    ctx: input.ctx,
    params: input.params,
    occurrenceKey,
    ...(input.grant ? { grant: input.grant } : {}),
  });
  if (gate.result) return gate.result; // occurrence 复用/冲突（error-as-data，不执行 handler）
  if (gate.denied) {
    logger.warn(
      { tool: input.toolId, sessionId: input.ctx.sessionId, projectPath: input.ctx.projectPath },
      'gateway external tool confirmation gate: chain tool call denied',
    );
    throw new Error(gate.denied);
  }
  return executeGrantedTool({
    tool: input.tool,
    toolId: input.toolId,
    params: input.params,
    ctx: input.ctx,
    origin: 'workflow-node',
    occurrenceKey,
    ...(input.grant ? { grant: input.grant } : {}),
    ...((gate.begunInvocationId ?? input.ctx.nativeOccurrence?.occurrenceKey) === undefined
      ? {}
      : { begunInvocationId: gate.begunInvocationId ?? input.ctx.nativeOccurrence!.occurrenceKey }),
  });
}
