import { resolveEpisodeMetaForChapter } from '../../../../db/chapterChunkIndexer';
import { readPromiseAuthorDocument } from '../../../../foreshadow/promiseAuthorTarget';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import {
  assertQualifiedSourceReadsCurrent,
  qualifyDerived,
  qualifySource,
} from '../../../../fs/sourceObserver';
import { nativeSourceHash } from '../../nativeOperationTool';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeSourceUpdatePublication,
  PiNativeSourceUpdatePublicationInput,
} from '../types/publicContracts';
import { orderedChapterEpisodes, type SourceQualification } from '@closure/shared-contracts';
import { join, resolve } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createQuestionOperationBinding } from './questionOperationBinding';
import type { createHostReadContextQuestions } from './readContextQuestions';
import type { createReadSourceUpdatePublicationTx } from './readSourceUpdatePublicationTx';

export function createReadSourceUpdatePublication(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: {
    readQuestionOperationBindingInTx: ReturnType<
      typeof createQuestionOperationBinding
    >['readQuestionOperationBindingInTx'];
    readContextQuestions: ReturnType<typeof createHostReadContextQuestions>;
    readPublicationInTx: ReturnType<typeof createReadSourceUpdatePublicationTx>;
  },
) {
  const {
    actor,
    assertProject,
    ensureHost,
    mutable,
    nativeOwnerContext,
    nativeOwnerReaders,
    options,
    projectPath,
  } = kernel;
  const { captureOriginalRequestBookend, chapterRecord } = enhanced;
  const { readQuestionOperationBindingInTx, readContextQuestions, readPublicationInTx } = deps;
  const readSourceUpdatePublication = async (
    supplied:
      | PiNativeSourceUpdatePublicationInput
      | {
          expectedSource: import('@closure/shared-contracts').SourceRef;
          episodeId: string;
          generation: number;
        },
    captureFinalRead?: (assertCurrent: () => void, assertSourcesCurrent: () => void) => void,
    authorContext?: import('../../../../narrativeTime/scenePlanService').ScenePlanHostContext,
    work?: import('../../../../db/narrativeReadQualification').NarrativeReadWork,
  ): Promise<PiNativeSourceUpdatePublication> => {
    const input = structuredClone(supplied);
    const authorInput = 'expectedSource' in input ? input : undefined;
    const modelInput = 'operation' in input ? input : undefined;
    const expectedGeneration = modelInput?.expectedGeneration ?? {
      episodeId: authorInput!.episodeId,
      generation: authorInput!.generation,
    };
    assertProject(modelInput?.operation.projectPath ?? projectPath);
    const modelOccurrence = modelInput
      ? parseNativeLiveToolOccurrence(modelInput.toolOccurrence)
      : undefined;
    const allowedPublicationTool =
      modelOccurrence?.toolName === 'query_promise' ||
      modelOccurrence?.toolName === 'query_story' ||
      modelOccurrence?.toolName === 'recall_story' ||
      modelOccurrence?.toolName === 'inspect_plot';
    if (
      modelInput &&
      (!allowedPublicationTool || !/^[0-9a-f]{64}$/.test(modelInput.expectedContextSha256))
    )
      return sessionRefusal('native-publication-read-selector-invalid');
    if (
      !expectedGeneration.episodeId ||
      !Number.isSafeInteger(expectedGeneration.generation) ||
      expectedGeneration.generation < 1
    )
      return sessionRefusal('native-publication-read-selector-invalid');
    if (authorInput) {
      if (!authorContext || authorContext.source !== 'user')
        return sessionRefusal('native-publication-read-author-capture-required');
      await authorContext.assertCurrent();
      authorContext.signal?.throwIfAborted();
      work?.charge('sourceReads');
      readPromiseAuthorDocument(projectPath, authorInput.expectedSource);
    }
    const host = modelInput || work ? mutable.state : await ensureHost();
    if (!host || host.closed) return sessionRefusal('native-publication-read-live-owner-required');
    const nativeRead = modelInput
      ? await (async () => {
          const { operation } = modelInput;
          const occurrence = modelOccurrence!;
          const originalRead = captureOriginalRequestBookend({
            ...operation,
            toolOccurrence: occurrence,
          });
          const resolved = await readContextQuestions.resolve({
            operation,
            toolOccurrence: occurrence,
            expectedContextSha256: modelInput.expectedContextSha256,
          });
          if (resolved.status !== 'qualified')
            return sessionRefusal('native-publication-read-context-unavailable');
          return {
            operation,
            occurrence,
            originalRead,
            resolved,
            expectedContext: nativeSourceHash(resolved.context),
          };
        })()
      : undefined;
    const authorBasis = () => {
      if (!authorInput || !authorContext)
        return sessionRefusal('native-publication-read-author-capture-required');
      authorContext.signal?.throwIfAborted();
      work?.charge('sourceReads');
      const { document } = readPromiseAuthorDocument(projectPath, authorInput.expectedSource);
      const episodes = orderedChapterEpisodes(document.episode_outlines);
      if (!episodes) return sessionRefusal('native-publication-read-author-structure-unavailable');
      // A fixed author view needs only actual episode membership. This is deliberately
      // NOT a NativeReadContext: no original/answer/POV/T grant is constructed.
      return {
        workId: document.meta.id,
        h: { kind: 'whole-book-author-plan' as const },
        presentationOrder: { orderedEpisodeIds: episodes.map((row) => row.id) },
      };
    };
    const readers = nativeOwnerReaders,
      context = nativeOwnerContext(host);
    const takeAuthorInTx = (tx: BetterSqliteTransactionContext) => {
      if (
        mutable.state !== host ||
        mutable.closing ||
        mutable.restoreOwner ||
        host.closed ||
        host.runtime.services.isLatched()
      )
        return sessionRefusal('native-publication-read-author-owner-unavailable');
      assertProjectRestoreAdmissionOpen(projectPath);
      host.runtime.owner.guard(tx);
      return readPublicationInTx(host, tx, authorBasis(), {
        expectedGeneration,
        authorInput,
        work,
        nativeRead,
      });
    };
    const take = () =>
      withNativeReadonlySnapshot(projectPath, (tx) => {
        if (authorInput) return takeAuthorInTx(tx);
        if (!nativeRead || !modelInput)
          return sessionRefusal('native-publication-read-live-query-required');
        const { originalRead, operation, occurrence, expectedContext } = nativeRead;
        originalRead.assertCurrent();
        const read = readQuestionOperationBindingInTx(host, tx, operation, occurrence);
        const producer = read.liveProducer;
        if (!producer) return sessionRefusal('native-publication-read-live-query-required');
        const task = chapterRecord(tx, 'tasks', producer.toolTaskId);
        const params =
          isPlainObject(task) && isPlainObject(task.state) && isPlainObject(task.state.checkpoint)
            ? task.state.checkpoint.arguments
            : undefined;
        const validPublicationQuery =
          isPlainObject(params) &&
          (occurrence.toolName === 'query_story' ||
            (occurrence.toolName === 'query_promise' && params.projection === 'actual-progress') ||
            (occurrence.toolName === 'recall_story' &&
              (params.mode === undefined ||
                params.mode === 'search' ||
                params.mode === 'expand')) ||
            (occurrence.toolName === 'inspect_plot' &&
              (params.mode === 'promise' || params.mode === 'bundle') &&
              (params.promiseProjection === 'actual-progress' ||
                (isPlainObject(params.params) && params.params.projection === 'actual-progress'))));
        if (!validPublicationQuery) return sessionRefusal('native-publication-read-query-mismatch');
        const currentContext = readContextQuestions.resolveInTx(tx, {
          operation,
          toolOccurrence: occurrence,
          expectedContextSha256: modelInput.expectedContextSha256,
        });
        if (
          currentContext.status !== 'qualified' ||
          nativeSourceHash(currentContext.context) !== expectedContext
        )
          return sessionRefusal('native-publication-read-context-changed');
        return readPublicationInTx(host, tx, currentContext.context, {
          expectedGeneration,
          authorInput,
          work,
          nativeRead,
        });
      });
    const takeSources = () =>
      withNativeReadonlySnapshot(projectPath, (tx) => {
        if (authorInput) return takeAuthorInTx(tx);
        if (!nativeRead || !modelInput)
          return sessionRefusal('native-publication-read-live-query-required');
        const { resolved, expectedContext } = nativeRead;
        // The selected author's context remains source provenance. The live caller
        // above and the archive's completed-child/query proof keep their own identity.
        const currentContext = readContextQuestions.resolveInTx(tx, {
          operation: {
            projectPath,
            sessionId: resolved.context.sessionId,
            originalRequestId: resolved.context.originalRequestId,
          },
          expectedContextSha256: modelInput.expectedContextSha256,
        });
        if (
          currentContext.status !== 'qualified' ||
          nativeSourceHash(currentContext.context) !== expectedContext
        )
          return sessionRefusal('native-publication-read-context-changed');
        return readPublicationInTx(host, tx, currentContext.context, {
          expectedGeneration,
          authorInput,
          work,
          nativeRead,
        });
      });
    const captured = take(),
      pinned = nativeSourceHash(captured);
    const product: import('@closure/shared-contracts').SourceRef = {
      work: captured.artifact.packet.work,
      domain: 'world-generation',
      sourceId: expectedGeneration.episodeId,
      clock: 'source-generation',
      revision: `${expectedGeneration.generation}:published`,
      locator: {
        kind: 'world-generation',
        key: `${expectedGeneration.episodeId}#${expectedGeneration.generation}`,
      },
    };
    work?.charge('sourceReads');
    const qualification = await qualifyDerived({ projectPath, product });
    if (authorContext) {
      await authorContext.assertCurrent();
      authorContext.signal?.throwIfAborted();
    }
    if (
      qualification.status !== 'current' ||
      nativeSourceHash(qualification.product) !== nativeSourceHash(product)
    )
      return sessionRefusal('native-publication-read-derived-not-current');
    const qualifications: SourceQualification[] = qualification.dependencies.map(
      (item) => item.qualification,
    );
    const refs = new Map(
      captured.artifact.packet.selections
        .flatMap((item) => item.sourceRefs)
        .map((ref) => [nativeSourceHash(ref), ref]),
    );
    for (const ref of refs.values()) {
      work?.charge('sourceReads');
      const qualified = await qualifySource({ projectPath, ref });
      if (authorContext) {
        await authorContext.assertCurrent();
        authorContext.signal?.throwIfAborted();
      }
      if (qualified.status !== 'current')
        return sessionRefusal('native-publication-read-source-not-current');
      qualifications.push(qualified);
    }
    work?.charge('sourceReads');
    const mapping = await resolveEpisodeMetaForChapter(projectPath, captured.selected.chapterId);
    if (
      mapping.episodeId !== captured.selected.episodeId ||
      mapping.episodeIndex !== captured.selected.episodeIndex
    )
      return sessionRefusal('native-publication-read-mapping-changed');
    const assertSourcesCurrent = () => {
      for (const _qualification of qualifications) work?.charge('sourceReads');
      assertQualifiedSourceReadsCurrent(qualifications);
      for (const file of captured.artifact.files) {
        work?.charge('sourceReads');
        if (
          nativeSourceHash(
            readNativeConsumedFile(
              join(projectPath, 'chapters', `${file.chapterId}.md`),
              projectPath,
            ).source,
          ) !== nativeSourceHash(file.source)
        )
          return sessionRefusal('native-publication-read-chapter-drift');
      }
      if (nativeSourceHash(takeSources()) !== pinned)
        return sessionRefusal('native-publication-read-native-facts-changed');
    };
    const assertCurrent = () => {
      assertSourcesCurrent();
      if (!authorInput && nativeSourceHash(take()) !== pinned)
        return sessionRefusal('native-publication-read-native-facts-changed');
    };
    if (authorContext) {
      await authorContext.assertCurrent();
      authorContext.signal?.throwIfAborted();
    }
    assertCurrent();
    captureFinalRead?.(assertCurrent, assertSourcesCurrent);
    return {
      operation: captured.completion.operation,
      packetHash: captured.completion.packetHash,
      originalEntryId: String(captured.original.entry.id),
      chapterId: captured.selected.chapterId,
      episodeId: captured.generation.episodeId,
      generation: captured.generation.generation,
      product,
      qualification,
      answers: captured.completion,
      publication: captured.publication,
      ...(captured.params.sourceAnnotations === undefined
        ? {}
        : { sourceAnnotations: captured.params.sourceAnnotations }),
    };
  };
  return readSourceUpdatePublication;
}
