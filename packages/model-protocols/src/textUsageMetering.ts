import type {
  ResolvedModel,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { randomUUID } from 'node:crypto';
import { classifyGenerationFailure, errorMessage } from './errors';
import { readCliAttemptUsage } from './antigravityCli/driver';
import type { ProtocolCallContext } from './types';
import {
  dispatchGenerationCallRecord,
  truncateForLedger,
  usageToLedgerTokenFields,
} from './usageSink';

/** 计量 wrapper 的 run 钩子：markFirstDelta 在首个 delta 抵达时调（流式 first_delta_ms）。 */
export type UsageMeteringHooks = { markFirstDelta: () => void };

export async function withUsageMetering(
  meta: {
    model: ResolvedModel;
    request: TextGenerationRequest;
    /** 入口归一后的 ctx（withLedgerCallContext 唯一装配）——callId 保证在场，CLI attempt 收集器与之同源。 */
    ctx: ProtocolCallContext;
    stream: boolean;
  },
  run: (hooks: UsageMeteringHooks) => Promise<TextGenerationResponse>,
): Promise<TextGenerationResponse> {
  const startedAt = Date.now();
  let firstDeltaAt: number | undefined;
  const identity = {
    ts: startedAt,
    protocol: meta.model.protocol,
    keyId: meta.model.keyId,
    modelId: meta.model.modelId,
    taskType: meta.request.taskType,
    lane: meta.ctx.lane,
    sessionKey: meta.request.sessionKey,
    // C3.1：callId/sessionId 由入口归一保证（withLedgerCallContext）——最终行与 CLI
    // attempt 收集器行共享同一 call_id。
    callId: meta.ctx.callId,
    sessionId: meta.ctx.sessionId,
    stream: meta.stream,
  };
  try {
    const response = await run({
      markFirstDelta: () => {
        if (firstDeltaAt === undefined) firstDeltaAt = Date.now();
      },
    });
    dispatchGenerationCallRecord({
      ...identity,
      success: true,
      // usage 单源映射（CR-18：缺席计数器 ABSENT ≠0，total 缺席不合成）。
      ...usageToLedgerTokenFields(response.usage),
      latencyMs: Date.now() - startedAt,
      firstDeltaMs: firstDeltaAt !== undefined ? firstDeltaAt - startedAt : undefined,
    });
    return response;
  } catch (err) {
    // 分类单源 = 子2 classifyGenerationFailure（errors.ts）——失败行 error_kind 与回退
    // 环 trace.reason 同一判据（行级可对账）。原样重抛：溢出标记/abort/中断语义全保。
    const classified = classifyGenerationFailure(err);
    // C3.1 M1（CR-18 v2「未知才 ABSENT」）：CLI 空 SUCCESS 错误对象旁挂的 attempt usage
    // （driver tagCliEmptySuccess 同点挂）在场则如实落列——失败行不再恒无计量；无旁挂时
    // token 位保持 ABSENT（原形态零变化）。
    const attemptUsage = readCliAttemptUsage(err);
    dispatchGenerationCallRecord({
      ...identity,
      success: false,
      errorKind: classified.kind,
      errorMessage: truncateForLedger(errorMessage(err)),
      ...(attemptUsage !== undefined ? usageToLedgerTokenFields(attemptUsage) : {}),
      latencyMs: Date.now() - startedAt,
      firstDeltaMs: firstDeltaAt !== undefined ? firstDeltaAt - startedAt : undefined,
    });
    throw err;
  }
}

/**
 * C3.1：sessionId 归一单源（CR-7 复核）：trim 后判空——'' 与 whitespace-only 同归
 * ABSENT（空白垃圾落列 = DB 非 NULL 脏值，违两态纪律）；有效值落 trim 后形态
 * （终端列不存首尾空白）。wire（agent 缝 as any 直调豁免 zod parse）与 ctx 两通道
 * 同防线（schema transform 兜不到直调缝）。
 */
function normalizeLedgerSessionId(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * C3.1：入口级 ctx 归一（generateText / generateTextStream 两入口唯一装配点）。
 * callId 缺省自生成——每入口调用恰一次，wrapper 最终行与 CLI attempt 收集器行共享同一
 * id；sessionId 从 wire request 归一（normalizeLedgerSessionId：'' / whitespace-only
 * 防线兜底）。无可补字段时返回原引用（既有调用方零分配快径）。
 */
export function withLedgerCallContext(
  ctx: ProtocolCallContext | undefined,
  request: TextGenerationRequest,
): ProtocolCallContext {
  const wireSessionId = normalizeLedgerSessionId(request.sessionId);
  const ctxSessionId = normalizeLedgerSessionId(ctx?.sessionId);
  const needsRebuild =
    ctx?.callId === undefined ||
    (ctxSessionId === undefined && wireSessionId !== undefined) ||
    ctx?.sessionId !== ctxSessionId;
  if (!needsRebuild && ctx !== undefined) return ctx;
  return {
    ...ctx,
    callId: ctx?.callId ?? randomUUID(),
    sessionId: ctxSessionId ?? wireSessionId,
  };
}
