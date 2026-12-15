import path from 'node:path';
import {
  projectDocumentSchema,
  type CreativeFieldKey,
  type SourceRef,
} from '@closure/shared-contracts';
import { effectApplied } from './effectEvidence';
import type { ToolHandlerContext, ToolExecuteResponse } from './types';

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
  | { readonly ok: false; readonly output: string }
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
    const { withWorkbenchWriteGuard } = await import('../../runtime/piDurable/workbenchWriteGuard');
    const { withProjectLock } = await import('../../fs/projectWriteLock');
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
        const validated = projectDocumentSchema.parse(before);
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
              reason: 'projection-refused',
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
        const { prepareOnFieldEdited, onFieldEdited } = await import('../../sync');
        await qualify();
        await native.assertCurrent();
        // No async seam between the final guard, before observation and actual writer.
        if (
          nativeSourceHash(readNativeChapterProjectDocumentWithSha(ctx.projectDir).doc) !==
          nativeSourceHash(before)
        )
          throw new Error('workbench-field-before-write-drift');
        const editOptions = {
          source: 'agent' as const,
          reason: '工作台授权字段修改',
        };
        if (typeof prepareOnFieldEdited === 'function') {
          // Run all pure in-memory domain/lock/schema/save preparations before marking effect
          // started so pre-write rejections settle as failed-no-effect rather than unknown.
          const prepared = prepareOnFieldEdited(
            ctx.projectDir,
            field,
            projection.data,
            editOptions,
          );
          native.markEffectStarted();
          started = true;
          prepared.commit();
        } else {
          native.markEffectStarted();
          started = true;
          onFieldEdited(ctx.projectDir, field, projection.data, editOptions);
        }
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
