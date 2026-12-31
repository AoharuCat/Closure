import path from 'node:path';
import {
  projectDocumentSchema,
  requireProjectDocumentLenient,
  type CreativeFieldKey,
  type ProjectFieldPatch,
  type SourceRef,
} from '@closure/shared-contracts';
import type { FieldSkip, OnFieldEditedOptions } from '../../sync';
import type { ProjectDocument } from '@closure/storage-engine/sync/projectMigrations';
import { effectApplied } from './effectEvidence';
import type { ToolHandlerContext, ToolExecuteResponse } from './types';

type FieldEditSyncPort = {
  prepareOnFieldEdited?: typeof import('../../sync').prepareOnFieldEdited;
  onFieldEdited: typeof import('../../sync').onFieldEdited;
  loadProjectReadonly?: typeof import('../../sync').loadProjectReadonly;
  prepareProjectSave?: typeof import('../../sync').prepareProjectSave;
  FIELD_TO_KEY?: typeof import('../../sync').FIELD_TO_KEY;
};

type FieldPatchesSyncPort = {
  prepareFieldPatchesWithSkipped?: typeof import('../../sync').prepareFieldPatchesWithSkipped;
  applyFieldPatchesWithSkipped: typeof import('../../sync').applyFieldPatchesWithSkipped;
};

function parseDocOrThrow(doc: unknown): ProjectDocument {
  const checked = projectDocumentSchema.safeParse(doc);
  if (!checked.success) throw checked.error;
  return checked.data;
}

function optionalSyncExport<T extends Record<string, unknown>, K extends keyof T>(
  sync: T,
  key: K,
): T[K] | undefined {
  try {
    return key in sync ? sync[key] : undefined;
  } catch {
    return undefined;
  }
}

/** Run pure in-memory domain/lock/schema/save prep before `markStarted()` so rejections stay `failed-no-effect`. */
export function commitPreparedFieldEdit(
  sync: FieldEditSyncPort,
  projectDir: string,
  field: CreativeFieldKey,
  data: unknown,
  options: OnFieldEditedOptions,
  markStarted: () => void,
): void {
  const prepareOnFieldEdited = optionalSyncExport(sync, 'prepareOnFieldEdited');
  if (typeof prepareOnFieldEdited === 'function') {
    const prepared = prepareOnFieldEdited(projectDir, field, data, options);
    markStarted();
    prepared.commit();
    return;
  }
  markStarted();
  sync.onFieldEdited(projectDir, field, data, options);
}

/** Preflight all field edits (and combined document save) before `markStarted()`. */
export function commitPreparedMultiFieldEdits(
  sync: FieldEditSyncPort,
  projectDir: string,
  edits: ReadonlyArray<{
    readonly field: CreativeFieldKey;
    readonly data: unknown;
    readonly options: OnFieldEditedOptions;
  }>,
  markStarted: () => void,
): void {
  if (edits.length === 0) return;
  if (edits.length === 1) {
    const first = edits[0]!;
    commitPreparedFieldEdit(sync, projectDir, first.field, first.data, first.options, markStarted);
    return;
  }
  const prepareOnFieldEdited = optionalSyncExport(sync, 'prepareOnFieldEdited');
  if (typeof prepareOnFieldEdited === 'function') {
    const firstPrepared = prepareOnFieldEdited(
      projectDir,
      edits[0]!.field,
      edits[0]!.data,
      edits[0]!.options,
    );
    for (let i = 1; i < edits.length; i += 1) {
      prepareOnFieldEdited(projectDir, edits[i]!.field, edits[i]!.data, edits[i]!.options);
    }
    const loadProjectReadonly = optionalSyncExport(sync, 'loadProjectReadonly');
    const prepareProjectSave = optionalSyncExport(sync, 'prepareProjectSave');
    const fieldToKey = optionalSyncExport(sync, 'FIELD_TO_KEY');
    if (typeof loadProjectReadonly === 'function' && typeof prepareProjectSave === 'function') {
      const base = loadProjectReadonly(projectDir);
      if (base) {
        const combined = structuredClone(base) as Record<string, unknown>;
        for (const edit of edits) {
          const docKey = fieldToKey
            ? fieldToKey[edit.field]
            : edit.field === 'outline'
              ? 'outline_v2'
              : edit.field;
          if (docKey) combined[docKey] = edit.data;
        }
        prepareProjectSave(projectDir, parseDocOrThrow(combined));
      }
    }
    markStarted();
    firstPrepared.commit();
    for (let i = 1; i < edits.length; i += 1) {
      sync.onFieldEdited(projectDir, edits[i]!.field, edits[i]!.data, edits[i]!.options);
    }
    return;
  }
  markStarted();
  for (const edit of edits) sync.onFieldEdited(projectDir, edit.field, edit.data, edit.options);
}

/** Delegate to single-source `prepareFieldPatchesWithSkipped` before `markStarted()`, with mock fallback. */
export function preflightAndApplyFieldPatches(
  sync: FieldPatchesSyncPort,
  projectDir: string,
  fieldPatch: ProjectFieldPatch,
  markStarted: () => void,
  options?: { readonly failOnSkipped?: (skipped: FieldSkip[]) => Error },
): { applied: ProjectDocument; skipped: FieldSkip[] } {
  const prepareFieldPatchesWithSkipped = optionalSyncExport(sync, 'prepareFieldPatchesWithSkipped');
  if (typeof prepareFieldPatchesWithSkipped === 'function') {
    const prepared = prepareFieldPatchesWithSkipped(projectDir, fieldPatch, options);
    markStarted();
    return prepared.commit();
  }
  markStarted();
  return sync.applyFieldPatchesWithSkipped(projectDir, fieldPatch);
}

const FIELDS = {
  promise_ledger_update: 'promise_registry',
  asset_cards_update: 'asset_cards',
  creative_brief_update: 'creative_brief',
  creative_preferences_update: 'creative_preferences',
  growth_curve_update: 'growth_curve',
  pacing_curve_update: 'pacing_curve',
  episode_outlines_update: 'episode_outlines',
} as const satisfies Record<string, CreativeFieldKey>;
type FieldTool = keyof typeof FIELDS;
export type NativeCreativeFieldProjection =
  | { readonly ok: false; readonly output: string; readonly reason?: string }
  | {
      readonly ok: true;
      readonly data: unknown;
      readonly output: string;
      readonly metadata?: Record<string, unknown>;
    };

/** Existing native/grant/lock/producer protocol; the callback only projects the current field. */
export async function applyNativeCreativeField(
  ctx: ToolHandlerContext,
  toolId: FieldTool,
  project: () => Promise<NativeCreativeFieldProjection>,
): Promise<ToolExecuteResponse> {
  let started = false;
  try {
    ctx.abort.throwIfAborted();
    const {
      assertNativeChapterSourceCurrent,
      nativeChapterCreativeMutations,
      readNativeChapterProjectDocumentWithSha,
    } = await import('../../runtime/nativeChapterSourceReceipt');
    const native = await assertNativeChapterSourceCurrent(ctx.projectDir);
    if (!native || native.toolId !== toolId)
      throw new Error('workbench-field-native-occurrence-required');
    const { nativeSourceHash, parseNativeToolProducer } = await import(
      '../../runtime/piDurable/nativeOperationTool'
    );
    // Read the actual main-only producer, not a model-supplied receipt/envelope.
    const producer = parseNativeToolProducer(JSON.stringify(native));
    const reference = ctx.nativeTurnReference;
    if (
      !reference?.toolOccurrence ||
      reference.sessionId !== ctx.sessionId ||
      producer.requestId !== reference.originalRequestId ||
      !producer.toolOccurrence ||
      nativeSourceHash(reference.toolOccurrence) !== nativeSourceHash(producer.toolOccurrence) ||
      path.resolve(native.operation.projectPath) !== path.resolve(ctx.projectDir)
    )
      throw new Error('workbench-field-original-mismatch');
    // The central shell adapter forces autoApply. It is only transport selection;
    // every other operand must still match the actual immutable native call.
    const operands = { ...ctx.params };
    if (
      producer.params === null ||
      Array.isArray(producer.params) ||
      typeof producer.params !== 'object'
    )
      throw new Error('workbench-field-params-invalid');
    if (Object.hasOwn(producer.params, 'autoApply')) operands.autoApply = producer.params.autoApply;
    else delete operands.autoApply;
    if (nativeSourceHash(operands) !== producer.paramsHash)
      throw new Error('workbench-field-params-mismatch');
    const { nativeDialoguePorts: ports } = await import(
      '../../runtime/piDurable/dialogueHostRegistry'
    );
    if (
      !ports.readNativeOperationSourceRevisions ||
      !ports.assertNativeWorkbenchEffect ||
      !ports.prepareNativeWorkbenchEffect
    )
      throw new Error('workbench-field-native-port-unavailable');
    const revisions = await ports.readNativeOperationSourceRevisions({
      operation: native.operation,
    });
    if (
      !revisions.native_chapter_source_basis ||
      !revisions.native_chapter_source_basis_sha256 ||
      revisions['closure.operation-source-validation'] !== 'required'
    )
      throw new Error('workbench-field-original-source-basis-required');
    const field = FIELDS[toolId];
    const effectInput = {
      projectPath: ctx.projectDir,
      sessionId: ctx.sessionId,
      originalRequestId: reference.originalRequestId,
      effect: {
        taskId: reference.originalRequestId,
        toolId,
        targets: [{ domain: 'field' as const, id: field }],
      },
    };
    const qualify = async () => {
      ctx.abort.throwIfAborted();
      await ports.assertNativeWorkbenchEffect!(effectInput);
    };
    await qualify();
    await ports.prepareNativeWorkbenchEffect(effectInput);
    const { withWorkbenchWriteGuard } = await import(
      '@closure/shell-core/core/workbenchWriteGuard'
    );
    const { withProjectLock } = await import('@closure/storage-engine/fs/projectWriteLock');
    const { resolveProjectWorkIdentity, observeSourceLive, reportSourceObservation } = await import(
      '../../fs/sourceObserver'
    );
    return await withWorkbenchWriteGuard(ctx.projectDir, qualify, () =>
      withProjectLock(ctx.projectDir, async () => {
        await native.assertCurrent();
        const work = resolveProjectWorkIdentity(ctx.projectDir);
        if (!work.ok) throw new Error(`workbench-field-work-unavailable:${work.errorKind}`);
        const beforeDocument = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
        const before = beforeDocument.doc;
        // Refuse malformed input before onFieldEdited's legacy quarantine/bootstrap lane.
        const validated = requireProjectDocumentLenient(before, 'applyNativeCreativeField');
        // Its existing schema may normalize the field being edited (for example
        // a legacy growth-curve Record). It must not normalize unrelated content.
        const outsideEditedField = (doc: Record<string, unknown>) => {
          const rest = { ...doc };
          delete rest[field];
          if (rest.field_metadata && typeof rest.field_metadata === 'object') {
            const metadata = { ...(rest.field_metadata as Record<string, unknown>) };
            delete metadata[field];
            rest.field_metadata = metadata;
          }
          return rest;
        };
        if (
          nativeSourceHash(outsideEditedField(validated)) !==
          nativeSourceHash(outsideEditedField(before))
        )
          throw new Error('workbench-field-project-normalization-required');
        if (validated.field_metadata?.[field]?.locked)
          throw new Error(`workbench-field-locked:${field}`);
        const projection = await project();
        if (!projection.ok) {
          return {
            title: toolId,
            output: projection.output,
            isError: true,
            metadata: {
              ok: false,
              applied: false,
              reason: projection.reason ?? 'projection-refused',
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          };
        }
        const docValidation = projectDocumentSchema.safeParse({
          ...before,
          [field]: projection.data,
        });
        if (!docValidation.success) {
          return {
            title: toolId,
            output: `修改被拒，尚未执行写入（项目设定整体契约校验未通过）：${docValidation.error.message}`,
            isError: true,
            metadata: {
              ok: false,
              applied: false,
              reason: 'document-schema-invalid',
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          };
        }
        const sync = await import('../../sync');
        await qualify();
        await native.assertCurrent();
        // No async seam between the final guard, before observation and actual writer.
        if (
          nativeSourceHash(readNativeChapterProjectDocumentWithSha(ctx.projectDir).doc) !==
          nativeSourceHash(before)
        )
          throw new Error('workbench-field-before-write-drift');
        commitPreparedFieldEdit(
          sync,
          ctx.projectDir,
          field,
          projection.data,
          { source: 'agent', reason: '工作台授权字段修改' },
          () => {
            native.markEffectStarted();
            started = true;
          },
        );
        const afterDocument = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
        const after = afterDocument.doc;
        const mutation = nativeChapterCreativeMutations(field, before, after, {
          before: beforeDocument,
          after: afterDocument,
        });
        await native.recordSourceMutation(mutation);
        const sourceObservations: SourceRef[] = [];
        for (const identity of [
          { work: work.identity, domain: 'creative-field' as const, sourceId: field },
          { work: work.identity, domain: 'project-document' as const, sourceId: 'project.yaml' },
        ]) {
          const observed = observeSourceLive(ctx.projectDir, identity);
          if (!observed.ok)
            throw new Error(`workbench-field-post-observation-unavailable:${observed.errorKind}`);
          reportSourceObservation({ ...observed.observation, channel: 'tool-write' });
          sourceObservations.push(observed.observation.ref);
        }
        await qualify();
        await native.assertCurrent();
        return {
          title: toolId,
          output: projection.output,
          metadata: {
            ...projection.metadata,
            ok: true,
            applied: true,
            nativeChapterSourceMutation: mutation,
            sourceObservations,
          },
          ...effectApplied(`workbench:${toolId}`),
        };
      }),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      title: toolId,
      output: started
        ? `修改可能已写入，但完成凭据或来源核验未完成：${reason}。请核对当前内容与原任务记录；不要自动重复执行。`
        : `修改被拒，尚未执行写入：${reason}。`,
      metadata: {
        ok: false,
        type: started ? 'workbench-effect-partial' : 'workbench-effect-refused',
        reason,
        ...(started
          ? { nativeChapterSourceMutationUncertain: true, possiblePartialEffect: true }
          : { applied: false, nativeLeafDisposition: { status: 'failed-no-effect' } }),
      },
    };
  }
}
