import {
  qualifyImageRequest,
  sameImageTarget,
  type ImageRequestNeeds,
  type ImageTarget,
  type QualifiedTarget,
} from './visualAssetPolicy';

export type VisualPurpose =
  | 'portrait'
  | 'avatar'
  | 'costume'
  | 'era'
  | 'reference-edit'
  | 'location'
  | 'prop'
  | 'emblem'
  | 'scene'
  | 'cover'
  | 'passage';
export type VisualSource = Readonly<{
  projectId: string;
  sourceId: string;
  sourceRevision: string;
  /** Opaque host-qualified source scope; H, T and POV are separate coordinates. */
  qualificationId: string | null;
  horizon: string | null;
  storyTime: string | null;
  viewpoint: string | null;
}>;
export type VisualReference = Readonly<{
  assetId: string;
  version: number;
  contentHash: string;
  role: 'identity' | 'outfit' | 'style' | 'composition' | 'base' | 'mask';
  use: 'generation' | 'review';
}>;
export type ImageCandidate = Readonly<{
  candidateId: string;
  directionId: string;
  sampleId: string;
  operationId: string;
  projectId: string;
  sourceRevision: string;
  assetId: string;
  assetVersion: number;
  contentHash: string;
  studioVersionId: string;
  status: 'received' | 'imported' | 'missing' | 'invalid';
  parentCandidateId: string | null;
  references: readonly VisualReference[];
  seed: number | null;
}>;
export type ImageSessionView = Readonly<{
  runId: string;
  revision: number;
  source: VisualSource;
  target: ImageTarget;
  purpose: VisualPurpose;
  phase: 'draft' | 'exploring' | 'awaiting-selection' | 'selected' | 'refining' | 'stopped';
  candidates: readonly ImageCandidate[];
  selectedCandidateId: string | null;
  remainingImages: number;
  manualDraftRevision: string;
}>;
export type ImageCommand =
  | Readonly<{
      kind: 'select';
      runId: string;
      projectId: string;
      expectedRevision: number;
      candidateId: string;
      assetVersion: number;
      studioVersionId: string;
      /** Host atomically stops unsent exploration; already-sent results stay with the original run. */
      stopUnsentExploration: true;
    }>
  | Readonly<{
      kind: 'refine';
      runId: string;
      projectId: string;
      expectedRevision: number;
      source: VisualSource;
      target: ImageTarget;
      parent: ImageCandidate;
      /** Current request inputs, separate from immutable parent ancestry. */
      references: readonly VisualReference[];
      expectedDraftRevision: string;
      instruction: string;
      keep: readonly string[];
      needs: ImageRequestNeeds;
    }>
  | Readonly<{
      kind: 'adopt';
      runId: string;
      projectId: string;
      expectedRevision: number;
      source: VisualSource;
      candidateId: string;
      assetId: string;
      assetVersion: number;
      usage: Readonly<{
        targetId: string;
        purpose: VisualPurpose;
        period: string | null;
        branch: string | null;
        expectedSlotRevision: string;
      }>;
    }>;

function requireCandidate(view: ImageSessionView, candidateId: string): ImageCandidate {
  if (!Number.isSafeInteger(view.revision) || view.revision < 0)
    throw new Error('image-session-invalid-revision');
  if (
    ![
      view.runId,
      view.source.projectId,
      view.source.sourceId,
      view.source.sourceRevision,
      view.manualDraftRevision,
    ].every((value) => value.trim())
  )
    throw new Error('image-session-incomplete');
  const matches = view.candidates.filter((item) => item.candidateId === candidateId);
  if (matches.length !== 1) throw new Error('image-candidate-not-unique');
  const candidate = matches[0]!;
  if (
    candidate.projectId !== view.source.projectId ||
    candidate.sourceRevision !== view.source.sourceRevision
  )
    throw new Error('image-source-changed');
  if (candidate.status !== 'imported') throw new Error('image-candidate-not-imported');
  if (!view.source.qualificationId?.trim()) throw new Error('image-source-unqualified');
  if (
    ![candidate.assetId, candidate.contentHash, candidate.studioVersionId].every((value) =>
      value.trim(),
    ) ||
    !Number.isSafeInteger(candidate.assetVersion) ||
    candidate.assetVersion < 0
  )
    throw new Error('image-candidate-incomplete');
  return candidate;
}

/** Produces an intent only. Selection is persisted by the existing host, never by receipt arrival. */
export function selectImageCandidate(view: ImageSessionView, candidateId: string): ImageCommand {
  const candidate = requireCandidate(view, candidateId);
  return {
    kind: 'select',
    runId: view.runId,
    projectId: view.source.projectId,
    expectedRevision: view.revision,
    candidateId,
    assetVersion: candidate.assetVersion,
    studioVersionId: candidate.studioVersionId,
    stopUnsentExploration: true,
  };
}

export function refineSelectedImage(
  view: ImageSessionView,
  qualification: QualifiedTarget,
  input: {
    instruction: string;
    keep: readonly string[];
    samples: number;
    transparent: boolean;
    hasMask: boolean;
    /** The current inpainting mask; a prior operation's mask is never reused implicitly. */
    mask?: VisualReference;
  },
): ImageCommand {
  if (view.phase !== 'selected' || !view.selectedCandidateId)
    throw new Error('image-selection-required');
  if (!input.instruction.trim()) throw new Error('image-change-required');
  if (!Number.isSafeInteger(view.remainingImages) || view.remainingImages < input.samples)
    throw new Error('image-budget-exhausted');
  const parent = requireCandidate(view, view.selectedCandidateId);
  const mask = input.mask;
  if (
    input.hasMask &&
    (!mask ||
      mask.role !== 'mask' ||
      mask.use !== 'generation' ||
      !mask.assetId.trim() ||
      !mask.contentHash.trim() ||
      !Number.isSafeInteger(mask.version) ||
      mask.version < 0)
  )
    throw new Error('image-mask-required');
  if (!input.hasMask && mask) throw new Error('image-mask-unexpected');
  const generationRefs = parent.references.filter(
    (ref) =>
      ref.use === 'generation' &&
      ref.role !== 'mask' &&
      ref.role !== 'base' &&
      (ref.assetId !== parent.assetId || ref.version !== parent.assetVersion),
  );
  const references: VisualReference[] = [
    {
      assetId: parent.assetId,
      version: parent.assetVersion,
      contentHash: parent.contentHash,
      role: 'base',
      use: 'generation',
    },
    ...generationRefs,
    ...(mask ? [mask] : []),
  ];
  const needs: ImageRequestNeeds = {
    operation: input.hasMask ? 'inpaint' : 'edit',
    samples: input.samples,
    referenceCount: 1 + generationRefs.length,
    hasMask: input.hasMask,
    transparent: input.transparent,
  };
  const qualificationResult = qualifyImageRequest(view.target, qualification, needs);
  if (!qualificationResult.allowed) throw new Error(`image-${qualificationResult.reason}`);
  return structuredClone({
    kind: 'refine',
    runId: view.runId,
    projectId: view.source.projectId,
    expectedRevision: view.revision,
    source: view.source,
    target: view.target,
    parent,
    references,
    expectedDraftRevision: view.manualDraftRevision,
    instruction: input.instruction.trim(),
    keep: [...input.keep],
    needs,
  });
}

export function adoptImageCandidate(
  view: ImageSessionView,
  candidateId: string,
  usage: Extract<ImageCommand, { kind: 'adopt' }>['usage'],
): ImageCommand {
  const candidate = requireCandidate(view, candidateId);
  if (!usage.targetId.trim() || !usage.expectedSlotRevision.trim())
    throw new Error('image-usage-target-required');
  // This is explicitly a usage command; it never creates a semantic image card or an editor image node.
  return structuredClone({
    kind: 'adopt',
    runId: view.runId,
    projectId: view.source.projectId,
    expectedRevision: view.revision,
    source: view.source,
    candidateId,
    assetId: candidate.assetId,
    assetVersion: candidate.assetVersion,
    usage,
  });
}

export function sameImageView(a: ImageSessionView, b: ImageSessionView): boolean {
  return (
    a.runId === b.runId &&
    a.revision === b.revision &&
    a.source.projectId === b.source.projectId &&
    a.source.sourceId === b.source.sourceId &&
    a.source.sourceRevision === b.source.sourceRevision &&
    a.source.qualificationId === b.source.qualificationId &&
    a.source.horizon === b.source.horizon &&
    a.source.storyTime === b.source.storyTime &&
    a.source.viewpoint === b.source.viewpoint &&
    a.manualDraftRevision === b.manualDraftRevision &&
    sameImageTarget(a.target, b.target)
  );
}

/** Port is supplied by root integration. It must perform native CAS/admission; no renderer grant. */
export interface VisualAssetHost {
  command(command: ImageCommand): Promise<{ receiptId: string }>;
}

export async function sendImageIntent(
  host: VisualAssetHost,
  original: ImageSessionView,
  current: () => ImageSessionView | null,
  command: ImageCommand,
): Promise<{
  receiptId: string;
  originProjectId: string;
  originRunId: string;
  currentViewChanged: boolean;
}> {
  // Detach before any await: later edits cannot relabel this command or its result.
  const frozen = structuredClone(original);
  const payload = structuredClone(command);
  const now = current();
  if (
    !now ||
    !sameImageView(frozen, now) ||
    payload.projectId !== frozen.source.projectId ||
    payload.runId !== frozen.runId ||
    payload.expectedRevision !== frozen.revision
  )
    throw new Error('image-view-changed');
  const receipt = await host.command(payload); // Never retry an invoked command on transport uncertainty.
  if (!receipt.receiptId.trim()) throw new Error('image-receipt-missing');
  const after = current();
  return {
    receiptId: receipt.receiptId,
    originProjectId: frozen.source.projectId,
    originRunId: frozen.runId,
    currentViewChanged: !after || !sameImageView(frozen, after),
  };
}

export type PixelReviewReceipt = Readonly<{
  assetId: string;
  assetVersion: number;
  contentHash: string;
  actualInputReceiptId: string;
  reviewModelId: string;
  pixelsDelivered: boolean;
  observed: string;
  uncertain: readonly string[];
}>;
export function imageReviewStatus(
  candidate: ImageCandidate,
  receipt: PixelReviewReceipt | null,
): 'reviewed' | 'not-reviewed' {
  return receipt?.pixelsDelivered === true &&
    Boolean(receipt.actualInputReceiptId.trim()) &&
    Boolean(receipt.reviewModelId.trim()) &&
    Boolean(receipt.observed.trim()) &&
    receipt.assetId === candidate.assetId &&
    receipt.assetVersion === candidate.assetVersion &&
    receipt.contentHash === candidate.contentHash
    ? 'reviewed'
    : 'not-reviewed';
}

export type ImageBatchProjection = Readonly<{
  expected: number;
  received: readonly ImageCandidate[];
  conflicts: readonly ImageCandidate[];
  unexpected: readonly ImageCandidate[];
  missing: number;
  status: 'complete' | 'partial' | 'anomalous';
}>;
/** A snapshot, not an event reducer: repeated sample IDs must contain identical qualified metadata.
 * Host importer alone reconciles status transitions, actual file bytes and attempt ownership. */
export function projectImageBatch(
  operationId: string,
  projectId: string,
  expected: number,
  receipts: readonly ImageCandidate[],
): ImageBatchProjection {
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > 3)
    throw new Error('image-batch-size-invalid');
  const samples = new Map<string, ImageCandidate>();
  const ambiguousSamples = new Set<string>();
  const conflicts: ImageCandidate[] = [];
  const unexpected: ImageCandidate[] = [];
  const candidateSamples = new Map<string, Set<string>>();
  for (const item of receipts) {
    if (item.operationId !== operationId || item.projectId !== projectId || !item.sampleId.trim()) {
      unexpected.push(item);
      continue;
    }
    const ids = candidateSamples.get(item.candidateId) ?? new Set<string>();
    ids.add(item.sampleId);
    candidateSamples.set(item.candidateId, ids);
    const previous = samples.get(item.sampleId);
    if (!previous) samples.set(item.sampleId, item);
    else if (
      previous.assetId !== item.assetId ||
      previous.assetVersion !== item.assetVersion ||
      previous.contentHash !== item.contentHash ||
      previous.candidateId !== item.candidateId ||
      previous.studioVersionId !== item.studioVersionId ||
      previous.seed !== item.seed ||
      previous.directionId !== item.directionId ||
      previous.sourceRevision !== item.sourceRevision ||
      previous.parentCandidateId !== item.parentCandidateId ||
      previous.status !== item.status ||
      previous.references.length !== item.references.length ||
      previous.references.some((ref, index) => {
        const other = item.references[index];
        return (
          !other ||
          ref.assetId !== other.assetId ||
          ref.version !== other.version ||
          ref.contentHash !== other.contentHash ||
          ref.role !== other.role ||
          ref.use !== other.use
        );
      })
    ) {
      ambiguousSamples.add(item.sampleId);
      if (!conflicts.includes(previous)) conflicts.push(previous);
      if (!conflicts.includes(item)) conflicts.push(item);
    }
  }
  // A candidate ID must identify one sample. Keep all conflicting receipts as
  // evidence, but expose neither side of an ambiguous identity for selection.
  const ambiguousIds = new Set(
    [...candidateSamples].filter(([, ids]) => ids.size > 1).map(([id]) => id),
  );
  for (const item of receipts) {
    if (
      item.operationId === operationId &&
      item.projectId === projectId &&
      item.sampleId.trim() &&
      ambiguousIds.has(item.candidateId) &&
      !conflicts.includes(item)
    )
      conflicts.push(item);
  }
  const received = [...samples.values()].filter(
    (item) => !ambiguousIds.has(item.candidateId) && !ambiguousSamples.has(item.sampleId),
  );
  return structuredClone({
    expected,
    received,
    conflicts,
    unexpected,
    missing: Math.max(0, expected - received.length),
    status:
      conflicts.length || unexpected.length || received.length > expected
        ? 'anomalous'
        : received.length === expected
          ? 'complete'
          : 'partial',
  });
}
