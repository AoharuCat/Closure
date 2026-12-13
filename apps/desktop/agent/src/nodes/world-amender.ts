import {
  ALL_CORE_READONLY_TOOL_IDS,
  parseAmendmentDecision,
  type AmendmentDecision,
  type AmendmentRequest,
  type WorldPatchAxis,
  type WriteWorldStateRequest,
} from '@closure/shared-contracts';
import { executeChainToolCall } from '../gateway';
import { logger } from '../logger';
import type { SessionPermissionMode } from '../runtime/toolPolicy';
import { registry } from '../tool/registry';
import type { SkillExecutorRef, ToolContext } from '../types';
import { formatCompactPromptKv } from '../utils/compactPromptKv';

export const WORLD_AMENDER_ALLOWED_TOOLS: readonly string[] = [...ALL_CORE_READONLY_TOOL_IDS];

export function resolveWorldAmenderAllowedTools(): string[] {
  return WORLD_AMENDER_ALLOWED_TOOLS.filter((id) => Boolean(registry.get(id)));
}

export interface AmendmentSlice {
  id: string;
  storyTime: number;
  title: string;
}

export interface FocusedWorldAmendmentBridgeInput {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly permissionMode: SessionPermissionMode;
  readonly behaviorMode?: string;
  readonly subjectId: string;
  readonly problemDescription: string;
  readonly chapterId?: string;
  readonly proseText?: string;
  readonly slice?: AmendmentSlice;
  readonly currentState?: Record<string, unknown>;
  readonly targetAxes?: readonly WorldPatchAxis[];
  readonly readContext?: ToolContext['readContext'];
  readonly abort?: AbortSignal;
}

export interface FocusedWorldAmendmentBridgeResult {
  readonly ok: boolean;
  readonly mode: 'committed' | 'preview_only' | 'rejected' | 'denied';
  readonly persisted: boolean;
  readonly title: string;
  readonly output: string;
  readonly chapterId?: string;
  readonly episodeId?: string;
  readonly subjectId: string;
  readonly summary?: string;
  readonly proposalId?: string;
  readonly baseWorldSha256?: string;
  readonly undoToken?: string;
  readonly afterWorldSha256?: string;
  readonly beforeWorldSha256?: string;
  readonly appliedCount?: number;
  readonly affectedSubjectIds?: readonly string[];
  readonly diffs?: readonly unknown[];
  readonly code?: string;
  readonly reason?: string;
  readonly diagnostics?: readonly string[];
}

export type FocusedWorldAmendmentBridge = (
  input: FocusedWorldAmendmentBridgeInput,
) => Promise<FocusedWorldAmendmentBridgeResult>;

let _focusedWorldAmendmentBridge: FocusedWorldAmendmentBridge | undefined;

export function setFocusedWorldAmendmentBridge(
  bridge: FocusedWorldAmendmentBridge | undefined,
): void {
  _focusedWorldAmendmentBridge = bridge;
}

export function getFocusedWorldAmendmentBridge(): FocusedWorldAmendmentBridge | undefined {
  return _focusedWorldAmendmentBridge;
}

export interface AmendWorldStateContext {
  sessionId: string;
  projectPath: string;
  abort?: AbortSignal;
  spawnDepth?: number;
  emitChildEvent?: ToolContext['emitChildEvent'];
  nativeTurnReference?: ToolContext['nativeTurnReference'];
  readContext?: ToolContext['readContext'];
  skillExecutor?: Pick<SkillExecutorRef, 'runAgentWithExplicitSystem'>;
}

export interface AmendWorldStateResult {
  decision: AmendmentDecision | null;
  persisted: boolean;
  persistError?: string;
}

/**
 * Fallback world-amender dispatch when the Shell focusedStateRepairEngine bridge is not wired
 * (e.g. isolated agent-package unit tests). Production Leader calls route through
 * `getFocusedWorldAmendmentBridge()` for in-memory dry-run, CAS commit, and undoToken support.
 */
export async function amendWorldState(
  ctx: AmendWorldStateContext,
  request: AmendmentRequest,
  proseText: string,
  slice: AmendmentSlice,
): Promise<AmendWorldStateResult> {
  if (!ctx.skillExecutor?.runAgentWithExplicitSystem) {
    logger.warn(
      { subjectId: request.subjectId },
      'amendWorldState: runAgentWithExplicitSystem unavailable → graceful skip (no silent accept)',
    );
    return { decision: null, persisted: false };
  }

  const vars: Record<string, string> = {
    amendmentRequest: formatCompactPromptKv(request),
    currentState: formatCompactPromptKv(request.currentState ?? {}),
    proseText,
  };

  let content: string;
  try {
    const result = await ctx.skillExecutor.runAgentWithExplicitSystem(
      ctx.sessionId,
      'world-amender-agent',
      vars,
      {
        ...(ctx.abort ? { abort: ctx.abort } : {}),
        ...(ctx.spawnDepth !== undefined ? { spawnDepth: ctx.spawnDepth } : {}),
        ...(ctx.emitChildEvent ? { emitChildEvent: ctx.emitChildEvent } : {}),
        allowedTools: resolveWorldAmenderAllowedTools(),
      },
    );
    content = result.content;
  } catch (err) {
    logger.warn(
      { subjectId: request.subjectId, err: err instanceof Error ? err.message : String(err) },
      'amendWorldState: world-amender-agent dispatch failed → graceful skip (no silent accept)',
    );
    return { decision: null, persisted: false };
  }

  const decision = parseAmendmentDecision(content);
  if (!decision) {
    logger.warn(
      { subjectId: request.subjectId },
      'amendWorldState: parseAmendmentDecision failed → graceful skip (no silent accept)',
    );
    return { decision: null, persisted: false };
  }

  if (decision.decision === 'reject' || decision.amendmentPatches.length === 0) {
    return { decision, persisted: false };
  }

  const tool = registry.get('amend_world_state');
  if (!tool) {
    logger.warn(
      { subjectId: request.subjectId, sliceId: slice.id },
      'amendWorldState: amend_world_state tool not registered → skip persist (decision accepted but not persisted)',
    );
    return { decision, persisted: false };
  }

  const writeReq: WriteWorldStateRequest = {
    slice: { id: slice.id, storyTime: slice.storyTime, title: slice.title },
    patches: decision.amendmentPatches,
    subjects: [],
  };
  try {
    const res = await executeChainToolCall({
      tool,
      toolId: 'amend_world_state',
      params: writeReq,
      ctx: {
        projectPath: ctx.projectPath,
        sessionId: ctx.sessionId,
        abort: ctx.abort ?? new AbortController().signal,
        ...(ctx.nativeTurnReference !== undefined
          ? { nativeTurnReference: ctx.nativeTurnReference }
          : {}),
        ...(ctx.readContext !== undefined ? { readContext: ctx.readContext } : {}),
      },
      grant: { workflowId: 'chapter-chain', stage: 'world-amend' },
    });
    const meta =
      res?.metadata && typeof res.metadata === 'object'
        ? (res.metadata as Record<string, unknown>)
        : undefined;
    const isErrorFlag = (res as { isError?: unknown } | undefined)?.isError === true;
    if (meta?.ok !== true || isErrorFlag) {
      const errDetail =
        (typeof meta?.error === 'string' && meta.error.trim()) ||
        (typeof meta?.reason === 'string' && meta.reason.trim()) ||
        (typeof res?.output === 'string' && res.output.trim()) ||
        'amend_world_state returned non-ok result';
      logger.warn(
        { subjectId: request.subjectId, sliceId: slice.id, err: errDetail },
        'amendWorldState: amend_world_state reported failure (decision accepted but not persisted)',
      );
      return { decision, persisted: false, persistError: errDetail };
    }
    logger.info(
      {
        subjectId: request.subjectId,
        sliceId: slice.id,
        patchCount: decision.amendmentPatches.length,
      },
      'amendWorldState: amendment persisted (source=amendment forced by handler)',
    );
    return { decision, persisted: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { subjectId: request.subjectId, sliceId: slice.id, err: msg },
      'amendWorldState: amend_world_state persist failed (decision accepted but not persisted)',
    );
    return { decision, persisted: false, persistError: msg };
  }
}
