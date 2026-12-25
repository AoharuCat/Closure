import path from 'node:path';
import type { z } from 'zod';
import type { IpcMainInvokeEvent } from 'electron';
import {
  foldPathForDenyOrKey,
  normalizeChapterIdParam,
  type AuditChapterPovIpcInput,
  type BuildVolumeRetrospectiveIpcInput,
  type ExecuteEntityRenameIpcInput,
  type ExecuteTurnReverseUndoIpcInput,
  type FinalContextSnapshotsClearInput,
  type FinalContextSnapshotsListInput,
  type ForeshadowFooterReminderIpcInput,
  type ForeshadowGanttIpcInput,
  type ListTurnWriteJournalsIpcInput,
  type NextVolumeOpeningContextIpcInput,
  type PreviewEntityRenameIpcInput,
  type StyleDiffRecordInput,
  type StyleProfileGetInput,
  type StyleSampleReviewInput,
  type StyleSamplesListInput,
  type UndoEntityRenameIpcInput,
  type UpsertForeshadowIpcInput,
  type ZeroLlmRecallPreviewIpcInput,
} from '@closure/shared-contracts';
import { getAgentSession, isShowcaseSandboxPath } from '@closure/desktop-agent';
import {
  defineGuardedIpcDomain,
  GUARDED_IPC_SANDBOX_READONLY_ERROR,
  type GuardedIpcDomainOptions,
} from '../security/guardedIpc';
import type { SessionPermissionMode } from '@closure/shell-core/security/securityAndScopeMiddleware';
import {
  createCocreationKernelService,
  extractChapterIdFromRelativePath,
  getSharedCocreationKernelService,
  type CocreationKernelService,
  type CocreationKernelServiceDeps,
  type RunDrawVariantsKernelInput,
  type SelectDrawVariantKernelInput,
} from '../runtime/cocreationKernelService';
import { registerProjectLifecycleTeardownHook } from './projectLifecycle';
import { assertSafePath, assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  auditChapterPovSchema,
  buildVolumeRetroSchema,
  executeEntityRenameSchema,
  executeTurnReverseUndoSchema,
  finalContextClearSchema,
  finalContextListSchema,
  foreshadowFooterSchema,
  foreshadowGanttSchema,
  getVolumeRetroSchema,
  listTurnJournalsSchema,
  nextVolumeOpeningSchema,
  previewEntityRenameSchema,
  runDrawVariantsSchema,
  selectDrawVariantSchema,
  styleDiffRecordSchema,
  styleProfileGetSchema,
  styleSampleReviewSchema,
  styleSamplesListSchema,
  undoEntityRenameSchema,
  updateVolumeRetroNotesSchema,
  upsertForeshadowSchema,
  zeroLlmRecallPreviewSchema,
} from '@closure/creative-domains/runtime/cocreationKernelIpcSchemas';

export type CocreationWriteChannel =
  | 'cocreation:style-diff-record'
  | 'cocreation:style-sample-review'
  | 'cocreation:final-context-snapshots-clear'
  | 'cocreation:foreshadow-upsert'
  | 'cocreation:volume-retrospective-build'
  | 'cocreation:volume-retrospective-update-notes'
  | 'cocreation:draw-variants-run'
  | 'cocreation:draw-variants-select'
  | 'cocreation:entity-rename-execute'
  | 'cocreation:entity-rename-undo'
  | 'cocreation:turn-reverse-undo-execute';

export type CocreationWriteChannelPolicyKind =
  'author-direct-gui' | 'turn-reverse-undo' | 'diagnostic-cache-clear';

export type CocreationPermissionAuditSource =
  | 'author-direct-gui'
  | 'authoritative-session'
  | 'author-turn-undo'
  | 'author-diagnostic-cache-clear'
  | 'custom-resolver'
  | 'denied-forged-permission-mode'
  | 'denied-missing-session'
  | 'denied-session-project-mismatch'
  | 'denied-session-mode';

/**
 * Authoritative permission policy map for all non-read Co-Creation IPC channels:
 * - Category A (`author-direct-gui`, 9ch): trusted main-frame author GUI disk/billing ops when `sessionId`
 *   is omitted and no forged `permissionMode` is present; explicit `sessionId` strictly requires `execution|auto`.
 * - Category B (`turn-reverse-undo`, 1ch): allows human undo in `suggest|execution|auto`
 *   (and `author-direct-gui` when `sessionId` is omitted); rejects `readonly|discussion`.
 * - Category D (`diagnostic-cache-clear`, 1ch): pure in-memory diagnostic cache clear (`final-context-snapshots-clear`);
 *   allows `author-direct-gui` when `sessionId` omitted, and `discussion|suggest|execution|auto` for valid same-project `sessionId`; rejects `readonly`/invalid/forged/`00000`.
 */
export const COCREATION_WRITE_CHANNEL_POLICIES: Readonly<
  Record<CocreationWriteChannel, CocreationWriteChannelPolicyKind>
> = Object.freeze({
  'cocreation:style-diff-record': 'author-direct-gui',
  'cocreation:style-sample-review': 'author-direct-gui',
  'cocreation:foreshadow-upsert': 'author-direct-gui',
  'cocreation:volume-retrospective-build': 'author-direct-gui',
  'cocreation:volume-retrospective-update-notes': 'author-direct-gui',
  'cocreation:entity-rename-execute': 'author-direct-gui',
  'cocreation:entity-rename-undo': 'author-direct-gui',
  'cocreation:draw-variants-run': 'author-direct-gui',
  'cocreation:draw-variants-select': 'author-direct-gui',
  'cocreation:final-context-snapshots-clear': 'diagnostic-cache-clear',
  'cocreation:turn-reverse-undo-execute': 'turn-reverse-undo',
});

export interface CocreationPermissionAuditRecord {
  readonly channel: CocreationWriteChannel;
  readonly policyKind: CocreationWriteChannelPolicyKind;
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly rawSessionMode?: SessionPermissionMode;
  readonly effectiveSessionMode: SessionPermissionMode;
  readonly auditSource: CocreationPermissionAuditSource;
  readonly allowed: boolean;
  readonly timestampMs: number;
}

export type AuthoritativeSessionLookupFn = (
  sessionId: string,
) => { readonly projectPath?: string; readonly permissionMode?: string } | undefined;

export type AuthoritativeSessionModeResolver = (input: {
  readonly event: IpcMainInvokeEvent;
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly channel?: CocreationWriteChannel;
  readonly policyKind?: CocreationWriteChannelPolicyKind;
}) => SessionPermissionMode;

export interface RegisterCocreationKernelIpcOptions {
  readonly service?: CocreationKernelService;
  readonly serviceDeps?: CocreationKernelServiceDeps;
  readonly ipc?: GuardedIpcDomainOptions['ipc'];
  readonly sandboxEnforcer?: GuardedIpcDomainOptions['sandboxEnforcer'];
  readonly middlewareOptions?: GuardedIpcDomainOptions['middlewareOptions'];
  readonly assertSender?: GuardedIpcDomainOptions['assertSender'];
  /**
   * Authoritative main-process session permission resolver (Fail-Closed).
   * Renderer-supplied `permissionMode` is NEVER trusted to escalate privileges.
   */
  readonly resolveAuthoritativeSessionMode?: AuthoritativeSessionModeResolver;
  /** Optional DI seam for main-process `getAgentSession` lookup in tests. */
  readonly lookupAgentSession?: AuthoritativeSessionLookupFn;
  /** Optional audit observer recording each write/billing channel authorization decision. */
  readonly onPermissionAudit?: (record: CocreationPermissionAuditRecord) => void;
}

function normalizePathKey(p: string): string {
  return foldPathForDenyOrKey(path.resolve(p.trim()));
}

function parseSessionPermissionMode(mode: unknown): SessionPermissionMode | null {
  if (
    mode === 'discussion' ||
    mode === 'execution' ||
    mode === 'readonly' ||
    mode === 'suggest' ||
    mode === 'auto'
  ) {
    return mode;
  }
  return null;
}

function applyChannelPolicyToMode(input: {
  readonly channel: CocreationWriteChannel;
  readonly policyKind: CocreationWriteChannelPolicyKind;
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly rawMode: SessionPermissionMode;
  readonly fromCustomResolver: boolean;
  readonly timestampMs: number;
}): CocreationPermissionAuditRecord {
  const { channel, policyKind, projectPath, sessionId, rawMode, fromCustomResolver, timestampMs } =
    input;
  const base = {
    channel,
    policyKind,
    projectPath,
    ...(sessionId !== undefined ? { sessionId } : {}),
    rawSessionMode: rawMode,
    timestampMs,
  };
  if (rawMode === 'execution' || rawMode === 'auto') {
    return {
      ...base,
      effectiveSessionMode: rawMode,
      auditSource: fromCustomResolver ? 'custom-resolver' : 'authoritative-session',
      allowed: true,
    };
  }
  if (policyKind === 'turn-reverse-undo' && rawMode === 'suggest') {
    return {
      ...base,
      effectiveSessionMode: 'execution',
      auditSource: fromCustomResolver ? 'custom-resolver' : 'author-turn-undo',
      allowed: true,
    };
  }
  if (
    policyKind === 'diagnostic-cache-clear' &&
    (rawMode === 'discussion' || rawMode === 'suggest')
  ) {
    return {
      ...base,
      effectiveSessionMode: 'execution',
      auditSource: fromCustomResolver ? 'custom-resolver' : 'author-diagnostic-cache-clear',
      allowed: true,
    };
  }
  return {
    ...base,
    effectiveSessionMode: rawMode,
    auditSource: 'denied-session-mode',
    allowed: false,
  };
}

/**
 * Resolves the authoritative main-process permission decision for a Co-Creation IPC write/billing channel.
 * Enforces anti-forgery (rejects any renderer-supplied `permissionMode`), distinguishes trusted main-frame
 * author GUI actions from Agent session-bound actions, and preserves Fail-Closed semantics across all 3 tiers.
 */
export function resolveCocreationIpcPermissionDecision(input: {
  readonly channel: CocreationWriteChannel;
  readonly event: IpcMainInvokeEvent;
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly rendererPermissionMode?: SessionPermissionMode;
  readonly customResolver?: AuthoritativeSessionModeResolver;
  readonly lookupAgentSession?: AuthoritativeSessionLookupFn;
}): CocreationPermissionAuditRecord {
  const policyKind = COCREATION_WRITE_CHANNEL_POLICIES[input.channel];
  const timestampMs = Date.now();
  const base = {
    channel: input.channel,
    policyKind,
    projectPath: input.projectPath,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    timestampMs,
  };

  // Anti-forgery red line: NEVER trust renderer-supplied `permissionMode` (always Fail-Closed).
  if (input.rendererPermissionMode !== undefined) {
    return {
      ...base,
      effectiveSessionMode: 'readonly',
      auditSource: 'denied-forged-permission-mode',
      allowed: false,
    };
  }

  if (input.customResolver) {
    const rawMode = input.customResolver({
      event: input.event,
      projectPath: input.projectPath,
      sessionId: input.sessionId,
      channel: input.channel,
      policyKind,
    });
    return applyChannelPolicyToMode({
      channel: input.channel,
      policyKind,
      projectPath: input.projectPath,
      sessionId: input.sessionId,
      rawMode,
      fromCustomResolver: true,
      timestampMs,
    });
  }

  if (input.sessionId === undefined) {
    if (
      policyKind === 'author-direct-gui' ||
      policyKind === 'turn-reverse-undo' ||
      policyKind === 'diagnostic-cache-clear'
    ) {
      return {
        ...base,
        effectiveSessionMode: 'execution',
        auditSource: 'author-direct-gui',
        allowed: true,
      };
    }
    return {
      ...base,
      effectiveSessionMode: 'discussion',
      auditSource: 'denied-missing-session',
      allowed: false,
    };
  }

  const trimmedSessionId = input.sessionId.trim();
  if (!trimmedSessionId) {
    return {
      ...base,
      effectiveSessionMode: 'readonly',
      auditSource: 'denied-missing-session',
      allowed: false,
    };
  }

  const deniedFallbackMode: SessionPermissionMode =
    policyKind === 'diagnostic-cache-clear' ? 'readonly' : 'discussion';
  try {
    const session = (input.lookupAgentSession ?? getAgentSession)(trimmedSessionId);
    if (!session || !session.projectPath) {
      return {
        ...base,
        effectiveSessionMode: deniedFallbackMode,
        auditSource: 'denied-missing-session',
        allowed: false,
      };
    }
    if (normalizePathKey(session.projectPath) !== normalizePathKey(input.projectPath)) {
      return {
        ...base,
        effectiveSessionMode: deniedFallbackMode,
        auditSource: 'denied-session-project-mismatch',
        allowed: false,
      };
    }
    const rawMode = parseSessionPermissionMode(session.permissionMode);
    if (!rawMode) {
      return {
        ...base,
        effectiveSessionMode: 'readonly',
        auditSource: 'denied-session-mode',
        allowed: false,
      };
    }
    return applyChannelPolicyToMode({
      channel: input.channel,
      policyKind,
      projectPath: input.projectPath,
      sessionId: trimmedSessionId,
      rawMode,
      fromCustomResolver: false,
      timestampMs,
    });
  } catch {
    return {
      ...base,
      effectiveSessionMode: deniedFallbackMode,
      auditSource: 'denied-missing-session',
      allowed: false,
    };
  }
}

function buildSandboxTarget(
  event: IpcMainInvokeEvent,
  payload: { readonly projectPath: string; readonly projectId?: string },
) {
  return {
    event,
    projectPath: payload.projectPath,
    projectDir: payload.projectPath,
    ...(payload.projectId ? { projectId: payload.projectId } : {}),
  };
}

/**
 * Registers all 24 W3B Co-Creation Kernel guarded IPC channels via `defineGuardedIpcDomain`
 * and `handleScoped` (wiring the full 4-gate `SecurityAndScopeMiddleware` onion pipeline).
 */
export function registerCocreationKernelIpc(
  options: RegisterCocreationKernelIpcOptions = {},
): () => void {
  const service =
    options.service ??
    (options.serviceDeps
      ? createCocreationKernelService(options.serviceDeps)
      : getSharedCocreationKernelService());
  const detachLifecycle = registerProjectLifecycleTeardownHook((projectPath) => {
    return service.evictProjectState(projectPath);
  });

  const combinedSandboxEnforcer: GuardedIpcDomainOptions['sandboxEnforcer'] = (target) => {
    const pathCandidate =
      typeof target.projectDir === 'string'
        ? target.projectDir
        : typeof target.projectPath === 'string'
          ? target.projectPath
          : '';
    if (pathCandidate && isShowcaseSandboxPath(pathCandidate)) {
      throw new Error(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    }
    options.sandboxEnforcer?.(target);
  };

  const domain = defineGuardedIpcDomain({
    domain: 'cocreation-kernel',
    frame: 'main',
    ipc: options.ipc,
    sandboxEnforcer: combinedSandboxEnforcer,
    middlewareOptions: options.middlewareOptions,
    assertSender: options.assertSender,
  });

  const readScope = (
    operationName: string,
    event: IpcMainInvokeEvent,
    input: { readonly projectPath: string; readonly projectId?: string },
    extra?: { readonly targetChapterId?: string | null; readonly targetEpisodeId?: string | null },
  ) => {
    assertSenderBoundToProject(event, {
      projectDir: input.projectPath,
      projectId: input.projectId,
      channel: operationName,
    });
    assertSafePath(input.projectPath);
    return {
      operationName,
      operationKind: 'read' as const,
      projectDir: input.projectPath,
      sandboxTarget: buildSandboxTarget(event, input),
      ...(extra?.targetChapterId !== undefined ? { targetChapterId: extra.targetChapterId } : {}),
      ...(extra?.targetEpisodeId !== undefined ? { targetEpisodeId: extra.targetEpisodeId } : {}),
    };
  };

  const writeScope = (
    channel: CocreationWriteChannel,
    operationKind: 'write' | 'billing',
    event: IpcMainInvokeEvent,
    input: {
      readonly projectPath: string;
      readonly projectId?: string;
      readonly sessionId?: string;
      readonly permissionMode?: SessionPermissionMode;
    },
    extra?: { readonly targetChapterId?: string | null; readonly requireAdultTrack?: boolean },
  ) => {
    const sandboxTarget = buildSandboxTarget(event, input);
    if (operationKind === 'billing') assertNotShowcaseSandboxBilling(sandboxTarget);
    else assertNotShowcaseSandboxWrite(sandboxTarget);
    assertSenderBoundToProject(event, {
      projectDir: input.projectPath,
      projectId: input.projectId,
      channel,
    });
    assertWritableSafePath(input.projectPath);
    const decision = resolveCocreationIpcPermissionDecision({
      channel,
      event,
      projectPath: input.projectPath,
      sessionId: input.sessionId,
      rendererPermissionMode: input.permissionMode,
      customResolver: options.resolveAuthoritativeSessionMode,
      lookupAgentSession: options.lookupAgentSession,
    });
    options.onPermissionAudit?.(decision);
    return {
      operationName: channel,
      operationKind,
      projectDir: input.projectPath,
      sandboxTarget,
      sessionMode: decision.effectiveSessionMode,
      ...(extra?.targetChapterId !== undefined ? { targetChapterId: extra.targetChapterId } : {}),
      ...(extra?.requireAdultTrack !== undefined
        ? { requireAdultTrack: extra.requireAdultTrack }
        : {}),
    };
  };

  type ScopeHandler<TInput> = (
    input: TInput,
    scope: Parameters<typeof service.listStyleSamples>[1],
  ) => unknown;

  const regRead = <TInput extends { readonly projectPath: string; readonly projectId?: string }>(
    channel: string,
    schema: z.ZodTypeAny,
    run: ScopeHandler<TInput>,
    extra?: (input: TInput) => {
      readonly targetChapterId?: string | null;
      readonly targetEpisodeId?: string | null;
    },
  ) => {
    domain.handleScoped<[TInput]>(channel, {
      schema,
      buildScopeRequest: (event, input) => readScope(channel, event, input, extra?.(input)),
      handler: (_event, scope, input) => run(input, scope),
    });
  };

  const regWrite = <
    TInput extends {
      readonly projectPath: string;
      readonly projectId?: string;
      readonly sessionId?: string;
      readonly permissionMode?: SessionPermissionMode;
    },
  >(
    channel: CocreationWriteChannel,
    operationKind: 'write' | 'billing',
    schema: z.ZodTypeAny,
    run: ScopeHandler<TInput>,
    extra?: (input: TInput) => {
      readonly targetChapterId?: string | null;
      readonly requireAdultTrack?: boolean;
    },
  ) => {
    domain.handleScoped<[TInput]>(channel, {
      schema,
      buildScopeRequest: (event, input) =>
        writeScope(channel, operationKind, event, input, extra?.(input)),
      handler: (_event, scope, input) => run(input, scope),
    });
  };

  // ── #1 Style Learning (craft.*) ──────────────────────────────────────────
  regRead<StyleSamplesListInput>(
    'cocreation:style-samples-list',
    styleSamplesListSchema,
    (i, s) => service.listStyleSamples(i, s),
    (i) => ({ targetChapterId: i.targetChapterId }),
  );
  regWrite<StyleDiffRecordInput>(
    'cocreation:style-diff-record',
    'write',
    styleDiffRecordSchema,
    (i, s) => service.recordStyleDiff(i, s),
    (i) => ({
      targetChapterId: i.targetChapterId ?? i.sourceChapterId,
      requireAdultTrack: i.ratingScope === 'adult_only',
    }),
  );
  regWrite<StyleSampleReviewInput>(
    'cocreation:style-sample-review',
    'write',
    styleSampleReviewSchema,
    (i, s) => service.reviewStyleSample(i, s),
    (i) => ({ targetChapterId: i.targetChapterId }),
  );
  regRead<StyleProfileGetInput>(
    'cocreation:style-profile-get',
    styleProfileGetSchema,
    (i, s) => service.getStyleProfile(i, s),
    (i) => ({ targetChapterId: i.targetChapterId }),
  );

  // ── #2 Zero-LLM Recall Preview & FinalContextInspector (workbench.*) ─────
  regRead<ZeroLlmRecallPreviewIpcInput>(
    'cocreation:zero-llm-recall-preview',
    zeroLlmRecallPreviewSchema,
    (i, s) => service.previewZeroLlmRecall(i, s),
    (i) => ({ targetChapterId: i.targetChapterId, targetEpisodeId: i.targetEpisodeId }),
  );
  regRead<FinalContextSnapshotsListInput>(
    'cocreation:final-context-snapshots-list',
    finalContextListSchema,
    (i) => service.listFinalContextSnapshots(i),
  );
  regWrite<FinalContextSnapshotsClearInput>(
    'cocreation:final-context-snapshots-clear',
    'write',
    finalContextClearSchema,
    (i) => service.clearFinalContextSnapshots(i),
  );

  // ── #4 Foreshadow Footer/Gantt, Volume Retrospective & POV Audit (world.*) ──
  regRead<ForeshadowFooterReminderIpcInput>(
    'cocreation:foreshadow-footer-reminder',
    foreshadowFooterSchema,
    (i, s) => service.getForeshadowFooterReminder(i, s),
    (i) => ({ targetChapterId: i.targetChapterId }),
  );
  regRead<ForeshadowGanttIpcInput>(
    'cocreation:foreshadow-gantt',
    foreshadowGanttSchema,
    (i, s) => service.getForeshadowGantt(i, s),
    (i) => ({ targetChapterId: i.targetChapterId }),
  );
  regWrite<UpsertForeshadowIpcInput>(
    'cocreation:foreshadow-upsert',
    'write',
    upsertForeshadowSchema,
    (i, s) => service.upsertForeshadowItem(i, s),
    (i) => ({
      targetChapterId: i.targetChapterId,
      requireAdultTrack: i.ratingScope === 'adult_only',
    }),
  );
  regWrite<BuildVolumeRetrospectiveIpcInput>(
    'cocreation:volume-retrospective-build',
    'write',
    buildVolumeRetroSchema,
    (i, s) => service.buildVolumeRetrospective(i, s),
    (i) => ({
      targetChapterId: i.targetChapterId,
      requireAdultTrack: i.ratingScope === 'adult_only',
    }),
  );
  regRead<z.infer<typeof getVolumeRetroSchema>>(
    'cocreation:volume-retrospective-get',
    getVolumeRetroSchema,
    (i, s) => service.getVolumeRetrospective(i, s),
    (i) => ({ targetChapterId: i.targetChapterId }),
  );
  regWrite<z.infer<typeof updateVolumeRetroNotesSchema>>(
    'cocreation:volume-retrospective-update-notes',
    'write',
    updateVolumeRetroNotesSchema,
    (i, s) => service.updateVolumeRetrospectiveNotes(i, s),
    (i) => ({
      targetChapterId: i.targetChapterId,
      requireAdultTrack: i.ratingScope === 'adult_only',
    }),
  );
  regRead<NextVolumeOpeningContextIpcInput>(
    'cocreation:next-volume-opening-context',
    nextVolumeOpeningSchema,
    (i, s) => service.getNextVolumeOpeningContext(i, s),
    (i) => ({ targetChapterId: i.targetChapterId }),
  );
  regRead<AuditChapterPovIpcInput>(
    'cocreation:chapter-pov-audit',
    auditChapterPovSchema,
    (i, s) => service.auditChapterPov(i, s),
    (i) => ({ targetChapterId: i.targetChapterId }),
  );

  // ── #6 Draw Mode Multi-Candidate Variants (agent.*) ──────────────────────
  regWrite<RunDrawVariantsKernelInput>(
    'cocreation:draw-variants-run',
    'billing',
    runDrawVariantsSchema,
    (i, s) => service.runDrawVariants(i, s),
    (i) => ({
      targetChapterId: i.targetChapterId,
      requireAdultTrack: i.requireAdultTrack === true,
    }),
  );
  regWrite<SelectDrawVariantKernelInput>(
    'cocreation:draw-variants-select',
    'write',
    selectDrawVariantSchema,
    (i, s) => service.selectDrawVariant(i, s),
    (i) => {
      const resolvedChapterId =
        extractChapterIdFromRelativePath(i.targetRelativePath) ??
        (i.targetChapterId?.trim() ? normalizeChapterIdParam(i.targetChapterId) : undefined) ??
        service.resolveDrawSessionTargetChapterId(i.drawSessionId, i.projectPath);
      return {
        ...(resolvedChapterId !== undefined ? { targetChapterId: resolvedChapterId } : {}),
        requireAdultTrack: i.requireAdultTrack === true,
      };
    },
  );

  // ── #7 Safe Entity Rename & Turn Reverse Undo (project.* / agent.*) ──────
  regRead<PreviewEntityRenameIpcInput>(
    'cocreation:entity-rename-preview',
    previewEntityRenameSchema,
    (i, s) => service.previewEntityRename(i, s),
  );
  regWrite<ExecuteEntityRenameIpcInput>(
    'cocreation:entity-rename-execute',
    'write',
    executeEntityRenameSchema,
    (i, s) => service.executeEntityRename(i, s),
  );
  regWrite<UndoEntityRenameIpcInput>(
    'cocreation:entity-rename-undo',
    'write',
    undoEntityRenameSchema,
    (i, s) => service.undoEntityRename(i, s),
  );
  regRead<ListTurnWriteJournalsIpcInput>(
    'cocreation:turn-write-journals-list',
    listTurnJournalsSchema,
    (i) => service.listTurnWriteJournals(i),
  );
  regWrite<ExecuteTurnReverseUndoIpcInput>(
    'cocreation:turn-reverse-undo-execute',
    'write',
    executeTurnReverseUndoSchema,
    (i, s) => service.executeTurnReverseUndo(i, s),
  );

  return () => {
    detachLifecycle();
    domain.dispose();
  };
}
