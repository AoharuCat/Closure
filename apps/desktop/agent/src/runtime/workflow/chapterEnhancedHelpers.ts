import type { ChapterAuthorReference } from '../../types';
import { logger } from '../../logger';
import {
  augmentChapterEnhancedMaterials,
  buildChapterEnhancedContextMaterial,
  NATIVE_CHAPTER_ENHANCED_FIELDS,
  NATIVE_CHAPTER_SELECTION_REVISE_FIELDS,
  nativeChapterEnhancedData,
  resolveChapterSelectionReviseSpec,
  type NativeEnhancedChapterDescriptor,
} from '../../nodes/native-chapter-enhanced';
import { createLintNode } from '../../nodes/lint-node';
import { createCompletenessVerifyNode } from '../../nodes/completeness-verify-node';
import { enhancedHash } from '../enhancedGeneration/value';
import {
  stripChapterFrontmatter,
  type ChapterAcceptArtifact,
  type Json,
} from '@closure/shared-contracts';
import type { ToolResult } from '../../types';
import { assignmentModelRef, resolveTaskModel } from '../taskModelRouting';
import { applyEditedDraft, recountDraftWordCount } from '../../nodes/chapter-nodes';
import { type RunSnapshot } from '../../contracts/run';
import type { ChapterCheckpointPersistence } from './chapterCheckpointPersistence';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export const isChapterSafetyRefusalText = (text: string | undefined): boolean => {
  if (!text) return false;
  return /\bPROHIBITED_CONTENT\b|\bIMAGE_SAFETY\b|\bcontent_filter\b|\bcontent_policy_violation\b|\bsafety[_\s-]*block(?:ed)?\b|\bsafety[_\s-]*refusal\b|\bblocked[_\s-]*(?:by|due\s+to|for)[_\s-]*safety\b|\bfiltered[_\s-]*by[_\s-]*safety\b|\bfinish[_\s-]*reason['":=\s]*safety\b|\bstop[_\s-]*reason['":=\s]*safety\b|\b(?:finishReason|stopReason|code|reason|status|category)['":=\s]+['"]?SAFETY['"]?(?:\b|$)|^SAFETY$|(?:400|bad\s*request)[\s\S]{0,160}\bsafety\b|\bsafety\b[\s\S]{0,160}(?:400|blocked|refusal|prohibited|filter|violation)/i.test(
    text,
  );
};

export const isChapterSafetyRefusalCause = (cause: unknown): boolean => {
  if (!cause) return false;
  if (cause instanceof Error) return isChapterSafetyRefusalText(cause.message);
  if (typeof cause === 'string') return isChapterSafetyRefusalText(cause);
  if (typeof cause === 'object') {
    const record = cause as { safetyRefusal?: unknown; error?: unknown; message?: unknown };
    if (record.safetyRefusal === true) return true;
    if (typeof record.error === 'string' && isChapterSafetyRefusalText(record.error)) return true;
    if (typeof record.message === 'string' && isChapterSafetyRefusalText(record.message))
      return true;
  }
  return false;
};

export function chapterSegmentCandidate(snapshot: RunSnapshot) {
  return snapshot.status === 'paused' &&
    snapshot.currentNodeId === 'route-agent' &&
    !snapshot.escalatePause &&
    (snapshot.artifacts.route_decision as { decision?: string } | undefined)?.decision ===
      'accept_as_truth'
    ? (snapshot.artifacts.chapter_accept as ChapterAcceptArtifact | undefined)
    : undefined;
}

function normalizeComparableDraftBody(
  rawText: string | undefined,
  titles: ReadonlyArray<string | undefined>,
): string {
  if (!rawText) return '';
  let body = stripChapterFrontmatter(rawText).replace(/\r\n?/g, '\n').replace(/^\n+/, '');
  const heading = body.match(/^#[ \t]+([^\n]+)(?:\n|$)/);
  if (
    heading &&
    titles.some(
      (t) => typeof t === 'string' && t.trim().length > 0 && t.trim() === heading[1]!.trim(),
    )
  ) {
    body = body.slice(heading[0].length).replace(/^\n+/, '');
  }
  return body.trim();
}

export function applyPublishedChapter(
  snapshot: RunSnapshot,
  candidate: ChapterAcceptArtifact,
): boolean {
  const prevDraft = snapshot.artifacts['draft.initial'] as
    | { title?: string; text?: string }
    | undefined;
  const plan = snapshot.artifacts['chapter_creation_plan'] as
    | { stem?: string; title?: string }
    | undefined;
  const headingTitles = [
    prevDraft?.title,
    candidate.candidate.title,
    candidate.chapterId,
    plan?.title,
    plan?.stem,
  ];
  const bodyChanged =
    normalizeComparableDraftBody(prevDraft?.text, headingTitles) !==
    normalizeComparableDraftBody(candidate.candidate.content, headingTitles);
  if (bodyChanged) {
    const edited = applyEditedDraft(snapshot.artifacts, candidate.candidate.content);
    delete snapshot.artifacts.cast_declaration;
    Object.assign(snapshot.artifacts, edited);
    // Draft #2 supersedes Draft #1: purge stale review/completeness/lint artifacts so
    // E10 feedback-ledger never records Draft #1's obsolete scores against Draft #2!
    delete snapshot.artifacts['review.latest'];
    delete snapshot.artifacts['completeness_verify_result'];
    delete snapshot.artifacts['lint_report'];
    delete snapshot.artifacts['revision_guard_result'];
  }
  snapshot.artifacts['draft.initial'] = {
    ...((snapshot.artifacts['draft.initial'] as object) ?? {}),
    title: candidate.candidate.title,
    text: candidate.candidate.content,
    wordCount: candidate.candidate.wordCount ?? recountDraftWordCount(candidate.candidate.content),
  };
  snapshot.artifacts.chapter_accept = candidate;
  return bodyChanged;
}

export async function runDeterministicPostEnhancedLint(
  snapshot: RunSnapshot,
  sessionId: string,
): Promise<void> {
  try {
    const lintNode = createLintNode();
    const result = await lintNode.run({
      run: snapshot,
      requirement: '',
    });
    if (result?.stateKey) {
      snapshot.artifacts[result.stateKey] = result.artifact;
    }
  } catch (err) {
    logger.warn(
      { sessionId, err: err instanceof Error ? err.message : String(err) },
      'post-enhanced deterministic lint-node failed (non-blocking)',
    );
  }
  if (!snapshot.artifacts['completeness_verify_result']) {
    try {
      const completenessNode = createCompletenessVerifyNode();
      const result = await completenessNode.run({
        run: snapshot,
        requirement: '',
      });
      if (result?.stateKey) {
        snapshot.artifacts[result.stateKey] = result.artifact;
      }
    } catch (err) {
      logger.warn(
        { sessionId, err: err instanceof Error ? err.message : String(err) },
        'post-enhanced deterministic completeness-verify-node failed (non-blocking)',
      );
    }
  }
}

export async function finalizeFinalReviewCandidateSnapshot(input: {
  snapshot: RunSnapshot;
  sessionId: string;
  descriptor: NativeEnhancedChapterDescriptor;
  fallbackCandidate?: ChapterAcceptArtifact;
  resultData?: Readonly<Record<string, Json>>;
}): Promise<void> {
  const { snapshot, sessionId, descriptor, fallbackCandidate, resultData } = input;
  const discussionReceipt = snapshot.artifacts.native_enhanced_discussion_candidate as
    | { candidate?: { title?: string; content?: string; wordCount?: number } }
    | undefined;
  const draft = snapshot.artifacts['draft.initial'] as
    | { title?: string; text?: string }
    | undefined;
  const baseCandidate: ChapterAcceptArtifact = fallbackCandidate ??
    (snapshot.artifacts.chapter_accept as ChapterAcceptArtifact | undefined) ?? {
      chapterId: descriptor.chapterId,
      runId: descriptor.runId,
      candidate: {
        title: discussionReceipt?.candidate?.title ?? draft?.title ?? '',
        content: discussionReceipt?.candidate?.content ?? draft?.text ?? '',
        ...(discussionReceipt?.candidate?.wordCount !== undefined
          ? { wordCount: discussionReceipt.candidate.wordCount }
          : {}),
      },
    };
  let mergedCandidate: ChapterAcceptArtifact | undefined;
  if (resultData) {
    if (descriptor.selectionRevise && typeof resultData.replacement === 'string') {
      const spec = descriptor.selectionRevise;
      mergedCandidate = {
        ...baseCandidate,
        candidate: {
          title: spec.baseTitle,
          content: `${spec.baseContent.slice(0, spec.startOffset)}${resultData.replacement}${spec.baseContent.slice(spec.endOffset)}`,
        },
      };
    } else if (typeof resultData.content === 'string') {
      mergedCandidate = {
        ...baseCandidate,
        candidate: {
          title:
            typeof resultData.title === 'string' ? resultData.title : baseCandidate.candidate.title,
          content: resultData.content,
        },
      };
    }
  } else if (typeof discussionReceipt?.candidate?.content === 'string') {
    mergedCandidate = {
      ...baseCandidate,
      candidate: {
        title: discussionReceipt.candidate.title ?? baseCandidate.candidate.title,
        content: discussionReceipt.candidate.content,
        ...(discussionReceipt.candidate.wordCount !== undefined
          ? { wordCount: discussionReceipt.candidate.wordCount }
          : {}),
      },
    };
  }
  const bodyChanged = mergedCandidate ? applyPublishedChapter(snapshot, mergedCandidate) : false;
  if (
    bodyChanged ||
    !snapshot.artifacts['lint_report'] ||
    !snapshot.artifacts['completeness_verify_result']
  ) {
    await runDeterministicPostEnhancedLint(snapshot, sessionId);
  }
  if (!snapshot.artifacts['review.latest'] && descriptor.preservedFinalAudit !== undefined) {
    snapshot.artifacts['review.latest'] = structuredClone(descriptor.preservedFinalAudit);
  }
  delete snapshot.artifacts.chapter_accept;
  delete snapshot.artifacts.native_enhanced_discussion_candidate;
}

export function createChapterEnhancedHelpers(
  ctx: WorkflowRuntimeContext,
  persistence: Pick<
    ChapterCheckpointPersistence,
    'persistChainSnapshot' | 'persistDurableChainCheckpoint'
  >,
) {
  const { nativeDialogue, chapterOperations } = ctx;
  const { persistChainSnapshot, persistDurableChainCheckpoint } = persistence;

  async function prepareChapterEnhanced(
    snapshot: RunSnapshot,
    sessionId: string,
    author: ChapterAuthorReference,
    signal: AbortSignal,
    requirement: string,
    nowISO: string,
    normalInputs: Record<string, unknown>,
    forceDirect = false,
    deliveryMode: 'execution' | 'discussion-candidate' | 'final-review-candidate' = 'execution',
    preservedFinalAudit?: unknown,
  ): Promise<NativeEnhancedChapterDescriptor | undefined> {
    if (!nativeDialogue?.prepareNativeEnhancedChapter || !nativeDialogue.runNativeEnhancedGoal)
      return undefined;
    signal.throwIfAborted();
    const operation = await chapterOperations.get(sessionId)?.checkpointOperation();
    let candidate = snapshot.artifacts.chapter_accept as ChapterAcceptArtifact | undefined;
    const target = snapshot.artifacts.native_enhanced_chapter_target as
      | { chapterId: string; title: string }
      | undefined;
    if (!operation || (!candidate && !target))
      throw new Error('native-enhanced-chapter-original-unavailable');
    // This is a private native identity envelope, not a generated candidate. A
    // refused normal flow still calls consumer.normal with kind:'failed'.
    candidate ??= {
      chapterId: target!.chapterId,
      runId: snapshot.runId,
      candidate: { title: target!.title, content: '' },
    };
    // A later optimizer artifact (including its no-op) cannot reclassify the
    // original request. Only the original intake's revision intent selects revise.
    const family = normalInputs.revision_intent ? ('revise' as const) : ('write' as const);
    const goalKey = `chapter:${JSON.stringify({ sessionId, runId: snapshot.runId })}`;
    const prepared = await nativeDialogue.prepareNativeEnhancedChapter({
      operation,
      goalKey,
      family,
      chapterId: candidate.chapterId,
      runId: snapshot.runId,
    });
    if (!prepared) return undefined;
    snapshot.artifacts.chapter_accept ??= candidate;

    // P2: true selection-level revise contract (`{ replacement }` + zero outer-byte mutation)
    // when revision_intent specifies a uniquely locatable SelectionAnchor.
    const baseDraft =
      (normalInputs['draft.initial'] as { title?: string; text?: string } | undefined) ??
      (snapshot.artifacts['draft.initial'] as { title?: string; text?: string } | undefined);
    const baseContent =
      typeof baseDraft?.text === 'string' && baseDraft.text.length > 0
        ? baseDraft.text
        : candidate.candidate.content;
    const baseTitle =
      typeof baseDraft?.title === 'string' && baseDraft.title.length > 0
        ? baseDraft.title
        : (candidate.candidate.title ?? '');
    const selectionRevise =
      family === 'revise'
        ? resolveChapterSelectionReviseSpec({
            baseTitle,
            baseContent,
            revisionIntent: normalInputs.revision_intent,
          })
        : undefined;

    // P1: project WritingRules (`projectWritingRulesForTvd` + `resolveAdultModelRoutingHint`)
    // and sanitized brief context into qualified TVD workspace materials.
    const contextMaterial = buildChapterEnhancedContextMaterial({
      projectPath: operation.projectPath,
      chapterId: candidate.chapterId,
      artifacts: snapshot.artifacts,
      currentWriterModelId: assignmentModelRef(resolveTaskModel('writer-draft'))?.modelId,
      ...(selectionRevise ? { selectionRevise } : {}),
    });
    snapshot.artifacts.native_enhanced_chapter_context_material = contextMaterial;
    const augmented = augmentChapterEnhancedMaterials(prepared.materials, contextMaterial);

    const fields = selectionRevise
      ? NATIVE_CHAPTER_SELECTION_REVISE_FIELDS
      : NATIVE_CHAPTER_ENHANCED_FIELDS;
    const descriptor: NativeEnhancedChapterDescriptor = {
      version: 1,
      input: {
        ...prepared,
        materials: augmented.materials,
        family,
        role: 'writer-draft',
        fields,
        ...(forceDirect ? { forceDirect: true } : {}),
      },
      chapterId: candidate.chapterId,
      runId: snapshot.runId,
      author: structuredClone(author),
      requirement,
      nowISO,
      deliveryMode,
      ...(preservedFinalAudit !== undefined
        ? { preservedFinalAudit: structuredClone(preservedFinalAudit) }
        : {}),
      ...(selectionRevise ? { selectionRevise } : {}),
      ...(contextMaterial.text ? { contextMaterial } : {}),
      ...(augmented.augmentations.length > 0
        ? { materialAugmentations: augmented.augmentations }
        : {}),
    };
    snapshot.artifacts.native_enhanced_chapter = descriptor;
    snapshot.artifacts.native_enhanced_chapter_normal_inputs = structuredClone(normalInputs);
    persistChainSnapshot(sessionId, 'final', snapshot);
    await persistDurableChainCheckpoint(sessionId, 'final', snapshot);
    return descriptor;
  }

  async function chapterRevisionInputs(
    original: Record<string, unknown>,
    snapshot: RunSnapshot,
    descriptor: NativeEnhancedChapterDescriptor,
  ) {
    const next = structuredClone(original);
    const landing = snapshot.artifacts.native_manual_pre_extraction_landing as
      | {
          candidate?: ChapterAcceptArtifact;
          result?: ToolResult;
        }
      | undefined;
    if (!landing?.candidate || !landing.result) return next;
    const binding = landing.result.metadata?.nativeEnhancedChapter as
      | { candidateSha256?: string }
      | undefined;
    if (
      !binding?.candidateSha256 ||
      landing.candidate.chapterId !== descriptor.chapterId ||
      landing.candidate.runId !== descriptor.runId ||
      enhancedHash(nativeChapterEnhancedData(landing.candidate, descriptor.selectionRevise)) !==
        binding.candidateSha256 ||
      (
        await nativeDialogue!.readNativeEnhancedChapterPublication!({
          ref: descriptor.input.ref,
          candidateSha256: binding.candidateSha256,
          receipt: JSON.parse(JSON.stringify(landing.result)),
        })
      ).status !== 'confirmed'
    )
      throw new Error('native-enhanced-chapter-revision-receipt-required');
    // Normal generation may read the actual formal previous product. This is
    // neither validator feedback nor the private solver's context/view.
    const context =
      typeof original.settings_context === 'string'
        ? original.settings_context
        : JSON.stringify(original.settings_context ?? null);
    next.settings_context = `${context}\n\n${JSON.stringify({
      publishedChapter: {
        chapterId: descriptor.chapterId,
        runId: descriptor.runId,
        candidateSha256: binding.candidateSha256,
        title: landing.candidate.candidate.title,
        content: landing.candidate.candidate.content,
      },
    })}`;
    delete next.native_manual_pre_extraction_landing;
    return next;
  }

  return {
    isChapterSafetyRefusalText,
    isChapterSafetyRefusalCause,
    prepareChapterEnhanced,
    chapterSegmentCandidate,
    applyPublishedChapter,
    runDeterministicPostEnhancedLint,
    finalizeFinalReviewCandidateSnapshot,
    chapterRevisionInputs,
  };
}
