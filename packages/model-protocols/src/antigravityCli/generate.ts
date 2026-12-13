import type {
  ResolvedModel,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { ProtocolCapabilityError } from '../errors';
import type { GenerationDelta, ProtocolCallContext } from '../types';
import { withLedgerCallContext, withUsageMetering } from '../textUsageMetering';
import {
  dispatchGenerationCallRecord,
  truncateForLedger,
  usageToLedgerTokenFields,
  type AttemptMeteringRecord,
} from '../usageSink';
import { antigravityCliGenerateText } from './driver';

async function runCliWithAttemptLedger(
  model: ResolvedModel,
  request: TextGenerationRequest,
  ledgerCtx: ProtocolCallContext,
  /** 入口实际形态（CR-1 复核：generateText=false / generateTextStreamInner CLI 分支=true）——attempt 行如实落列，不恒标非流。 */
  stream: boolean,
  runDriver: (collectorCtx: ProtocolCallContext) => Promise<TextGenerationResponse>,
): Promise<TextGenerationResponse> {
  const collected: AttemptMeteringRecord[] = [];
  const collectorCtx: ProtocolCallContext = {
    ...ledgerCtx,
    // 本缝是 CLI entry↔driver 的内部约定（网关/业务调用方不传 onMeteringAttempt——
    // types.ts ctx 注释），此处覆写安全。
    onMeteringAttempt: (rec) => {
      collected.push(rec);
    },
  };
  try {
    return await runDriver(collectorCtx);
  } finally {
    for (const rec of collected) {
      dispatchGenerationCallRecord({
        ts: Date.now(),
        protocol: model.protocol,
        keyId: model.keyId,
        modelId: model.modelId,
        taskType: request.taskType,
        lane: ledgerCtx.lane,
        sessionKey: request.sessionKey,
        callId: ledgerCtx.callId,
        sessionId: ledgerCtx.sessionId,
        stream,
        success: rec.success,
        ...(rec.errorKind !== undefined ? { errorKind: rec.errorKind } : {}),
        ...(rec.errorMessage !== undefined
          ? { errorMessage: truncateForLedger(rec.errorMessage) }
          : {}),
        ...usageToLedgerTokenFields(rec.usage),
        latencyMs: rec.latencyMs,
      });
    }
  }
}

function assertCliModel(model: ResolvedModel): void {
  if (model.protocol !== 'antigravity-cli') {
    throw new ProtocolCapabilityError(
      'Antigravity CLI generation requires an antigravity-cli model',
    );
  }
}

export async function generateAntigravityCliText(
  model: ResolvedModel,
  request: TextGenerationRequest,
  ctx?: ProtocolCallContext,
): Promise<TextGenerationResponse> {
  assertCliModel(model);
  const ledgerCtx = withLedgerCallContext(ctx, request);
  return withUsageMetering({ model, request, ctx: ledgerCtx, stream: false }, () =>
    runCliWithAttemptLedger(model, request, ledgerCtx, false, (collectorCtx) =>
      antigravityCliGenerateText(model, request, collectorCtx),
    ),
  );
}

export async function generateAntigravityCliTextStream(
  model: ResolvedModel,
  request: TextGenerationRequest,
  ctx: ProtocolCallContext | undefined,
  onDelta: (delta: GenerationDelta) => void,
): Promise<TextGenerationResponse> {
  assertCliModel(model);
  const ledgerCtx = withLedgerCallContext(ctx, request);
  return withUsageMetering({ model, request, ctx: ledgerCtx, stream: true }, ({ markFirstDelta }) =>
    runCliWithAttemptLedger(model, request, ledgerCtx, true, (collectorCtx) =>
      antigravityCliGenerateText(model, request, collectorCtx, (delta) => {
        markFirstDelta();
        onDelta(delta);
      }),
    ),
  );
}
