import path from 'node:path';
import { z } from 'zod';
import {
  drawVariantsInputSchema,
  getAgentSession,
  getDefaultDrawVariantsScheduler,
  safeEntityRenameInputSchema,
  stripStructuredRestrictedBlocks,
} from '@closure/desktop-agent';
import {
  doesEffectiveRatingTrackAllowAdult,
  foldPathForDenyOrKey,
  normalizeChapterIdParam,
  shouldExcludeChapterFromTrack,
  type EntityRenamePreviewDto,
  type ExecuteEntityRenameIpcResult,
} from '@closure/shared-contracts';
import type { CocreationKernelService } from '../../runtime/cocreationKernelService';
import {
  isShowcaseSandboxTarget,
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  runWithSecurityAndScopeMiddleware,
  type SessionPermissionMode,
} from '@closure/shell-core/security/securityAndScopeMiddleware';
import type { ToolExecuteResponse, ToolHandler } from './types';
import { effectApplied, effectNoOp } from './effectEvidence';

function normalizePathKey(p: string): string {
  return foldPathForDenyOrKey(path.resolve(p.trim()));
}

function extractChapterIdFromRelativePath(relPath?: string | null): string | undefined {
  if (typeof relPath !== 'string') return undefined;
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean || clean.includes('\0') || clean.split('/').includes('..')) return undefined;
  const match = /^chapters\/(.+)\.md$/i.exec(clean);
  if (!match?.[1]) return undefined;
  const leaf = match[1].split('/').pop()?.trim();
  return leaf ? normalizeChapterIdParam(leaf) : undefined;
}

/**
 * Authoritative main-process session permission resolver (Fail-Closed to `'discussion'`).
 * Verifies the live session's bound `projectPath` matches the tool call's `projectDir`.
 */
function resolveAuthoritativeToolSessionMode(
  sessionId: string,
  projectDir: string,
): SessionPermissionMode {
  try {
    const session = getAgentSession(sessionId.trim());
    if (!session || !session.projectPath) return 'discussion';
    if (normalizePathKey(session.projectPath) !== normalizePathKey(projectDir)) {
      return 'discussion';
    }
    const mode = session.permissionMode;
    if (
      mode === 'execution' ||
      mode === 'auto' ||
      mode === 'suggest' ||
      mode === 'readonly' ||
      mode === 'discussion'
    ) {
      return mode;
    }
    return 'discussion';
  } catch {
    return 'discussion';
  }
}

const MAX_AGENT_RENAME_LOCATIONS_PER_CHAPTER = 8;
const MAX_AGENT_RENAME_SNIPPET_CHARS = 120;

function sanitizeRenameSnippetForAgent(snippet: string, allowAdult: boolean): string {
  const clean = allowAdult
    ? snippet
    : stripStructuredRestrictedBlocks(snippet, { stripAuthorOnly: false, stripAdultOnly: true });
  const compact = clean.replace(/\s+/g, ' ').trim();
  return compact.length > MAX_AGENT_RENAME_SNIPPET_CHARS
    ? `${compact.slice(0, MAX_AGENT_RENAME_SNIPPET_CHARS - 3)}...`
    : compact;
}

/**
 * Compact, leak-proof Agent summary for `safe_entity_rename(preview)`.
 * Strictly strips raw `beforeContent` / `afterContent` (never dumps full `project.yaml` or chapters).
 */
function summarizeEntityRenamePreviewForAgent(
  preview: EntityRenamePreviewDto,
  allowAdult: boolean,
) {
  const chapterMatches: EntityRenamePreviewDto['chapterMatches'] = Array.isArray(
    preview.chapterMatches,
  )
    ? preview.chapterMatches
    : [];
  const fileChanges: EntityRenamePreviewDto['fileChanges'] = Array.isArray(preview.fileChanges)
    ? preview.fileChanges
    : [];
  return {
    projectPath: preview.projectPath,
    entity: preview.entity,
    newName: preview.newName,
    baselineHash: preview.baselineHash,
    blockers: preview.blockers,
    warnings: preview.warnings,
    ...(preview.blockerDetails ? { blockerDetails: preview.blockerDetails } : {}),
    ...(preview.warningDetails ? { warningDetails: preview.warningDetails } : {}),
    chapterReplacementCount: preview.chapterReplacementCount,
    structuredCounts: preview.structuredCounts,
    manualReview: preview.manualReview,
    chapterMatches: chapterMatches.map((cm) => {
      const locs: EntityRenamePreviewDto['chapterMatches'][number]['locations'] = Array.isArray(
        cm.locations,
      )
        ? cm.locations
        : [];
      return {
        filePath: cm.filePath,
        chapterId: cm.chapterId,
        matchCount: cm.count,
        locations: locs.slice(0, MAX_AGENT_RENAME_LOCATIONS_PER_CHAPTER).map((loc) => ({
          line: loc.line,
          column: loc.column,
          snippet: sanitizeRenameSnippetForAgent(loc.snippet, allowAdult),
        })),
        ...(locs.length > MAX_AGENT_RENAME_LOCATIONS_PER_CHAPTER
          ? { truncatedLocations: locs.length - MAX_AGENT_RENAME_LOCATIONS_PER_CHAPTER }
          : {}),
      };
    }),
    fileChanges: fileChanges.map((fc) => ({
      filePath: fc.filePath,
      targetKind: fc.targetKind,
      matchCount: fc.replacementCount,
      beforeHash: fc.beforeHash,
      afterHash: fc.afterHash,
    })),
  };
}

/** Compact, leak-proof Agent summary for `safe_entity_rename(execute)` (zero raw `project.yaml` / chapter dumps). */
function summarizeEntityRenameExecuteForAgent(executed: ExecuteEntityRenameIpcResult) {
  const patch = executed.undoPatch;
  const patchChanges: EntityRenamePreviewDto['fileChanges'] =
    patch && Array.isArray(patch.fileChanges) ? patch.fileChanges : [];
  return {
    ok: executed.ok,
    snapshotId: executed.snapshotId,
    changedFiles: executed.changedFiles,
    chapterReplacements: executed.chapterReplacements,
    structuredReplacements: executed.structuredReplacements,
    ...(patch
      ? {
          undoPatch: {
            patchId: patch.patchId,
            label: patch.label,
            snapshotId: patch.snapshotId,
            projectPath: patch.projectPath,
            entityId: patch.entityId,
            oldName: patch.oldName,
            newName: patch.newName,
            createdAt: patch.createdAt,
            fileChanges: patchChanges.map((fc) => ({
              filePath: fc.filePath,
              targetKind: fc.targetKind,
              matchCount: fc.replacementCount,
              beforeHash: fc.beforeHash,
              afterHash: fc.afterHash,
            })),
          },
        }
      : {}),
  };
}

async function getKernelService(): Promise<CocreationKernelService> {
  const { getSharedCocreationKernelService } = await import(
    '../../runtime/cocreationKernelService'
  );
  return getSharedCocreationKernelService();
}

/** Shell execution handler for `safe_entity_rename`. */
export const safeEntityRenameHandler: ToolHandler = async (ctx): Promise<ToolExecuteResponse> => {
  const parsed = safeEntityRenameInputSchema.safeParse(ctx.params);
  if (!parsed.success) {
    return {
      title: 'safe_entity_rename',
      output: `Invalid safe_entity_rename arguments: ${parsed.error.message}`,
      metadata: { ok: false, isError: true, reason: 'invalid-params' },
      ...effectNoOp('safe_entity_rename', 'invalid-params'),
    };
  }
  const input = parsed.data;
  const operationKind = input.action === 'preview' ? 'read' : 'write';
  const sessionMode = resolveAuthoritativeToolSessionMode(ctx.sessionId, ctx.projectDir);

  if (
    operationKind === 'write' &&
    isShowcaseSandboxTarget({ projectDir: ctx.projectDir, projectPath: ctx.projectDir })
  ) {
    throw new Error('showcase-sandbox-readonly');
  }

  return runWithSecurityAndScopeMiddleware(
    {
      operationName: `safe_entity_rename:${input.action}`,
      operationKind,
      projectDir: ctx.projectDir,
      ...(ctx.readContext !== undefined
        ? { readContextResolution: { status: 'qualified' as const, context: ctx.readContext } }
        : {}),
      sandboxTarget: { projectDir: ctx.projectDir, projectPath: ctx.projectDir },
      sessionMode,
      input,
    },
    async (_in, scope) => {
      const service = await getKernelService();

      if (input.action === 'preview') {
        const preview = await service.previewEntityRename(
          {
            projectPath: ctx.projectDir,
            entityId: input.entityId ?? '',
            kind: input.kind,
            requestedName: input.newName ?? '',
            actor: 'agent_tool',
          },
          scope,
        );
        const allowAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
        const safePreview = summarizeEntityRenamePreviewForAgent(preview, allowAdult);
        return {
          title: `safe_entity_rename: preview (${preview.entity.oldName} -> ${preview.newName})`,
          output: JSON.stringify(safePreview, null, 2),
          metadata: { ok: true, action: 'preview', preview: safePreview },
        };
      }

      if (input.action === 'undo') {
        if (!input.patchId?.trim()) {
          return {
            title: 'safe_entity_rename',
            output: 'safe_entity_rename undo requires a main-process issued patchId.',
            metadata: { ok: false, isError: true, reason: 'missing-patch-id' },
            ...effectNoOp('safe_entity_rename:undo', 'missing-patch-id'),
          };
        }
        const undone = await service.undoEntityRename(
          { projectPath: ctx.projectDir, patchId: input.patchId.trim() },
          scope,
        );
        return {
          title: `safe_entity_rename: undo (${input.patchId})`,
          output: JSON.stringify(undone, null, 2),
          metadata: { ok: undone.ok, action: 'undo', undone },
          ...(undone.ok
            ? effectApplied('safe_entity_rename:undo')
            : effectNoOp('safe_entity_rename:undo', 'undo-not-applied')),
        };
      }

      const executed = await service.executeEntityRename(
        {
          projectPath: ctx.projectDir,
          entityId: input.entityId ?? '',
          kind: input.kind,
          newName: input.newName ?? '',
          expectedBaselineHash: input.expectedBaselineHash ?? '',
          actor: 'agent_tool',
        },
        scope,
      );
      const safeExecuted = summarizeEntityRenameExecuteForAgent(executed);
      return {
        title: `safe_entity_rename: execute (${executed.changedFiles} files)`,
        output: JSON.stringify(safeExecuted, null, 2),
        metadata: { ok: true, action: 'execute', executed: safeExecuted },
        ...effectApplied('safe_entity_rename:execute'),
      };
    },
  );
};

/** Shell execution handler for `draw_variants`. */
export const drawVariantsHandler: ToolHandler = async (ctx): Promise<ToolExecuteResponse> => {
  const parsed = drawVariantsInputSchema.safeParse(ctx.params);
  if (!parsed.success) {
    return {
      title: 'draw_variants',
      output: `Invalid draw_variants arguments: ${parsed.error.message}`,
      metadata: { ok: false, isError: true, reason: 'invalid-params' },
      ...effectNoOp('draw_variants', 'invalid-params'),
    };
  }
  const input = parsed.data;
  const operationKind =
    input.action === 'inspect'
      ? 'read'
      : input.action === 'commit'
        ? input.commitAction === 'critique_and_regenerate'
          ? 'billing'
          : 'write'
        : 'billing';
  const sessionMode = resolveAuthoritativeToolSessionMode(ctx.sessionId, ctx.projectDir);

  if (
    operationKind !== 'read' &&
    isShowcaseSandboxTarget({ projectDir: ctx.projectDir, projectPath: ctx.projectDir })
  ) {
    throw new Error('showcase-sandbox-readonly');
  }

  // Authoritative rating track for inspect/draw/commit is governed by ctx.readContext (fail-closed).
  const explicitChapterId = input.chapterId?.trim()
    ? normalizeChapterIdParam(input.chapterId)
    : undefined;
  const commitTargetChapterId = (() => {
    if (input.action !== 'commit') return explicitChapterId;
    if (explicitChapterId) return explicitChapterId;
    const sid = input.drawSessionId?.trim();
    if (!sid) return undefined;
    const session = getDefaultDrawVariantsScheduler().getSession(sid);
    if (!session || normalizePathKey(session.projectPath) !== normalizePathKey(ctx.projectDir)) {
      return undefined;
    }
    const sessionChapter = session.targetChapterId?.trim();
    return sessionChapter ? normalizeChapterIdParam(sessionChapter) : undefined;
  })();

  const resolvedMiddlewareTargetChapterId = (() => {
    if (input.action === 'inspect') return undefined;
    const candidateChapterId =
      input.action === 'commit' ? commitTargetChapterId : explicitChapterId;
    if (ctx.readContext !== undefined) {
      const sessionAllowsAdult = resolveProjectEffectiveRatingTrack(ctx.projectDir, {
        readContext: ctx.readContext,
      }).allowAdult;
      if (!sessionAllowsAdult) {
        if (!candidateChapterId) return undefined;
        const candidateAllowsAdult = resolveProjectEffectiveRatingTrack(ctx.projectDir, {
          targetChapterId: candidateChapterId,
        }).allowAdult;
        return candidateAllowsAdult ? undefined : candidateChapterId;
      }
      return candidateChapterId;
    }
    return candidateChapterId;
  })();

  return runWithSecurityAndScopeMiddleware(
    {
      operationName: `draw_variants:${input.action}`,
      operationKind,
      projectDir: ctx.projectDir,
      ...(ctx.readContext !== undefined
        ? { readContextResolution: { status: 'qualified' as const, context: ctx.readContext } }
        : {}),
      ...(resolvedMiddlewareTargetChapterId !== undefined
        ? { targetChapterId: resolvedMiddlewareTargetChapterId }
        : {}),
      requireAdultTrack: input.requireAdultTrack === true,
      sandboxTarget: { projectDir: ctx.projectDir, projectPath: ctx.projectDir },
      sessionMode,
      input,
    },
    async (_in, scope) => {
      const service = await getKernelService();

      if (input.action === 'inspect') {
        const { getDefaultDrawVariantsScheduler } = await import('@closure/desktop-agent');
        const session = input.drawSessionId
          ? getDefaultDrawVariantsScheduler().getSession(input.drawSessionId)
          : undefined;
        if (
          !session ||
          normalizePathKey(session.projectPath) !== normalizePathKey(ctx.projectDir)
        ) {
          return {
            title: 'draw_variants: inspect',
            output: `Draw session "${input.drawSessionId ?? ''}" not found for current project.`,
            metadata: { ok: false, isError: true, reason: 'draw-session-not-found' },
          };
        }
        const sessionChapterId = session.targetChapterId?.trim()
          ? normalizeChapterIdParam(session.targetChapterId)
          : undefined;
        const scopeAllowsAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
        const sessionChapterRestricted =
          !scopeAllowsAdult &&
          sessionChapterId !== undefined &&
          (shouldExcludeChapterFromTrack(
            readProjectChapterTrackMetadata(ctx.projectDir, sessionChapterId),
            scope.ratingTrack.track,
          ) ||
            resolveProjectEffectiveRatingTrack(ctx.projectDir, {
              targetChapterId: sessionChapterId,
            }).allowAdult);
        if (
          (doesEffectiveRatingTrackAllowAdult(session.effectiveRatingTrack) && !scopeAllowsAdult) ||
          sessionChapterRestricted
        ) {
          return {
            title: 'draw_variants: inspect',
            output: `Draw session "${session.drawSessionId}" belongs to an adult rating track and cannot be inspected on "${scope.ratingTrack.track}".`,
            metadata: { ok: false, isError: true, reason: 'rating-track-blocked' },
          };
        }
        if (input.chapterId && input.chapterId.trim()) {
          const requestedChapterId = normalizeChapterIdParam(input.chapterId);
          if (!sessionChapterId || sessionChapterId !== requestedChapterId) {
            return {
              title: 'draw_variants: inspect',
              output: `Draw session "${session.drawSessionId}" does not belong to chapter "${requestedChapterId}".`,
              metadata: { ok: false, isError: true, reason: 'draw-session-chapter-mismatch' },
            };
          }
        }
        return {
          title: `draw_variants: inspect (${session.variants.length} candidates)`,
          output: JSON.stringify(session, null, 2),
          metadata: { ok: true, action: 'inspect', session },
        };
      }

      if (input.action === 'commit') {
        const commitAction = input.commitAction ?? 'adopt';
        const drawSessionId = input.drawSessionId?.trim() ?? '';
        const winnerVariantId = input.winnerVariantId?.trim() ?? '';
        const selectedVariantIds = (input.selectedVariantIds ?? [])
          .map((id) => id.trim())
          .filter(Boolean);
        const critique = input.critique?.trim() ?? '';

        const invalidReason = !drawSessionId
          ? 'draw_variants commit requires drawSessionId.'
          : commitAction === 'adopt' && !winnerVariantId
            ? 'draw_variants commit(adopt) requires drawSessionId and winnerVariantId.'
            : commitAction === 'hybrid_synthesize' && selectedVariantIds.length < 2
              ? 'draw_variants commit(hybrid_synthesize) requires at least 2 selectedVariantIds.'
              : commitAction === 'critique_and_regenerate' && !critique
                ? 'draw_variants commit(critique_and_regenerate) requires non-empty critique.'
                : null;
        if (invalidReason) {
          return {
            title: 'draw_variants',
            output: invalidReason,
            metadata: { ok: false, isError: true, reason: 'invalid-commit-params' },
            ...effectNoOp('draw_variants:commit', 'invalid-commit-params'),
          };
        }
        const targetRelativePath = commitTargetChapterId
          ? `chapters/${commitTargetChapterId}.md`
          : undefined;
        const derivedChapterId =
          commitTargetChapterId ?? extractChapterIdFromRelativePath(targetRelativePath);
        const committed = await service.selectDrawVariant(
          {
            projectPath: ctx.projectDir,
            drawSessionId,
            action: commitAction,
            ...(winnerVariantId ? { winnerVariantId } : {}),
            ...(selectedVariantIds.length > 0 ? { selectedVariantIds } : {}),
            ...(input.beatInstructions !== undefined
              ? { beatInstructions: input.beatInstructions }
              : {}),
            ...(critique ? { critique } : {}),
            ...(input.positiveReplacement?.trim()
              ? { positiveReplacement: input.positiveReplacement.trim() }
              : {}),
            ...(input.autoCreateChapterIfMissing !== undefined
              ? { autoCreateChapterIfMissing: input.autoCreateChapterIfMissing }
              : {}),
            ...(derivedChapterId ? { targetChapterId: derivedChapterId } : {}),
            ...(targetRelativePath ? { targetRelativePath } : {}),
            ...(input.requireAdultTrack !== undefined
              ? { requireAdultTrack: input.requireAdultTrack }
              : {}),
            expectedBaselineHash: input.expectedBaselineHash,
          },
          scope,
        );
        return {
          title: `draw_variants: ${commitAction} (${committed.winnerVariantId || committed.drawSessionId})`,
          output: JSON.stringify(committed, null, 2),
          metadata: { ok: true, action: 'commit', commitAction, committed },
          ...effectApplied('draw_variants:commit'),
        };
      }

      const session = await service.runDrawVariants(
        {
          projectPath: ctx.projectDir,
          targetChapterId: input.chapterId,
          ...(input.mode ? { mode: input.mode } : {}),
          ...(input.variantCount !== undefined ? { variantCount: input.variantCount } : {}),
          ...(input.directorConstraints?.length
            ? { directorConstraints: input.directorConstraints }
            : {}),
          ...(input.antiClicheBlacklist?.length
            ? { antiClicheBlacklist: input.antiClicheBlacklist }
            : {}),
          ...(input.maxConcurrency !== undefined ? { maxConcurrency: input.maxConcurrency } : {}),
          basePrompt: input.basePrompt ?? '',
          baselineText: input.baselineText,
          ...(input.directions?.length ? { directions: input.directions } : {}),
          requireAdultTrack: input.requireAdultTrack,
        },
        scope,
      );
      return {
        title: `draw_variants: ${session.variants.length} candidates`,
        output: JSON.stringify(session, null, 2),
        metadata: { ok: true, action: 'draw', session },
        ...effectApplied('draw_variants:draw'),
      };
    },
  );
};
