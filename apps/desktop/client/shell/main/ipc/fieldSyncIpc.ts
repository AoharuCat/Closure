import { z } from 'zod';
import { createSceneAuthorCapture } from './sceneAuthorContext';
import { upgradeAuthorDomainBeforeEdit } from '../characterGraph/authorDomainUpgrade';
import { captureLocationCardAdmission } from '../atlas/locationCardAdmission';
import { readNativeChapterProjectDocumentWithSha } from '../runtime/nativeChapterSourceReceipt';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { commitSceneGraphStructure, syncLegacySceneGraph } from '../narrativeTime/scenePlanService';
import {
  sceneGraphStructureOptionsSchema,
  withinSceneGraphStructureEnvelope,
  type ScenePlanUiFailure,
} from '@closure/shared-contracts';
import type { BrowserWindow } from 'electron';
import { creativeFieldKeySchema } from '@closure/shared-contracts';
import type { ProjectFieldPatch } from '@closure/shared-contracts';
import { onFieldEdited, applyFieldPatchesWithSkippedAsync, toggleFieldLock } from '../sync';
import { FieldVersionConflictError } from '@closure/storage-engine/sync/fieldSyncBridge';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { notifyProjectQuarantined } from '@closure/shell-core/core/toolNotify';

const fieldSyncCasOptionsSchema = z
  .object({
    expectedVersion: z.number().int().min(0).optional(),
  })
  .strict();

function toFieldVersionConflictResponse(err: FieldVersionConflictError) {
  return {
    ok: false as const,
    status: 'conflict' as const,
    code: err.code,
    field: err.field,
    expectedVersion: err.expectedVersion,
    actualVersion: err.actualVersion,
    message: err.message,
  };
}

export function registerFieldSyncIpc(
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
) {
  const capture = createSceneAuthorCapture(getMainWindow, rendererDocumentUrl);
  const domain = defineGuardedIpcDomain({ domain: 'fields-scene', idempotent: false });
  const failure = (
    code: string,
    message: string,
    effect: 'none' | 'unknown' = 'none',
  ): ScenePlanUiFailure => ({
    ok: false,
    status: code === 'conflict' ? 'conflict' : code === 'cancelled' ? 'cancelled' : 'failed',
    code,
    message,
    effect,
  });
  domain.handle<[string, string, unknown, unknown?, ...unknown[]]>('field:sync', {
    onGuardRejected: (error, _event, _projectPath, field, _data, options) => {
      if (field === 'scene_graph' && options !== undefined) {
        return failure('structural-change-refused', error.message);
      }
      throw error;
    },
    handler: async (
      event,
      projectPath: string,
      field: string,
      data: unknown,
      options?: unknown,
      ...extra: unknown[]
    ) => {
      assertNotShowcaseSandboxWrite({ projectPath, event });
      if (extra.length) {
        // Typed scene_graph requests stay inside the ScenePlanUiFailure envelope;
        // a raw throw here is what the renderer misclassifies as transport failure.
        if (field === 'scene_graph' && options !== undefined)
          return failure('invalid-input', 'Invalid field:sync options');
        throw new Error('Invalid field:sync options');
      }
      if (field === 'scene_graph') {
        const typed = options !== undefined;
        if (!withinSceneGraphStructureEnvelope({ projectDir: projectPath, next: data, options })) {
          if (typed) return failure('range', 'Structural scene graph exceeds transport envelope');
          throw new Error('range: Structural scene graph exceeds transport envelope');
        }
        const parsed = typed ? sceneGraphStructureOptionsSchema.safeParse(options) : undefined;
        if (parsed && !parsed.success) return failure('invalid-input', parsed.error.message);
        let captured: ReturnType<typeof capture> | undefined;
        let effect: 'none' | 'unknown' = 'none';
        try {
          captured = capture(event, projectPath);
          if (!typed) {
            await syncLegacySceneGraph(captured.projectPath, data, { source: 'user', ...captured });
            try {
              await captured.assertCurrent();
            } catch {
              // The write already landed inside syncLegacySceneGraph; refusing it here would
              // retract a performed write into a false save failure.
            }
            return;
          }
          if (!parsed?.success) throw new Error('Invalid structural options');
          const result = await commitSceneGraphStructure(
            captured.projectPath,
            { projectDir: projectPath, next: data, expectedSource: parsed.data.expectedSource },
            { source: 'user', ...captured },
          );
          effect = result.ok ? (result.status === 'committed' ? 'unknown' : 'none') : result.effect;
          await captured.assertCurrent();
          return result.ok
            ? {
                ok: true,
                status: result.status,
                source: result.source,
                graph: result.graph,
                ...(result.episodeOutlines !== undefined
                  ? { episodeOutlines: result.episodeOutlines }
                  : {}),
                ...(result.promiseRegistry !== undefined
                  ? { promiseRegistry: result.promiseRegistry }
                  : {}),
              }
            : failure(result.code, result.message, result.effect);
        } catch (error) {
          if (!typed) throw error;
          return failure(
            captured?.signal.aborted ? 'cancelled' : 'structural-change-refused',
            error instanceof Error ? error.message : String(error),
            effect,
          );
        } finally {
          captured?.dispose();
        }
      }
      assertWritableSafePath(projectPath);
      const parsedField = creativeFieldKeySchema.parse(field);
      if (parsedField === 'relationship_graph')
        throw new Error('card-relations:native-command-required');
      let expectedVersion: number | undefined;
      if (options !== undefined) {
        const parsedCas = fieldSyncCasOptionsSchema.safeParse(options);
        if (!parsedCas.success) throw new Error('Invalid field:sync options');
        expectedVersion = parsedCas.data.expectedVersion;
      }
      const editOptions = expectedVersion !== undefined ? { expectedVersion } : undefined;
      const author = capture(event, projectPath);
      try {
        if (parsedField === 'asset_cards') {
          // Publish the cross-field upgrade before capturing any native single-field basis.
          await upgradeAuthorDomainBeforeEdit(author.projectPath, author.assertCurrent);
          const admission = await captureLocationCardAdmission(
            event,
            author.projectPath,
            getMainWindow,
            rendererDocumentUrl,
          );
          try {
            return await withProjectLock(admission.projectPath, () => {
              admission.assertCurrent();
              admission.native.assertLocationCardWriteAllowed(data, admission.signal);
              let result: ReturnType<typeof onFieldEdited>;
              try {
                result = onFieldEdited(admission.projectPath, parsedField, data, editOptions);
              } catch (err) {
                if (err instanceof FieldVersionConflictError)
                  return toFieldVersionConflictResponse(err);
                throw err;
              }
              if (result.quarantined)
                notifyProjectQuarantined(admission.projectPath, result.quarantined);
              try {
                const read = readNativeChapterProjectDocumentWithSha(admission.projectPath);
                return {
                  status: 'written' as const,
                  document: read.doc,
                  sourceRevision: nativeSourceHash(read.source),
                };
              } catch (error) {
                return {
                  status: 'written-read-failed' as const,
                  reason: error instanceof Error ? error.message : String(error),
                };
              }
            });
          } finally {
            admission.dispose();
          }
        }
        return await withProjectLock(author.projectPath, async () => {
          await upgradeAuthorDomainBeforeEdit(author.projectPath, author.assertCurrent);
          await author.assertCurrent();
          try {
            const result = onFieldEdited(author.projectPath, parsedField, data, editOptions);
            // quarantine-notify（2026-08-27）：判腐隔离不透出则静默变 bootstrap 空文档落盘
            // （本字段之外的数据全丢）。renderer 按工程去重。
            if (result.quarantined)
              notifyProjectQuarantined(author.projectPath, result.quarantined);
          } catch (err) {
            if (err instanceof FieldVersionConflictError)
              return toFieldVersionConflictResponse(err);
            throw err;
          }
          return undefined;
        });
      } finally {
        author.dispose();
      }
    },
  });

  domain.handle(
    'field:apply-agent-patch',
    async (event, projectPath: string, fieldPatch: ProjectFieldPatch) => {
      assertWritableSafePath(projectPath);
      assertNotShowcaseSandboxWrite({ projectPath, event });
      if (fieldPatch.patches.some((patch) => patch.field === 'relationship_graph'))
        throw new Error('card-relations:native-command-required');
      // Story 3.1: return { applied, skipped } so the UI can surface locked-field
      // skips to the author (design WP5). applyFieldPatchesWithSkipped collects
      // locked drops (previously silent).
      const author = capture(event, projectPath);
      try {
        if (fieldPatch.patches.some((patch) => patch.field === 'asset_cards')) {
          await upgradeAuthorDomainBeforeEdit(author.projectPath, author.assertCurrent);
          const admission = await captureLocationCardAdmission(
            event,
            author.projectPath,
            getMainWindow,
            rendererDocumentUrl,
          );
          try {
            return await withProjectLock(admission.projectPath, async () => {
              admission.assertCurrent();
              admission.native.assertLocationCardPatchAllowed(fieldPatch, admission.signal);
              return await applyFieldPatchesWithSkippedAsync(admission.projectPath, fieldPatch);
            });
          } finally {
            admission.dispose();
          }
        }
        return await withProjectLock(author.projectPath, async () => {
          await upgradeAuthorDomainBeforeEdit(author.projectPath, author.assertCurrent);
          await author.assertCurrent();
          return await applyFieldPatchesWithSkippedAsync(author.projectPath, fieldPatch);
        });
      } finally {
        author.dispose();
      }
    },
  );

  // Story 3.1: toggle a creative field's lock without bumping its version. UI lock
  // buttons call this; locked fields reject user edits (onFieldEdited throws) and
  // skip agent patches (applyFieldPatchesWithSkipped collects them).
  domain.handle('field:toggle-lock', async (event, projectPath: string, field: string) => {
    assertWritableSafePath(projectPath);
    assertNotShowcaseSandboxWrite({ projectPath, event });
    const parsedField = creativeFieldKeySchema.parse(field);
    const author = capture(event, projectPath);
    try {
      await withProjectLock(author.projectPath, async () => {
        await upgradeAuthorDomainBeforeEdit(author.projectPath, author.assertCurrent);
        await author.assertCurrent();
        // quarantine-notify：mirror field:sync——判腐隔离事实推通知中心。
        const quarantined = toggleFieldLock(author.projectPath, parsedField);
        if (quarantined) notifyProjectQuarantined(author.projectPath, quarantined);
        return quarantined;
      });
    } finally {
      author.dispose();
    }
  });
}
