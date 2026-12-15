import { UNIFIED_RETRIEVAL_TOOL_IDS, type NativeReadContext } from '@closure/shared-contracts';
import { getSessionTrackScope } from '../agent/session';
import type { ToolContext, ToolResult } from '../types';

const UNIFIED_FACADE_ID_SET: ReadonlySet<string> = new Set<string>(UNIFIED_RETRIEVAL_TOOL_IDS);
const PROTOTYPE_POLLUTION_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

interface LiveToolContextBrand {
  readonly toolName: string;
  readonly sessionId: string;
}

/**
 * Unforgeable host-side brand attached exclusively by `nativeDialogueBridge.ts` when dispatching
 * a live model-issued tool call. External callers and spoofed plain objects cannot fabricate it.
 */
const liveToolContextBrands = new WeakMap<ToolContext, LiveToolContextBrand>();

/**
 * Unforgeable delegation brand attached exclusively by `buildEffectiveFacadeContext` so
 * `executeChainToolCall` can preserve a verified live facade's `sessionId` and
 * `nativeTurnReference` without accepting a spoofable boolean parameter or forwarding a
 * mismatched `nativeOccurrence` into `dispatch.ts`.
 */
const delegatedLiveFacadeContexts = new WeakSet<ToolContext>();

export function brandLiveNativeToolContext(
  ctx: ToolContext,
  brand: LiveToolContextBrand,
): ToolContext {
  liveToolContextBrands.set(ctx, brand);
  return ctx;
}

export function isDelegatedLiveFacadeContext(ctx: ToolContext): boolean {
  return delegatedLiveFacadeContexts.has(ctx);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVerifiedLiveFacadeContext(ctx: ToolContext): boolean {
  if (ctx.nativeOccurrence !== undefined) {
    return UNIFIED_FACADE_ID_SET.has(ctx.nativeOccurrence.toolId);
  }
  const brand = liveToolContextBrands.get(ctx);
  if (!brand || !UNIFIED_FACADE_ID_SET.has(brand.toolName)) return false;
  if (ctx.sessionId !== brand.sessionId) return false;
  const occ = ctx.nativeTurnReference?.toolOccurrence;
  return occ?.kind === 'live-tool' && occ.toolName === brand.toolName;
}

type ReadToolScope = Pick<
  ToolContext,
  'sessionId' | 'projectPath' | 'abort' | 'readContext' | 'nativeTurnReference'
> &
  Partial<ToolContext>;

function wouldWidenTrackScope(childSessionId: string, opScope: ReadToolScope | undefined): boolean {
  if (!opScope) return false;
  const childTrack = getSessionTrackScope(childSessionId);
  if (childTrack !== 'adult') return false;
  const opAllowAdult = (opScope.readContext as { allowAdult?: boolean } | undefined)?.allowAdult;
  if (opAllowAdult === false) return true;
  if (opScope.readContext !== undefined && opAllowAdult !== true) return true;
  if (opScope.sessionId && getSessionTrackScope(opScope.sessionId) === 'public') return true;
  return false;
}

export function buildEffectiveFacadeContext(
  ctx: ToolContext,
  opScope: ReadToolScope | undefined,
  resolveReadContext: (
    scopeReadContext: NativeReadContext | undefined,
    callerReadContext: NativeReadContext | undefined,
  ) => NativeReadContext | undefined,
): ToolContext {
  const { nativeOccurrence: _omitNativeOccurrence, ...restCtx } = ctx;
  void _omitNativeOccurrence;

  const resolvedReadContext = resolveReadContext(opScope?.readContext, ctx.readContext);
  const verifiedLive = isVerifiedLiveFacadeContext(ctx);
  const hasNonEmptySessionId = typeof ctx.sessionId === 'string' && ctx.sessionId.trim().length > 0;
  const canPreserveChildSession =
    verifiedLive && hasNonEmptySessionId && !wouldWidenTrackScope(ctx.sessionId, opScope);

  const resolvedSessionId = canPreserveChildSession
    ? ctx.sessionId
    : (opScope?.sessionId ?? ctx.sessionId);
  const resolvedTurnRef = canPreserveChildSession
    ? (ctx.nativeTurnReference ?? opScope?.nativeTurnReference)
    : (opScope?.nativeTurnReference ?? ctx.nativeTurnReference);

  const effectiveCtx: ToolContext = {
    ...restCtx,
    ...(opScope ?? {}),
    sessionId: resolvedSessionId,
    ...(resolvedReadContext !== undefined ? { readContext: resolvedReadContext } : {}),
    ...(resolvedTurnRef !== undefined ? { nativeTurnReference: resolvedTurnRef } : {}),
    abort: opScope ? AbortSignal.any([opScope.abort, ctx.abort]) : ctx.abort,
  };
  if (canPreserveChildSession) {
    delegatedLiveFacadeContexts.add(effectiveCtx);
  }
  return effectiveCtx;
}

/**
 * Ensures read-only `read_chapters` failure results under an active `nativeOccurrence` carry
 * `nativeLeafDisposition: { status: 'failed-no-effect' }` so `nativeOperationTool` never settles
 * a failed/validation-rejected read as permanent `'unknown'`.
 */
export function attachNativeReadFailureDisposition(
  result: ToolResult,
  ctx: ToolContext,
): ToolResult {
  if (ctx.nativeOccurrence === undefined) return result;
  const isFailure = result.metadata?.ok === false || result.output.startsWith('Error:');
  if (!isFailure) return result;
  if (result.metadata?.nativeLeafDisposition !== undefined) return result;
  return {
    ...result,
    metadata: {
      ...(result.metadata ?? {}),
      nativeLeafDisposition: { status: 'failed-no-effect' as const },
    },
  };
}

/**
 * Strips reserved / prototype-polluting keys from `inspect_plot(mode="scene_graph")` passthrough
 * `extra` params and validates the explicit top-level `planPreview` payload.
 */
export function sanitizePlotSceneGraphExtra(
  extra: Readonly<Record<string, unknown>>,
  options: { readonly useAuthorPlans: boolean; readonly planPreview?: unknown },
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key) || key === 'authorPlans' || key === 'planPreview') {
      continue;
    }
    sanitized[key] = value;
  }
  if (
    !options.useAuthorPlans &&
    isPlainRecord(options.planPreview) &&
    isPlainRecord(options.planPreview.expectedSource) &&
    isPlainRecord(options.planPreview.operation)
  ) {
    sanitized.planPreview = options.planPreview;
  }
  return sanitized;
}
