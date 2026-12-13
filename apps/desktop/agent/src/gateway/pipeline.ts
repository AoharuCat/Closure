import { randomUUID } from 'node:crypto';
import {
  isAntigravityAcpModelRef,
  taskModelSlotSchema,
  type TaskModelSlot,
} from '@closure/shared-contracts';
import { invalidateKaoguCoverageCache } from '../runtime/researchRecommendation';
import { resolveTaskModel, resolveTaskModelForAgent } from '../runtime/taskModelRouting';
import {
  FIRST_QUESTION_WRITE_BLOCK_MESSAGE,
  PENDING_QUESTION_WRITE_BLOCK_MESSAGE,
  assertToolAllowed,
  normalizeWorkbenchWriteParameters,
  methodologyRouteBlockMessage,
  shouldBlockWriteBeforeFirstAnswer,
  shouldBlockWriteForMethodologyRoute,
  shouldBlockWriteForPendingQuestion,
} from '../runtime/toolPolicy';
import { logger } from '../logger';
import {
  TOOL_RESULT_HARD_MAX_UTF8_BYTES,
  capToolResultOutputUtf8Bytes,
} from '../runtime/toolResultBudget';
import { parseToolCallArguments } from './arguments';
import { executeGrantedTool, runExternalConfirmationGate } from './dispatch';
import { manifestQuarantineError, externalToolScopeError } from './manifests';
import type { DispatchedToolMessage, ExecuteModelToolCallInput } from './types';

export type ExecuteModelToolCallOptions = ExecuteModelToolCallInput & {
  /** Explicit ACP byte-budget override; defaults to auto-detecting active `antigravity-cli` slot. */
  acpByteBudget?: boolean;
  /** Optional explicit hard UTF-8 byte cap for model-facing tool outputs. */
  maxToolResultUtf8Bytes?: number;
};

function resolveActiveToolResultCapBytes(input: ExecuteModelToolCallOptions): number | undefined {
  if (
    typeof input.maxToolResultUtf8Bytes === 'number' &&
    Number.isFinite(input.maxToolResultUtf8Bytes) &&
    input.maxToolResultUtf8Bytes > 0
  ) {
    return Math.floor(input.maxToolResultUtf8Bytes);
  }
  if (input.acpByteBudget === false) return undefined;
  if (input.acpByteBudget === true) return TOOL_RESULT_HARD_MAX_UTF8_BYTES;
  const workflowSlot = input.workflowId
    ? (resolveTaskModelForAgent(input.workflowId) ??
      (taskModelSlotSchema.safeParse(input.workflowId).success
        ? resolveTaskModel(input.workflowId as TaskModelSlot)
        : undefined))
    : undefined;
  const slot =
    workflowSlot ??
    (input.sessionRole === 'child'
      ? (resolveTaskModel('dispatch') ?? resolveTaskModel('dialogue'))
      : resolveTaskModel('dialogue'));
  return isAntigravityAcpModelRef(slot) ? TOOL_RESULT_HARD_MAX_UTF8_BYTES : undefined;
}

function capOutputIfBounded(
  output: string,
  capBytes: number | undefined,
  logCtx?: { tool: string; sessionId: string },
): string {
  if (capBytes === undefined) return output;
  const capped = capToolResultOutputUtf8Bytes(output, capBytes);
  if (capped.truncated && logCtx) {
    logger.warn(
      {
        tool: logCtx.tool,
        sessionId: logCtx.sessionId,
        originalBytes: capped.originalBytes,
        finalBytes: capped.finalBytes,
      },
      'gateway toolResult truncated to ACP hard UTF-8 byte cap',
    );
  }
  return capped.output;
}

/**
 * MR-1 AC-01：模型起源工具调用的唯一派发管线（自 runLoop 派发段原样收拢——
 * 语义字节级保持：门序 A→C→B→assertToolAllowed→find→parse→tier→selfReview→execute）。
 * runLoop 的 Promise.all 批执行、结果入栈、activeSkill 传播、terminal 聚合、abort
 * 配对仍留 loop（turn 语义，非工具门语义）。
 *
 * MR-1 AC-02 增量：find 成功后 manifest 检疫门（compat/enforce 档；legacy 恒放行）。
 */
export async function executeModelToolCall(
  input: ExecuteModelToolCallOptions,
): Promise<DispatchedToolMessage> {
  const {
    call,
    ctx,
    visibleTools,
    sessionMode,
    activeSkill,
    methodology,
    sessionId,
    sourceMessageId,
    callIndex,
  } = input;
  const toolOutputCapBytes = resolveActiveToolResultCapBytes(input);

  if (
    shouldBlockWriteForPendingQuestion({
      toolName: call.name,
      hasPendingQuestion: methodology.pendingQuestionAtDispatch || methodology.batchHasAskAuthor,
      historyHasUnansweredAskAuthor: methodology.historyHasUnansweredAskAuthor,
      activeSkillKind: activeSkill.kind,
      underlyingMethodologyKind: activeSkill.underlyingMethodologyKind,
    })
  ) {
    logger.info(
      { tool: call.name, sessionId },
      'methodology write gate (Rule A): pending question, write call intercepted',
    );
    return {
      id: randomUUID(),
      role: 'tool' as const,
      content: PENDING_QUESTION_WRITE_BLOCK_MESSAGE,
      toolResults: [
        { toolCallId: call.id, toolName: call.name, output: PENDING_QUESTION_WRITE_BLOCK_MESSAGE },
      ],
      createdAt: Date.now(),
    };
  }
  // ── R8 时序闸（规则 C）：一问都没答过 → 写类拒（先问后写——跳步产物从源头不存在）。
  // 序在 A 之后：pending 场景 A 的「等作者作答」文案更精确，零提问场景本闸指路 ask_author。
  // 序在 B 之前：提问回路未开始时「先提问」比「用哪个路由工具」更靠前的失败。
  if (
    shouldBlockWriteBeforeFirstAnswer({
      toolName: call.name,
      activeSkillKind: activeSkill.kind,
      activeSkillProduces: activeSkill.produces,
      underlyingMethodologyKind: activeSkill.underlyingMethodologyKind,
      underlyingMethodologyProduces: activeSkill.underlyingMethodologyProduces,
      answeredAskAuthorCount: methodology.answeredAskAuthorCount,
    })
  ) {
    logger.info(
      { tool: call.name, sessionId },
      'methodology write gate (Rule C): no answered question yet, write call intercepted',
    );
    return {
      id: randomUUID(),
      role: 'tool' as const,
      content: FIRST_QUESTION_WRITE_BLOCK_MESSAGE,
      toolResults: [
        { toolCallId: call.id, toolName: call.name, output: FIRST_QUESTION_WRITE_BLOCK_MESSAGE },
      ],
      createdAt: Date.now(),
    };
  }
  if (
    shouldBlockWriteForMethodologyRoute({
      toolName: call.name,
      activeSkillKind: activeSkill.kind,
      activeSkillProduces: activeSkill.produces,
      underlyingMethodologyKind: activeSkill.underlyingMethodologyKind,
      underlyingMethodologyProduces: activeSkill.underlyingMethodologyProduces,
      activeSkillAllowedTools: activeSkill.allowedTools,
    })
  ) {
    const effectiveProduces =
      activeSkill.kind === 'methodology'
        ? (activeSkill.produces ?? '')
        : (activeSkill.underlyingMethodologyProduces ?? activeSkill.produces ?? '');
    const routeBlockMessage = methodologyRouteBlockMessage(call.name, effectiveProduces);
    logger.info(
      { tool: call.name, sessionId },
      'methodology write gate (Rule B): produces route miss, write call intercepted',
    );
    return {
      id: randomUUID(),
      role: 'tool' as const,
      content: routeBlockMessage,
      toolResults: [{ toolCallId: call.id, toolName: call.name, output: routeBlockMessage }],
      createdAt: Date.now(),
    };
  }
  try {
    assertToolAllowed({
      toolName: call.name,
      sessionMode,
      activeSkillAllowedTools: activeSkill.allowedTools,
      activeSkillPermission: activeSkill.permission,
      activeSkillKind: activeSkill.kind,
      ...(input.sessionRole !== undefined ? { sessionRole: input.sessionRole } : {}),
      ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const bounded = capOutputIfBounded(`Error: ${errMsg}`, toolOutputCapBytes);
    return {
      id: randomUUID(),
      role: 'tool' as const,
      content: bounded,
      toolResults: [{ toolCallId: call.id, toolName: call.name, output: bounded }],
      createdAt: Date.now(),
    };
  }

  const tool = visibleTools.find((t) => t.id === call.name);
  if (!tool) {
    return {
      id: randomUUID(),
      role: 'tool' as const,
      content: `Error: tool "${call.name}" not found`,
      toolResults: [
        {
          toolCallId: call.id,
          toolName: call.name,
          output: `Error: tool "${call.name}" not found`,
        },
      ],
      createdAt: Date.now(),
    };
  }
  const quarantineError = manifestQuarantineError(call.name);
  if (quarantineError) {
    logger.warn(
      { tool: call.name, sessionId },
      'gateway manifest quarantine: unknown tool blocked',
    );
    const bounded = capOutputIfBounded(quarantineError, toolOutputCapBytes);
    return {
      id: randomUUID(),
      role: 'tool' as const,
      content: bounded,
      toolResults: [{ toolCallId: call.id, toolName: call.name, output: bounded }],
      createdAt: Date.now(),
    };
  }

  // MR-1 AC-02 follow-up：外部 manifest scope 门——已登记外部件的登记 binding 必须匹配
  // 当前宿主项目 scope（跨项目拒 / 不可证 fail-closed 拒）。Error: 前缀（配置缺口响亮可见）。
  // legacy 档 / builtin / 未登记 → null（零新检查）。
  const scopeError = externalToolScopeError(call.name, ctx.projectPath);
  if (scopeError) {
    logger.warn(
      { tool: call.name, sessionId, projectPath: ctx.projectPath },
      'gateway external tool scope gate: denied',
    );
    const bounded = capOutputIfBounded(scopeError, toolOutputCapBytes);
    return {
      id: randomUUID(),
      role: 'tool' as const,
      content: bounded,
      toolResults: [{ toolCallId: call.id, toolName: call.name, output: bounded }],
      createdAt: Date.now(),
    };
  }

  // MR-1 check 第三轮补 + B7/F09 修复轮：外部 manifest 确认门移至 parse/tier 之后
  //（绑定 canonical effective args 的 invocation 确认必须先有最终有效参数与 occurrence
  // 身份——未绑定批准字串不得授权）；门体统一在 runExternalConfirmationGate：
  // always/host-grant 件在任何效果前必须有绑定宿主确认决定（未装决定缝 = fail-closed
  // 真实「未开始」拒，绝不缺省放行）。等待确认期间无 intent/无 claim。legacy 档 /
  // legacy-contextual 件 → 零行为变化。

  try {
    let params: any;
    try {
      params = JSON.parse(call.arguments);
    } catch {
      // 某些 provider（如 DashScope/Qwen）偶尔返回畸形 arguments，
      // 例如 "{}{"name":"story",...}" — 尝试提取最后一个有效 JSON 对象
      //（#32B 起与 kind 盖章点共用同一容错 parse，不二次实现）。
      params = parseToolCallArguments(call.arguments);
      // 修正存储的 arguments，防止畸形字符串进入会话历史导致后续 JSON.parse 报错
      call.arguments = JSON.stringify(params);
    }
    // 兼容某些 provider 将参数作为 JSON 字符串嵌套传入的情况
    if (typeof params === 'string') {
      try {
        params = JSON.parse(params);
      } catch {
        /* 保持原样 */
      }
    }
    // Parameters describe a direct effect; only the host's current execution scope authorizes it.
    // A native producer hashes the actual original call. Preserve those bytes;
    // the trusted shell effect boundary applies its own current-authority flag.
    if (ctx.nativeOccurrence === undefined)
      params = normalizeWorkbenchWriteParameters(
        call.name,
        params,
        sessionMode,
        activeSkill.permission,
      );
    // A1（MR-1 残余修复）：模型车道 occurrence 身份 = 宿主**源消息**身份 + 批内 call 序
    //（loop 预分配、随 assistant 消息落盘的 sourceMessageId + callIndex）。provider
    // callId 仅会话内唯一且可合法重复（transcript 语义）——不再是身份源：
    //   - 同源消息重投递（重放/恢复）→ 同 key → 宿主复用同一 invocation / 已结算结果；
    //   - 不同 assistant 消息带同 provider callId（同参或变参）→ 不同 key = 各自执行
    //     一次的新合法操作；
    //   - 同 key 下 args/revision 不相容 → typed conflict（宿主判，handler 不执行）。
    // CR-64（终检复评 Edge）：model 车道身份输入 fail-closed——空 sourceMessageId / 非法
    // callIndex 会让不同源消息撞同一 occurrence key（stale 重放或假冲突）。生产 caller
    //（loop）供持久化 assistantId + 批内 call 序；异常输入即编程错误，拒而非撞键。
    if (
      typeof sourceMessageId !== 'string' ||
      sourceMessageId === '' ||
      !Number.isInteger(callIndex) ||
      callIndex < 0
    ) {
      throw new Error(
        `invalid model-lane occurrence identity: sourceMessageId=${JSON.stringify(sourceMessageId)} callIndex=${JSON.stringify(callIndex)} (persisted source-message id + batch call index required)`,
      );
    }
    const occurrenceKey =
      ctx.nativeOccurrence?.occurrenceKey ??
      `model:${sessionId !== '' ? sessionId : `proj:${ctx.projectPath ?? 'no-project'}`}:msg:${sourceMessageId}:call:${callIndex}`;
    // B7/F09：外部确认门（occurrence 绑定；builtin / 无确认要求件零开销直过）。
    const gate = await runExternalConfirmationGate({
      toolId: call.name,
      origin: 'model',
      ctx,
      params,
      occurrenceKey,
    });
    if (gate.result) {
      // Exact committed durable replay (cli-bridge-runtime.md §32): never mutate committed output.
      return {
        id: randomUUID(),
        role: 'tool' as const,
        content: gate.result.output,
        toolResults: [
          {
            toolCallId: call.id,
            toolName: call.name,
            output: gate.result.output,
            metadata: gate.result.metadata,
            ...(gate.result.modelImages === undefined
              ? {}
              : { modelImages: gate.result.modelImages }),
          },
        ],
        createdAt: Date.now(),
      };
    }
    if (gate.denied) {
      logger.warn(
        { tool: call.name, sessionId, projectPath: ctx.projectPath },
        'gateway external tool confirmation gate: denied',
      );
      const boundedDenied = capOutputIfBounded(gate.denied, toolOutputCapBytes, {
        tool: call.name,
        sessionId,
      });
      return {
        id: randomUUID(),
        role: 'tool' as const,
        content: boundedDenied,
        toolResults: [{ toolCallId: call.id, toolName: call.name, output: boundedDenied }],
        createdAt: Date.now(),
      };
    }
    const toolResult = await executeGrantedTool({
      tool,
      toolId: call.name,
      params,
      ctx,
      origin: 'model',
      occurrenceKey,
      ...(gate.begunInvocationId !== undefined
        ? { begunInvocationId: gate.begunInvocationId }
        : {}),
    });
    if (
      call.name === 'save_craft_doc' &&
      typeof params?.craft_type === 'string' &&
      params.craft_type.trim() === 'kaogu' &&
      (toolResult.metadata as { ok?: unknown } | undefined)?.ok === true
    ) {
      invalidateKaoguCoverageCache();
    }
    const boundedOutput = capOutputIfBounded(toolResult.output, toolOutputCapBytes, {
      tool: call.name,
      sessionId,
    });
    return {
      id: randomUUID(),
      role: 'tool' as const,
      content: boundedOutput,
      toolResults: [
        {
          toolCallId: call.id,
          toolName: call.name,
          output: boundedOutput,
          ...(toolResult.modelImages === undefined ? {} : { modelImages: toolResult.modelImages }),
          metadata: toolResult.metadata,
        },
      ],
      createdAt: Date.now(),
      _terminal: toolResult.terminal,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error({ tool: call.name, err: errMsg }, 'tool execution failed');
    const boundedErr = capOutputIfBounded(`Error: ${errMsg}`, toolOutputCapBytes, {
      tool: call.name,
      sessionId,
    });
    return {
      id: randomUUID(),
      role: 'tool' as const,
      content: boundedErr,
      toolResults: [{ toolCallId: call.id, toolName: call.name, output: boundedErr }],
      createdAt: Date.now(),
    };
  }
}
