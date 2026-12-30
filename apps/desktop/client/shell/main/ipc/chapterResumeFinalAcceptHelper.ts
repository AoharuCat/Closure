import { AsyncLocalStorage } from 'node:async_hooks';
import {
  autoCreatedChapterFileContent,
  buildAcceptStoryDecisions,
  buildChapterAccept,
  planAutoCreateChapter,
  resolveChapterIdForEpisode,
  stripChapterFrontmatter,
  type AutoCreateChapterPlan,
  type ChapterAcceptArtifact,
  type ChapterAcceptResult,
  type PiNativeChapterCheckpointRef,
  type PiNativeOperationRef,
  type ResolvableChapter,
  type ResolvableEpisode,
} from '@closure/shared-contracts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';

export type { AutoCreateChapterPlan };

export interface ClaimedFinalReviewResumeProof {
  readonly runId: string;
  readonly revision: number;
  readonly snapshotHash: string;
  readonly operationHash: string;
}

interface VerifiedAuthorFinalAcceptEdit {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly editedDraft: string;
}

const claimedFinalReviewProofStore = new AsyncLocalStorage<ClaimedFinalReviewResumeProof>();
const verifiedAuthorEditStore = new AsyncLocalStorage<VerifiedAuthorFinalAcceptEdit>();

/** Minted strictly inside `operationToolRunner` after verifying `status==='consumed' && claim_id!==null`. */
export function withClaimedFinalReviewResumeProof<T>(
  proof: ClaimedFinalReviewResumeProof,
  fn: () => Promise<T>,
): Promise<T> {
  return claimedFinalReviewProofStore.run(Object.freeze({ ...proof }), fn);
}

const currentClaimedFinalReviewResumeProof = (): ClaimedFinalReviewResumeProof | undefined =>
  claimedFinalReviewProofStore.getStore();

/** Minted strictly by `closure:resume-chapter-chain` IPC when author submits an explicit `editedDraft`. */
export function withVerifiedAuthorFinalAcceptEdit<T>(
  edit: VerifiedAuthorFinalAcceptEdit,
  fn: () => Promise<T>,
): Promise<T> {
  return verifiedAuthorEditStore.run(Object.freeze({ ...edit }), fn);
}

function asRec(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseAutoCreatePlan(value: unknown): AutoCreateChapterPlan | undefined {
  const r = asRec(value);
  if (
    !r ||
    typeof r.stem !== 'string' ||
    !r.stem ||
    typeof r.title !== 'string' ||
    !r.title ||
    typeof r.episodeIndex !== 'number' ||
    !Number.isInteger(r.episodeIndex) ||
    r.episodeIndex < 0
  )
    return undefined;
  return { stem: r.stem, episodeIndex: r.episodeIndex, title: r.title };
}

const sameAutoCreatePlan = (a: AutoCreateChapterPlan, b: AutoCreateChapterPlan | undefined) =>
  b !== undefined &&
  a.stem === b.stem &&
  a.episodeIndex === b.episodeIndex &&
  (a.title === b.title || a.title === a.stem);

/** Strips pre-existing YAML frontmatter and duplicate leading `# <title|stem>` before wrapping once. */
export function normalizeAutoCreatedChapterContent(
  plan: AutoCreateChapterPlan,
  rawText: string,
): string {
  let body = stripChapterFrontmatter(rawText).replace(/^(?:\r?\n)+/, '');
  const m = body.match(/^#[ \t]+([^\r\n]+)(?:\r?\n|$)/);
  if (m && (m[1]?.trim() === plan.title.trim() || m[1]?.trim() === plan.stem.trim())) {
    body = body.slice(m[0].length).replace(/^(?:\r?\n)+/, '');
  }
  return autoCreatedChapterFileContent(plan, body);
}

/** True only for a clean `accept_as_truth` final-stage checkpoint pause (never `escalate_user`). */
export function isVerifiedFinalReviewPauseSnapshot(value: unknown): boolean {
  const snap = asRec(value);
  const artifacts = asRec(snap?.artifacts);
  const route = asRec(artifacts?.route_decision);
  const execution = asRec(artifacts?.native_chain_execution);
  const routeKey = snap?.currentNodeId === 'route-decide' ? 'route-decide' : 'route-agent';
  const routeNode = asRec(asRec(execution?.nodes)?.[routeKey]);
  const draft = asRec(artifacts?.['draft.initial']);
  return (
    snap?.status === 'paused' &&
    snap.escalatePause !== true &&
    (snap.currentNodeId === 'route-agent' || snap.currentNodeId === 'route-decide') &&
    route?.decision === 'accept_as_truth' &&
    routeNode?.completed === true &&
    typeof draft?.text === 'string' &&
    draft.text.trim().length > 0
  );
}

/** True for a claimed final-review pause awaiting initial chapter landing (`chapter_accept` cleared). */
export function isVerifiedFinalReviewAcceptCandidateSnapshot(value: unknown): boolean {
  const artifacts = asRec(asRec(value)?.artifacts);
  return (
    isVerifiedFinalReviewPauseSnapshot(value) &&
    artifacts?.chapter_accept === undefined &&
    !artifacts?.native_manual_pre_extraction_landing
  );
}

function matchesExpectedStoryDecisions(
  actual: ChapterAcceptArtifact['storyDecisions'],
  artifacts: Record<string, unknown>,
  episodeId: string,
  runId: string,
): boolean {
  const expected = buildAcceptStoryDecisions({
    routeDecision: artifacts.route_decision as Parameters<
      typeof buildAcceptStoryDecisions
    >[0]['routeDecision'],
    episodeId,
    runId,
    nowISO: '__cmp__',
  });
  if (!expected) return actual === undefined || (Array.isArray(actual) && actual.length === 0);
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return expected.every((exp, i) => {
    const got = actual[i];
    if (!got || typeof got.createdAt !== 'string' || !got.createdAt.trim()) return false;
    return nativeSourceHash({ ...got, createdAt: '__cmp__' }) === nativeSourceHash(exp);
  });
}

/** Validates candidate target, content, and storyDecisions strictly against a claimed final-review pause. */
export function matchesClaimedFinalReviewCandidate(input: {
  readonly snapshot: unknown;
  readonly candidate: ChapterAcceptArtifact;
  readonly createPlan?: AutoCreateChapterPlan;
  readonly projectPath: string;
  readonly sessionId: string;
  readonly episodeOutlines?: ReadonlyArray<ResolvableEpisode>;
  readonly novelChapters?: ReadonlyArray<ResolvableChapter>;
}): boolean {
  const {
    snapshot,
    candidate,
    createPlan,
    projectPath,
    sessionId,
    episodeOutlines,
    novelChapters,
  } = input;
  const snap = asRec(snapshot);
  const artifacts = asRec(snap?.artifacts);
  if (!snap || !artifacts || snap.runId !== candidate.runId) return false;
  if (
    nativeSourceHash(artifacts.chapter_creation_plan ?? null) !==
    nativeSourceHash(createPlan ?? null)
  ) {
    return false;
  }
  const episodeId =
    typeof asRec(artifacts.chapter_brief_input)?.episodeId === 'string'
      ? (asRec(artifacts.chapter_brief_input)!.episodeId as string)
      : '';
  if (createPlan) {
    if (candidate.chapterId !== createPlan.stem) return false;
  } else {
    const witnesses: string[] = [];
    if (typeof artifacts.target_chapter_id === 'string' && artifacts.target_chapter_id.length > 0) {
      witnesses.push(artifacts.target_chapter_id);
    }
    const enhTarget = asRec(artifacts.native_enhanced_chapter_target)?.chapterId;
    if (typeof enhTarget === 'string' && enhTarget.length > 0) {
      witnesses.push(enhTarget);
    }
    if (episodeId && episodeOutlines && novelChapters) {
      const resolved = resolveChapterIdForEpisode(episodeOutlines, novelChapters, episodeId);
      if (resolved) witnesses.push(resolved);
    }
    if (witnesses.length === 0 || witnesses.some((id) => id !== candidate.chapterId)) {
      return false;
    }
  }
  if (
    !matchesExpectedStoryDecisions(candidate.storyDecisions, artifacts, episodeId, candidate.runId)
  ) {
    return false;
  }
  const draft = asRec(artifacts['draft.initial']);
  if (typeof draft?.text !== 'string' || !draft.text.trim()) return false;
  const editWitness = verifiedAuthorEditStore.getStore();
  const useEdited =
    editWitness !== undefined &&
    editWitness.projectPath === projectPath &&
    editWitness.sessionId === sessionId &&
    editWitness.runId === candidate.runId;
  const expectedBody = useEdited ? editWitness.editedDraft : draft.text;
  const wc = candidate.candidate.wordCount;
  if (candidate.candidate.summary !== undefined) return false;
  if (wc !== undefined && (useEdited ? !Number.isFinite(wc) : wc !== draft.wordCount)) return false;
  if (createPlan) {
    return (
      candidate.candidate.title === createPlan.title &&
      candidate.candidate.content === normalizeAutoCreatedChapterContent(createPlan, expectedBody)
    );
  }
  const titleOk =
    typeof draft.title !== 'string' ||
    !draft.title.trim() ||
    candidate.candidate.title === draft.title;
  return titleOk && candidate.candidate.content === expectedBody;
}

/**
 * Resolves auto-create plan during `closure:resume-chapter-chain`. Validates frozen
 * `chapter_creation_plan` strictly against untitled `planAutoCreateChapter` (never self-trusting
 * `plan.title`).
 */
export function resolveResumeChapterAutoCreatePlan(input: {
  readonly episodeId: string;
  readonly episodeOutlines?: ReadonlyArray<ResolvableEpisode>;
  readonly novelChapters?: ReadonlyArray<ResolvableChapter>;
  readonly requestedChapterId?: string;
  readonly snapshotArtifacts: Readonly<Record<string, unknown>>;
}): {
  readonly effectiveDirectChapterId?: string;
  readonly createPlan?: AutoCreateChapterPlan;
} {
  const { episodeId, episodeOutlines, novelChapters, requestedChapterId, snapshotArtifacts } =
    input;
  const alreadyRegistered =
    Boolean(requestedChapterId) &&
    Boolean(novelChapters?.some((ch) => ch.id === requestedChapterId));
  if (alreadyRegistered) {
    return { effectiveDirectChapterId: requestedChapterId };
  }
  const snapPlan = parseAutoCreatePlan(snapshotArtifacts.chapter_creation_plan);
  if (snapPlan && (!requestedChapterId || requestedChapterId === snapPlan.stem)) {
    const freshUntitled = planAutoCreateChapter({ episodeId, episodeOutlines, novelChapters });
    if (sameAutoCreatePlan(snapPlan, freshUntitled)) {
      return { createPlan: snapPlan };
    }
  }
  const fallbackPlan = planAutoCreateChapter({
    episodeId,
    episodeOutlines,
    novelChapters,
    ...(requestedChapterId ? { directChapterId: requestedChapterId } : {}),
  });
  return {
    ...(requestedChapterId ? { effectiveDirectChapterId: requestedChapterId } : {}),
    ...(fallbackPlan ? { createPlan: fallbackPlan } : {}),
  };
}

/** Builds a `ChapterAcceptResult` with normalized single-frontmatter parity for brand-new chapters. */
export function buildFinalResumeAcceptCandidate(input: {
  readonly snapshot: { runId: string; artifacts: Record<string, unknown> };
  readonly nowISO: string;
  readonly episodeId: string;
  readonly episodeOutlines?: ReadonlyArray<ResolvableEpisode>;
  readonly novelChapters?: ReadonlyArray<ResolvableChapter>;
  readonly effectiveDirectChapterId?: string;
  readonly createPlan?: AutoCreateChapterPlan;
}): ChapterAcceptResult {
  const {
    snapshot,
    nowISO,
    episodeId,
    episodeOutlines,
    novelChapters,
    effectiveDirectChapterId,
    createPlan,
  } = input;
  const result = buildChapterAccept(snapshot, {
    nowISO,
    episodeId,
    ...(episodeOutlines ? { episodeOutlines } : {}),
    ...(novelChapters ? { novelChapters } : {}),
    ...(effectiveDirectChapterId ? { directChapterId: effectiveDirectChapterId } : {}),
  });
  if ('skipReason' in result && result.skipReason === 'no-chapter' && createPlan) {
    const draft = asRec(snapshot.artifacts['draft.initial']);
    if (typeof draft?.text === 'string' && draft.text.trim()) {
      const storyDecisions = buildAcceptStoryDecisions({
        routeDecision: snapshot.artifacts.route_decision as Parameters<
          typeof buildAcceptStoryDecisions
        >[0]['routeDecision'],
        episodeId,
        runId: snapshot.runId,
        nowISO,
      });
      return {
        chapterId: createPlan.stem,
        runId: snapshot.runId,
        candidate: {
          title: createPlan.title,
          content: normalizeAutoCreatedChapterContent(createPlan, draft.text),
          ...(typeof draft.wordCount === 'number' ? { wordCount: draft.wordCount } : {}),
        },
        ...(storyDecisions?.length ? { storyDecisions } : {}),
      };
    }
  }
  return result;
}

/** Verifies manual, active ordinary, or host-claimed post-pause final_review resume origin. */
export function verifyAcceptCandidateOrigin(input: {
  readonly manual:
    | {
        readonly author: {
          readonly operation: { readonly sessionId: string; readonly projectPath: string };
        };
        readonly cancelled?: boolean;
        readonly result?: unknown;
        readonly chapterId: string;
        readonly createPlan?: unknown;
        readonly request: { readonly episodeId: string };
      }
    | undefined;
  readonly nativeTurnReference?: {
    readonly originalRequestId: string;
    readonly toolOccurrence?: unknown;
  };
  readonly original?: {
    readonly toolOccurrence?: { readonly toolName?: string };
    readonly operation: { readonly sessionId: string; readonly projectPath: string };
  };
  readonly params: Record<string, unknown>;
  readonly sessionId: string;
  readonly projectPath: string;
  readonly checkpoint?: {
    readonly ref: PiNativeChapterCheckpointRef;
    readonly operation: PiNativeOperationRef;
    readonly snapshot: unknown;
  };
  readonly candidate: ChapterAcceptArtifact;
  readonly createPlan?: AutoCreateChapterPlan;
  readonly episodeOutlines?: ReadonlyArray<ResolvableEpisode>;
  readonly novelChapters?: ReadonlyArray<ResolvableChapter>;
}): { readonly finalReviewResume: boolean } {
  const {
    manual,
    nativeTurnReference,
    original,
    params,
    sessionId,
    projectPath,
    checkpoint,
    candidate,
    createPlan,
    episodeOutlines,
    novelChapters,
  } = input;
  const claimedProof = currentClaimedFinalReviewResumeProof();
  const hasMatchingClaimedProof =
    claimedProof !== undefined &&
    checkpoint !== undefined &&
    claimedProof.runId === checkpoint.ref.runId &&
    claimedProof.revision === checkpoint.ref.revision &&
    claimedProof.snapshotHash === checkpoint.ref.snapshotHash &&
    claimedProof.operationHash === nativeSourceHash(checkpoint.operation);
  const finalReviewResume =
    !manual &&
    !nativeTurnReference?.toolOccurrence &&
    hasMatchingClaimedProof &&
    original?.toolOccurrence?.toolName === 'write_chapter' &&
    original.operation.sessionId === sessionId &&
    original.operation.projectPath === projectPath &&
    isVerifiedFinalReviewAcceptCandidateSnapshot(checkpoint?.snapshot) &&
    matchesClaimedFinalReviewCandidate({
      snapshot: checkpoint?.snapshot,
      candidate,
      createPlan,
      projectPath,
      sessionId,
      episodeOutlines,
      novelChapters,
    });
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
    !finalReviewResume &&
    (!nativeTurnReference?.toolOccurrence ||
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
        nativeSourceHash(nativeTurnReference.toolOccurrence))
  ) {
    throw new Error('native-chapter-operation:ordinary-original-mismatch');
  }
  return { finalReviewResume };
}

/** Runs Fail-Closed F1a chapter landing and persists the `running` checkpoint durably before E-stage. */
export async function executeFinalResumeAcceptLanding(input: {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly snap: { runId: string; artifacts: Record<string, unknown> };
  readonly editedDraft?: string;
  readonly applyEditedDraft: (
    artifacts: Record<string, unknown>,
    editedDraft: string,
  ) => Record<string, unknown>;
  readonly onAccept: (
    snapshot: { runId: string; artifacts: Record<string, unknown> },
    ctx: { nowISO: string },
  ) => ChapterAcceptResult;
  readonly acceptCandidate: (
    acceptResult: ChapterAcceptArtifact,
  ) => Promise<{ output: string; metadata?: Record<string, unknown> }>;
  readonly onLanded?: (landed: {
    readonly acceptResult: ChapterAcceptArtifact;
    readonly landedChapterId: string;
  }) => void;
  readonly persistRunning: () => Promise<void>;
}): Promise<{ readonly acceptResult: ChapterAcceptArtifact }> {
  const acceptSnap = input.editedDraft
    ? {
        runId: input.snap.runId,
        artifacts: input.applyEditedDraft(input.snap.artifacts, input.editedDraft),
      }
    : { runId: input.snap.runId, artifacts: input.snap.artifacts };
  const acceptResult = input.onAccept(acceptSnap, { nowISO: new Date().toISOString() });
  if (!('chapterId' in acceptResult)) {
    throw new Error(`native-chapter-final-accept-candidate-unavailable:${acceptResult.skipReason}`);
  }
  const runLand = () => input.acceptCandidate(acceptResult);
  const landedResult =
    input.editedDraft !== undefined
      ? await withVerifiedAuthorFinalAcceptEdit(
          {
            projectPath: input.projectPath,
            sessionId: input.sessionId,
            runId: input.snap.runId,
            editedDraft: input.editedDraft,
          },
          runLand,
        )
      : await runLand();
  if (
    landedResult.metadata?.type !== 'workbench-chapter-landed' ||
    landedResult.metadata.applied !== true
  ) {
    throw new Error('native-chapter-final-accept-landing-receipt-required');
  }
  if (input.editedDraft !== undefined) Object.assign(input.snap.artifacts, acceptSnap.artifacts);
  input.snap.artifacts.chapter_accept = acceptResult;
  input.snap.artifacts.native_manual_pre_extraction_landing = {
    candidate: acceptResult,
    result: landedResult,
  };
  input.onLanded?.({ acceptResult, landedChapterId: acceptResult.chapterId });
  await input.persistRunning();
  return { acceptResult };
}
