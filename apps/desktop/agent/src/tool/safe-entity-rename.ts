import { resolveEffectiveRatingTrack } from '@closure/shared-contracts';
import { z } from 'zod';
import { getSession, getSessionTrackScope } from '../agent/session';
import { loadProjectWritingRulesSync } from '../writing-rules';
import { isShowcaseSandboxPath, normalizeProjectPathKey } from '../runtime/drawVariants';
import {
  EntityRenameError,
  RENAMABLE_ENTITY_KINDS,
  executeEntityRename,
  previewEntityRename,
  undoEntityRename,
  type EntityRenameUndoPatch,
} from '../runtime/entityRenameEngine';
import type { SessionPermissionMode } from '../runtime/toolPolicy';
import { defineTool } from './define';

/**
 * W3A Phase 3 (#7): `safe_entity_rename` tool definition (Level-2 deferred via `discover_tools`).
 * Pure top-level `z.object(...)` (zero `allOf`) for Draft-7 JSON Schema compatibility.
 */

const undoPatchRegistry = new Map<string, EntityRenameUndoPatch>();
const MAX_STORED_UNDO_PATCHES = 20;

export function getStoredEntityRenameUndoPatch(patchId: string): EntityRenameUndoPatch | undefined {
  return undoPatchRegistry.get(patchId);
}

export function __clearEntityRenameUndoPatchesForTest(): void {
  undoPatchRegistry.clear();
}

function resolveToolPermissionMode(ctx: {
  sessionId: string;
  permissionMode?: SessionPermissionMode;
}): SessionPermissionMode {
  return ctx.permissionMode ?? getSession(ctx.sessionId)?.permissionMode ?? 'discussion';
}

export const safeEntityRenameInputSchema = z.object({
  action: z
    .enum(['preview', 'execute', 'undo'])
    .default('preview')
    .describe(
      'Operation: preview (read-only scan of matches, structured references, conflicts, and baselineHash), execute (atomic rename verified against baselineHash returning an undo patch), or undo (revert a prior rename by patchId).',
    ),
  entityId: z
    .string()
    .min(1)
    .optional()
    .describe('Required for preview and execute: target entity card ID'),
  kind: z.enum(RENAMABLE_ENTITY_KINDS).optional().describe('Optional entity kind verification'),
  newName: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe('Required for preview and execute: new entity name'),
  expectedBaselineHash: z
    .string()
    .min(16)
    .optional()
    .describe('Required for execute: baselineHash returned by preview to detect concurrent edits'),
  patchId: z
    .string()
    .min(1)
    .optional()
    .describe('Required for undo: undoPatch.patchId returned by execute'),
});

export type SafeEntityRenameInput = z.infer<typeof safeEntityRenameInputSchema>;

export const safeEntityRenameTool = defineTool<SafeEntityRenameInput>({
  id: 'safe_entity_rename',
  description:
    'Safely rename an entity across the entire project (chapters, setting cards, outlines, episodes, promises, scene graph, and relationships). Always run preview first to inspect exact match locations, protected longer terms, and conflicts, then run execute with the returned baselineHash for atomic, conflict-checked updates with one-step undo support.',
  parameters: safeEntityRenameInputSchema,
  async execute(params, ctx) {
    const action = params.action ?? 'preview';
    const permissionMode = resolveToolPermissionMode(
      ctx as { sessionId: string; permissionMode?: SessionPermissionMode },
    );
    const isSandbox = isShowcaseSandboxPath(ctx.projectPath);
    const rules = loadProjectWritingRulesSync(ctx.projectPath);
    const activeSession = ctx.sessionId ? getSession(ctx.sessionId) : undefined;
    const allowAdult = isSandbox
      ? false
      : resolveEffectiveRatingTrack({
          bookDistributionProfile: rules?.bookDistributionProfile,
          sessionTrackScope: activeSession ? getSessionTrackScope(activeSession.id) : undefined,
          inProjectContext: true,
        }).allowAdult;

    try {
      if (action === 'preview') {
        if (!params.entityId || !params.newName) {
          return {
            title: 'safe_entity_rename(preview)',
            output: 'safe_entity_rename(action="preview") requires entityId and newName.',
            metadata: { ok: false, reason: 'missing-preview-params' },
          };
        }
        const preview = await previewEntityRename({
          projectPath: ctx.projectPath,
          target: { entityId: params.entityId, ...(params.kind ? { kind: params.kind } : {}) },
          requestedName: params.newName,
          actor: 'agent_tool',
          isShowcaseSandbox: isSandbox,
          allowAdult,
        });
        const lines = [
          `## Entity Rename Preview: ${preview.entity.oldName} -> ${preview.newName}`,
          `- entityId: ${preview.entity.entityId} (${preview.entity.kind})`,
          `- chapterReplacements: ${preview.chapterReplacementCount} (${preview.chapterMatches.length} chapters)`,
          `- structuredUpdates: ${preview.structuredCounts.map((s) => `${s.label}=${s.count}`).join(', ') || 'none'}`,
          `- baselineHash: \`${preview.baselineHash}\``,
          ...(preview.blockers.length > 0
            ? ['', '### blockers', ...preview.blockers.map((b) => `- ${b}`)]
            : []),
          ...(preview.warnings.length > 0
            ? ['', '### warnings', ...preview.warnings.map((w) => `- ${w}`)]
            : []),
        ];
        return {
          title: `safe_entity_rename(preview:${preview.entity.oldName}->${preview.newName})`,
          output: lines.join('\n'),
          metadata: {
            ok: preview.blockers.length === 0,
            preview,
            baselineHash: preview.baselineHash,
          },
        };
      }

      if (action === 'execute') {
        if (!params.entityId || !params.newName || !params.expectedBaselineHash) {
          return {
            title: 'safe_entity_rename(execute)',
            output:
              'safe_entity_rename(action="execute") requires entityId, newName, and expectedBaselineHash from preview.',
            metadata: { ok: false, reason: 'missing-execute-params' },
          };
        }
        const result = await executeEntityRename({
          projectPath: ctx.projectPath,
          target: { entityId: params.entityId, ...(params.kind ? { kind: params.kind } : {}) },
          newName: params.newName,
          expectedBaselineHash: params.expectedBaselineHash,
          permissionMode,
          actor: 'agent_tool',
          isShowcaseSandbox: isSandbox,
          allowAdult,
        });
        if (undoPatchRegistry.size >= MAX_STORED_UNDO_PATCHES) {
          const oldest = undoPatchRegistry.keys().next().value;
          if (oldest !== undefined) undoPatchRegistry.delete(oldest);
        }
        undoPatchRegistry.set(result.undoPatch.patchId, result.undoPatch);
        return {
          title: `safe_entity_rename(execute:${result.undoPatch.patchId})`,
          output:
            `Entity rename committed: ${result.changedFiles} file(s) updated ` +
            `(chapterReplacements=${result.chapterReplacements}, structuredReplacements=${result.structuredReplacements}).` +
            `\nsnapshotId=${result.snapshotId}\npatchId=${result.undoPatch.patchId}`,
          metadata: {
            ...result,
          },
        };
      }

      // action === 'undo'
      if (!params.patchId) {
        return {
          title: 'safe_entity_rename(undo)',
          output: 'safe_entity_rename(action="undo") requires patchId.',
          metadata: { ok: false, reason: 'missing-patch-id' },
        };
      }
      const patch = undoPatchRegistry.get(params.patchId);
      if (!patch) {
        return {
          title: 'safe_entity_rename(undo)',
          output: `Undo patch "${params.patchId}" not found.`,
          metadata: { ok: false, reason: 'undo-patch-not-found' },
        };
      }
      // Strict cross-project ownership enforcement
      if (normalizeProjectPathKey(patch.projectPath) !== normalizeProjectPathKey(ctx.projectPath)) {
        return {
          title: 'safe_entity_rename(undo)',
          output: 'safe_entity_rename(undo): patch belongs to a different project.',
          metadata: { ok: false, reason: 'project-mismatch' },
        };
      }
      const undoRes = await undoEntityRename({
        patch,
        permissionMode,
        isShowcaseSandbox: isSandbox,
      });
      return {
        title: `safe_entity_rename(undo:${params.patchId})`,
        output: `Entity rename undo finished: restored=${undoRes.restoredFiles.length}, skipped=${undoRes.skippedFiles.length}, failed=${undoRes.failedFiles.length}.`,
        metadata: {
          ...undoRes,
        },
      };
    } catch (err) {
      if (err instanceof EntityRenameError) {
        return {
          title: `safe_entity_rename(${action})`,
          output: err.message,
          metadata: {
            ok: false,
            reason: err.code,
            ...(err.rollbackFailed ? { rollbackFailed: err.rollbackFailed } : {}),
          },
        };
      }
      throw err;
    }
  },
});
