import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import type { PiNativeConsumedFileState } from '@closure/shared-contracts';
import {
  resolveProjectWorkIdentity,
  sourceLifecycleReadPort,
  sourceObserverPort,
} from '../fs/sourceObserver';
import { isChapterFinalLandingReady } from '@closure/shared-contracts/server';
import path from 'node:path';
import { planAutoCreateChapter, type ChapterAcceptArtifact } from '@closure/shared-contracts';
import { acceptChapterCandidate, loadProject, prepareProjectSave } from '../sync';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { withWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';
import { nativeDialoguePorts } from '../runtime/piDurable/dialogueHostRegistry';
import { currentNativeToolOccurrence } from '../runtime/piDurable/nativeOperationTool';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { parseNativeOperationSnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  nativeChapterCandidateMutation,
  readNativeChapterProjectDocumentWithSha,
  type NativeChapterProjectDocumentRead,
} from '../runtime/nativeChapterSourceReceipt';
import { chapterWriteHandler } from './toolHandlers/chapterHandlers';
import type { ToolHandler } from './toolHandlers/types';
import type { PiNativeEnhancedGoalRunInput } from '@closure/shared-contracts';

/**
 * Single-source derivation of `novel.chapters[i].episodeRefs` and `sceneSpanBindings`
 * for an episode from `project.yaml`'s `episode_outlines` & `scene_graph`.
 * Shared by `acceptNativeChapterCandidateHandler` and Opening Arena auto-chapter adopt.
 */
export function deriveChapterEpisodeAndSceneBindings(
  project:
    | {
        readonly episode_outlines?: ReadonlyArray<{
          readonly id?: string;
          readonly index?: number;
          readonly sceneRefs?: readonly string[];
        }>;
        readonly scene_graph?: {
          readonly nodes?: ReadonlyArray<{
            readonly id?: string;
            readonly episodeId?: string;
            readonly presentationOrder?: { readonly chapter?: number; readonly pos?: number };
            readonly presentationSpans?: ReadonlyArray<{
              readonly episodeId?: string;
              readonly pos?: number;
            }>;
          }>;
        };
      }
    | null
    | undefined,
  episodeId: string | undefined,
): {
  readonly episodeRefs?: string[];
  readonly sceneSpanBindings?: Array<{
    readonly sceneId: string;
    readonly spanPos?: number;
    readonly spanRole?: 'start' | 'continue' | 'close';
  }>;
} {
  const cleanEpId = typeof episodeId === 'string' ? episodeId.trim() : '';
  if (!cleanEpId) return {};

  const sceneNodes = Array.isArray(project?.scene_graph?.nodes) ? project!.scene_graph!.nodes! : [];
  const episodeOutline = Array.isArray(project?.episode_outlines)
    ? project!.episode_outlines!.find((ep) => ep?.id === cleanEpId)
    : undefined;

  const seenSceneIds = new Set<string>();
  const sceneSpanBindings: Array<{
    readonly sceneId: string;
    readonly spanPos?: number;
    readonly spanRole?: 'start' | 'continue' | 'close';
  }> = [];

  for (const node of sceneNodes) {
    if (!node || typeof node.id !== 'string' || !node.id.trim()) continue;
    const spans = Array.isArray(node.presentationSpans) ? node.presentationSpans : [];
    const spanIdx = spans.findIndex(
      (s: { readonly episodeId?: string } | null | undefined) => s?.episodeId === cleanEpId,
    );
    if (spanIdx >= 0) {
      seenSceneIds.add(node.id);
      const span = spans[spanIdx]!;
      const spanRole: 'start' | 'continue' | 'close' | undefined =
        spans.length <= 1
          ? undefined
          : spanIdx === 0
            ? 'start'
            : spanIdx === spans.length - 1
              ? 'close'
              : 'continue';
      sceneSpanBindings.push({
        sceneId: node.id,
        ...(typeof span.pos === 'number' && span.pos >= 0 ? { spanPos: span.pos } : {}),
        ...(spanRole ? { spanRole } : {}),
      });
      continue;
    }
    if (node.episodeId === cleanEpId) {
      seenSceneIds.add(node.id);
      const pos = node.presentationOrder?.pos;
      sceneSpanBindings.push({
        sceneId: node.id,
        ...(typeof pos === 'number' && pos >= 0 ? { spanPos: pos } : {}),
      });
    }
  }

  for (const refId of episodeOutline?.sceneRefs ?? []) {
    const cleanRef = typeof refId === 'string' ? refId.trim() : '';
    if (!cleanRef || seenSceneIds.has(cleanRef)) continue;
    seenSceneIds.add(cleanRef);
    sceneSpanBindings.push({ sceneId: cleanRef, spanPos: sceneSpanBindings.length });
  }

  return {
    episodeRefs: [cleanEpId],
    ...(sceneSpanBindings.length > 0 ? { sceneSpanBindings } : {}),
  };
}

/** Internal programmatic purpose only. Not registered in the model's tool registry. */
export const acceptNativeChapterCandidateHandler: ToolHandler = async ({
  params,
  projectDir: projectPath,
  sessionId,
  abort,
  nativeTurnReference,
}) => {
  const sourceOccurrence = currentNativeToolOccurrence();
  if (
    !sourceOccurrence ||
    sourceOccurrence.toolId !== 'accept_chapter_candidate' ||
    sourceOccurrence.paramsHash !== nativeSourceHash(params) ||
    sourceOccurrence.operation.projectPath !== projectPath
  )
    throw new Error('native-chapter-operation:ordinary-occurrence-required');
  const revisions = await nativeDialoguePorts.readNativeOperationSourceRevisions!({
    operation: sourceOccurrence.operation,
  });
  if (!revisions.native_chapter_source_basis || !revisions.native_chapter_source_basis_sha256)
    throw new Error('native-chapter-operation:source-basis-required');
  const operationSnapshot = parseNativeOperationSnapshot(revisions['closure.operation']);
  if (
    !['discussion', 'execution'].includes(
      operationSnapshot.roles['chain-mutation']?.permissionMode ?? '',
    )
  )
    throw new Error('native-chapter-operation:readonly-source-cap');
  const original = operationSnapshot.parentOperation;
  const manual =
    operationSnapshot.rootKind === 'manual-chapter'
      ? await nativeDialoguePorts.readNativeManualChapter?.({
          operation: sourceOccurrence.operation,
        })
      : undefined;
  if (manual) {
    if (
      manual.author.operation.sessionId !== sessionId ||
      manual.author.operation.projectPath !== projectPath ||
      manual.cancelled ||
      manual.result ||
      params.chapterId !== manual.chapterId ||
      nativeSourceHash(params.createPlan ?? null) !== nativeSourceHash(manual.createPlan ?? null) ||
      (manual.createPlan && params.episodeId !== manual.request.episodeId)
    )
      throw new Error('native-chapter-operation:manual-original-mismatch');
  } else if (
    !nativeTurnReference?.toolOccurrence ||
    !original?.toolOccurrence ||
    original.toolOccurrence.toolName !== 'write_chapter' ||
    original.operation.sessionId !== sessionId ||
    nativeSourceHash(original.operation) !==
      nativeSourceHash({
        projectPath,
        sessionId,
        originalRequestId: nativeTurnReference.originalRequestId,
      }) ||
    nativeSourceHash(original.toolOccurrence) !==
      nativeSourceHash(nativeTurnReference.toolOccurrence)
  )
    throw new Error('native-chapter-operation:ordinary-original-mismatch');
  const candidate: ChapterAcceptArtifact = {
    chapterId: params.chapterId as string,
    runId: params.runId as string,
    candidate: params.candidate as ChapterAcceptArtifact['candidate'],
    ...(params.storyDecisions === undefined
      ? {}
      : { storyDecisions: params.storyDecisions as ChapterAcceptArtifact['storyDecisions'] }),
  };
  if (
    !candidate.chapterId ||
    !candidate.runId ||
    typeof candidate.candidate?.content !== 'string' ||
    !candidate.candidate.content.trim()
  )
    throw new Error('native-chapter-operation:candidate-invalid');
  const createPlan = params.createPlan as
    | NonNullable<ReturnType<typeof planAutoCreateChapter>>
    | undefined;
  const checkpoint = await nativeDialoguePorts.readNativeChapterCheckpoint!({
    projectPath,
    parentSessionId: sessionId,
    expectedRunId: candidate.runId,
    forCancellation: true,
  });
  const snapshot = checkpoint?.snapshot as
    | { status?: string; artifacts?: Record<string, unknown> }
    | undefined;
  const enhanced = params.nativeEnhanced as
    | { ref: PiNativeEnhancedGoalRunInput['ref']; candidateSha256: string }
    | undefined;
  const savedCandidate = snapshot?.artifacts?.chapter_accept as ChapterAcceptArtifact | undefined;
  let previousBindingSha256: string | undefined;
  const qualifyEnhanced = async () => {
    if (!enhanced) return undefined;
    const qualified = await nativeDialoguePorts.qualifyNativeEnhancedChapterCandidate!({
      ref: enhanced.ref,
      candidateSha256: enhanced.candidateSha256,
    });
    const data = qualified.data;
    if (
      nativeSourceHash(enhanced.ref.operation) !== nativeSourceHash(sourceOccurrence.operation) ||
      nativeSourceHash(data) !== enhanced.candidateSha256 ||
      typeof data.title !== 'string' ||
      typeof data.content !== 'string' ||
      Object.keys(data).some((key) => !['title', 'content', 'wordCount'].includes(key)) ||
      candidate.candidate.title !== data.title ||
      candidate.candidate.content !== data.content ||
      (data.wordCount !== undefined && candidate.candidate.wordCount !== data.wordCount) ||
      !savedCandidate ||
      savedCandidate.chapterId !== candidate.chapterId ||
      savedCandidate.runId !== candidate.runId ||
      nativeSourceHash(savedCandidate.storyDecisions ?? null) !==
        nativeSourceHash(candidate.storyDecisions ?? null)
    )
      throw new Error('native-chapter-operation:enhanced-candidate-mismatch');
    const bindingSha256 = nativeSourceHash(qualified.previousPublication ?? null);
    if (previousBindingSha256 !== undefined && previousBindingSha256 !== bindingSha256)
      throw new Error('native-chapter-operation:previous-publication-changed');
    previousBindingSha256 = bindingSha256;
    return qualified;
  };
  const qualifiedEnhanced = await qualifyEnhanced();
  const enhancedData = qualifiedEnhanced?.data;
  // Only the host's durable confirmed history can issue this binding. Params
  // carry no receipt or caller-selected previous candidate.
  const previousPublication = qualifiedEnhanced?.previousPublication;
  if (
    !checkpoint ||
    !snapshot ||
    nativeSourceHash(checkpoint.operation) !== nativeSourceHash(sourceOccurrence.operation) ||
    (!enhanced && snapshot?.status !== 'completed' && !isChapterFinalLandingReady(snapshot)) ||
    (!enhanced &&
      nativeSourceHash(snapshot.artifacts?.chapter_accept ?? null) !==
        nativeSourceHash(candidate)) ||
    nativeSourceHash(snapshot.artifacts?.chapter_creation_plan ?? null) !==
      nativeSourceHash(createPlan ?? null)
  )
    throw new Error('native-chapter-operation:durable-candidate-mismatch');
  const work = resolveProjectWorkIdentity(projectPath);
  if (!work.ok)
    throw new Error(`native-chapter-operation:work-identity-unavailable:${work.errorKind}`);
  const taskId =
    manual?.author.operation.originalRequestId ?? original!.operation.originalRequestId;
  const effects = [
    {
      taskId,
      toolId: 'accept_chapter_candidate',
      targets: [{ domain: 'chapter' as const, id: candidate.chapterId }],
    },
    ...(createPlan
      ? [
          {
            taskId,
            toolId: 'chapter_write',
            targets: [{ domain: 'chapter' as const, id: candidate.chapterId }],
          },
        ]
      : []),
    ...(candidate.storyDecisions?.length
      ? [
          {
            taskId,
            toolId: 'accept_chapter_candidate',
            targets: [{ domain: 'field' as const, id: 'story_decisions' }],
          },
        ]
      : []),
  ];
  const qualify = async () => {
    abort.throwIfAborted();
    await sourceOccurrence.assertCurrent();
    await qualifyEnhanced();
    for (const effect of effects)
      await nativeDialoguePorts.assertNativeWorkbenchEffect!({
        projectPath,
        sessionId,
        originalRequestId: taskId,
        effect,
      });
  };
  await qualify();
  await nativeDialoguePorts.prepareNativeWorkbenchEffect!({
    projectPath,
    sessionId,
    originalRequestId: taskId,
    effect: effects[0],
  });
  return withWorkbenchWriteGuard(projectPath, qualify, () =>
    withProjectLock(projectPath, async () => {
      await qualify();
      if (createPlan && !previousPublication) {
        const project = loadProject(projectPath);
        if (!project) throw new Error('native-chapter-operation:author-project-unavailable');
        const fresh = planAutoCreateChapter({
          episodeId: params.episodeId as string,
          episodeOutlines: project.episode_outlines,
          novelChapters: project.novel?.chapters,
        });
        if (!fresh || nativeSourceHash(fresh) !== nativeSourceHash(createPlan))
          throw new Error('native-chapter-operation:create-plan-drift');
      }
      const occurrence = sourceOccurrence;
      await occurrence.assertCurrent();
      const beforeDocument = readNativeChapterProjectDocumentWithSha(projectPath);
      const beforeProject = beforeDocument.doc;
      const project = loadProject(projectPath);
      if (!project) throw new Error('native-chapter-operation:author-project-unavailable');
      const registered = project.novel?.chapters?.find(
        (chapter) => chapter.id === candidate.chapterId,
      );
      const relativePath =
        registered?.sections?.[0]?.content_file ??
        (createPlan ? `chapters/${candidate.chapterId}.md` : undefined);
      if (!relativePath) throw new Error('native-chapter-operation:author-chapter-unavailable');
      const target = path.resolve(projectPath, relativePath);
      assertWithinProject(projectPath, target);
      const readWrittenFile = (expected: Buffer) => {
        const actual = readNativeConsumedFile(target, projectPath);
        if (actual.bytes === null || !actual.bytes.equals(expected))
          throw new Error('native-chapter-operation:written-file-changed');
        return { bytes: actual.bytes, source: actual.source };
      };
      const beforeFile = readNativeConsumedFile(target, projectPath);
      const beforeFileBytes = beforeFile.bytes;
      if (previousPublication) {
        const previous = previousPublication.receipt as {
          metadata?: { chapterId?: unknown; runId?: unknown; relativePath?: unknown };
        };
        if (
          !registered ||
          previous.metadata?.chapterId !== candidate.chapterId ||
          previous.metadata.runId !== candidate.runId ||
          previous.metadata.relativePath !== relativePath ||
          (createPlan && createPlan.stem !== candidate.chapterId)
        )
          throw new Error('native-chapter-operation:previous-publication-target-mismatch');
        const checked = await nativeDialoguePorts.readNativeEnhancedChapterPublication!({
          ref: enhanced!.ref,
          ...previousPublication,
        });
        if (
          checked.status !== 'confirmed' ||
          nativeSourceHash(checked.receipt) !== nativeSourceHash(previousPublication.receipt)
        )
          throw new Error('native-chapter-operation:previous-publication-unconfirmed');
        if (
          nativeSourceHash(readNativeChapterProjectDocumentWithSha(projectPath).source) !==
            nativeSourceHash(beforeDocument.source) ||
          nativeSourceHash(readNativeConsumedFile(target, projectPath).source) !==
            nativeSourceHash(beforeFile.source)
        )
          throw new Error('native-chapter-operation:revision-baseline-changed');
      }
      if (!registered) {
        if (beforeFileBytes !== null)
          throw new Error('native-chapter-operation:create-file-conflict');
        if (!createPlan || createPlan.stem !== candidate.chapterId)
          throw new Error('native-chapter-operation:author-create-plan-unavailable');
        const created = await chapterWriteHandler({
          params: { chapterId: candidate.chapterId, content: candidate.candidate.content },
          projectDir: projectPath,
          sessionId,
          abort: abort,
        });
        if (created.output.startsWith('Error:'))
          throw new Error('native-chapter-operation:author-create-failed');
        const createdFile = readNativeConsumedFile(target, projectPath);
        if (createdFile.bytes === null)
          throw new Error('native-chapter-operation:created-file-unavailable');
        const createdFileBytes = createdFile.bytes;
        const matchedEpisodeId =
          (typeof params.episodeId === 'string' && params.episodeId.trim()) ||
          project.episode_outlines?.find((ep) => ep.index === createPlan.episodeIndex)?.id;
        const chapterBindings = deriveChapterEpisodeAndSceneBindings(project, matchedEpisodeId);
        project.novel ??= { chapters: [], story_decisions: [] };
        project.novel.chapters.push({
          id: candidate.chapterId,
          title: createPlan.title,
          sort_order: createPlan.episodeIndex,
          status: 'draft',
          ...(chapterBindings.episodeRefs ? { episodeRefs: chapterBindings.episodeRefs } : {}),
          ...(chapterBindings.sceneSpanBindings
            ? { sceneSpanBindings: chapterBindings.sceneSpanBindings }
            : {}),
          sections: [
            { id: `${candidate.chapterId}-section`, sort_order: 0, content_file: relativePath },
          ],
        });
        await occurrence.assertCurrent();
        const registrationBeforeDocument = readNativeChapterProjectDocumentWithSha(projectPath);
        project.meta.version = (project.meta.version ?? 0) + 1;
        project.meta.updated_at = new Date().toISOString();
        const prepared = prepareProjectSave(projectPath, project);
        sourceOccurrence.markEffectStarted();
        prepared.commit();
        const registrationAfterDocument = readNativeChapterProjectDocumentWithSha(projectPath);
        const registrationAfterFile = readWrittenFile(createdFileBytes);
        await sourceOccurrence.recordSourceMutation(
          nativeChapterCandidateMutation({
            chapterId: candidate.chapterId,
            relativePath,
            before: {
              project: registrationBeforeDocument.doc,
              fileBytes: createdFileBytes,
              fileSource: createdFile.source,
            },
            after: {
              project: registrationAfterDocument.doc,
              fileBytes: registrationAfterFile.bytes,
              fileSource: registrationAfterFile.source,
            },
            document: { before: registrationBeforeDocument, after: registrationAfterDocument },
          }),
        );
      }
      await occurrence.assertCurrent();
      let expectedDocument = readNativeChapterProjectDocumentWithSha(projectPath).source;
      let expectedFile = readNativeConsumedFile(target, projectPath).source;
      let segmentBeforeDocument: NativeChapterProjectDocumentRead | undefined;
      let segmentBeforeFile: PiNativeConsumedFileState | undefined;
      // Revision changes this chapter without re-appending confirmed first-publication story decisions.
      const transition = await acceptChapterCandidate(
        projectPath,
        candidate.chapterId,
        candidate.runId,
        candidate.candidate,
        previousPublication ? undefined : candidate.storyDecisions,
        true,
        {
          beforeWrite: async () => {
            await qualify();
            segmentBeforeDocument = readNativeChapterProjectDocumentWithSha(projectPath);
            segmentBeforeFile = readNativeConsumedFile(target, projectPath).source;
            if (
              previousPublication &&
              (nativeSourceHash(segmentBeforeDocument.source) !==
                nativeSourceHash(expectedDocument) ||
                nativeSourceHash(segmentBeforeFile) !== nativeSourceHash(expectedFile))
            )
              throw new Error('native-chapter-operation:revision-baseline-changed');
            sourceOccurrence.markEffectStarted();
          },
          afterWrite: async (segment) => {
            if (!segmentBeforeDocument || !segmentBeforeFile)
              throw new Error('native-chapter-operation:document-before-unavailable');
            const segmentAfterDocument = readNativeChapterProjectDocumentWithSha(projectPath);
            const segmentAfterFile = readWrittenFile(segment.after.fileBytes);
            await sourceOccurrence.recordSourceMutation(
              nativeChapterCandidateMutation({
                ...segment,
                before: { ...segment.before, fileSource: segmentBeforeFile },
                after: {
                  ...segment.after,
                  fileBytes: segmentAfterFile.bytes,
                  fileSource: segmentAfterFile.source,
                },
                document: { before: segmentBeforeDocument, after: segmentAfterDocument },
              }),
            );
            // Only an acknowledged real segment mutation advances the second hook's
            // baseline; it must not demand the pre-write body after our own writeBody.
            expectedDocument = segmentAfterDocument.source;
            expectedFile = segmentAfterFile.source;
            segmentBeforeDocument = undefined;
            segmentBeforeFile = undefined;
          },
        },
      );
      if (!transition) throw new Error('native-chapter-operation:author-transition-unavailable');
      const afterFile = readWrittenFile(transition.after.fileBytes);
      const mutation = nativeChapterCandidateMutation({
        ...transition,
        before: {
          project: beforeProject,
          fileBytes: beforeFileBytes,
          fileSource: beforeFile.source,
        },
        after: { ...transition.after, fileBytes: afterFile.bytes, fileSource: afterFile.source },
        document: {
          before: beforeDocument,
          after: readNativeChapterProjectDocumentWithSha(projectPath),
        },
      });
      // Actual post-write observations are separate from the native mutation proof.
      // They never replace the immutable original input/source basis.
      const sourceObservations = [];
      for (const identity of [
        { work: work.identity, domain: 'chapter-file' as const, sourceId: candidate.chapterId },
        { work: work.identity, domain: 'project-document' as const, sourceId: 'project.yaml' },
      ]) {
        const observed = await sourceLifecycleReadPort.observeSource({ projectPath, identity });
        if (!observed.ok)
          throw new Error(
            `native-chapter-operation:post-source-observation-unavailable:${observed.errorKind}`,
          );
        await sourceObserverPort.reportSourceObservation({
          ...observed.observation,
          channel: 'tool-write',
        });
        sourceObservations.push(observed.observation.ref);
      }
      await occurrence.assertCurrent();
      return {
        title: `write_chapter: ${candidate.chapterId}`,
        output: `章节 ${candidate.chapterId} 已完整落盘并登记。`,
        metadata: {
          type: 'workbench-chapter-landed',
          applied: true,
          sourceObservations,
          chapterId: candidate.chapterId,
          runId: candidate.runId,
          relativePath,
          ...(enhanced ? { nativeEnhancedChapter: { ...enhanced, data: enhancedData } } : {}),
          nativeChapterSourceMutation: mutation,
          nativeLeafDisposition: {
            status: 'confirmed',
            evidence: {
              kind: 'native-chapter-source-mutation',
              version: 1,
              operation: occurrence.operation,
              occurrenceKey: occurrence.occurrenceKey,
              toolId: occurrence.toolId,
              paramsHash: occurrence.paramsHash,
              manifestRevision: occurrence.manifestRevision,
              mutation,
            },
          },
        },
      };
    }),
  );
};
