import { createHash } from 'node:crypto';
import type { CliObservedBudget, ImageGenerationResponse } from '@closure/shared-contracts';
import type {
  CliImageOperationResult,
  CliImageReceipt,
} from '@closure/model-protocols/codex-cli/image-operation';
import type {
  ImageOperationCandidate,
  ImageOperationHandle,
  ImageOperationRefine,
  ImageOperationSelect,
  ImageOperationSource,
  ImageOperationStart,
  ImageOperationView,
  ImageOperationSavedPlan,
} from '@closure/shared-contracts';
import type { ImagePacingSnapshot } from './imageOperationPacing';
import type { StudioState } from './store';
import type {
  PreparedNovelAiManagedImage,
  NativeNovelAiVibeEncoding,
} from './novelAiManagedImageRequest';

export interface PreparedImageStep {
  actionId: string;
  workVersionId: string;
  directionId: string;
  prompt: string;
  samples: number;
  size?: string;
  quality?: string;
  parent?: { candidateId: string; assetId: string; assetVersion: number; contentHash: string };
  /** Effective saved-recipe expansion frozen in the native author action. */
  novelAi?: PreparedNovelAiManagedImage;
  planningBase?: string;
}
export type ImageActionEvent =
  | { kind: 'start'; input: ImageOperationStart; step: PreparedImageStep }
  | { kind: 'select'; input: ImageOperationSelect }
  | { kind: 'refine'; input: ImageOperationRefine; step: PreparedImageStep }
  | { kind: 'stop' };
export interface ImageActionArtifact {
  version: 1;
  packet: {
    purpose: 'image-operation';
    projectPath: string;
    projectId: string;
    registryId: string;
    operationId: string;
    actionId: string;
    source: ImageOperationSource;
    budget: { planId: string; ceilingTokens: number; cli: CliObservedBudget } | null;
  };
  event: ImageActionEvent;
}
export interface NativeImageResult {
  state: 'received' | 'unknown' | 'failed' | 'stopped';
  attemptId: string | null;
  response?: ImageGenerationResponse;
  encodings?: NativeNovelAiVibeEncoding[];
  /** Local full-source derivatives; response.images remains the unmodified provider crop receipts. */
  composites?: {
    sampleIndex: number;
    b64Json: string;
    mimeType: 'image/png';
    width: number;
    height: number;
  }[];
  /** Bytes are in response.images in this same order; exact native/provider locators stay native. */
  cli?: Omit<CliImageOperationResult, 'images'> & { receipts: Omit<CliImageReceipt, 'bytes'>[] };
  error?: string;
}
export interface NativeImageTaskSnapshot {
  taskId: string;
  actionId: string;
  state: 'pending' | 'running' | 'received' | 'unknown' | 'failed' | 'stopped';
  result?: NativeImageResult;
  dispatched?: boolean;
  preparing?: boolean;
  pacing?: ImagePacingSnapshot;
}
export interface NativeImagePlanSnapshot {
  state: 'planning' | 'ready' | 'unknown' | 'failed';
  plan?: ImageOperationSavedPlan;
  error?: string;
}
/** Pending/inflight/unknown reserve their requested count. Only proven no-dispatch failures release it. */
export function imageOperationOccupancy(
  actions: readonly ImageActionArtifact[],
  tasks: readonly NativeImageTaskSnapshot[],
): number {
  const steps = actions.flatMap((action) =>
    action.event.kind === 'start' || action.event.kind === 'refine' ? [action.event.step] : [],
  );
  return tasks.reduce((total, task) => {
    const requested = steps.find((step) => step.actionId === task.actionId)?.samples ?? 0;
    const received = task.result?.response?.images.length ?? 0;
    return (
      total +
      (task.state === 'received' || task.state === 'failed' || task.state === 'stopped'
        ? received
        : Math.max(requested, received))
    );
  }, 0);
}
export const imageBytesHash = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** Derive candidates from each native task's complete result, including equal-byte samples. */
export function projectImageOperation(
  handle: ImageOperationHandle,
  actions: readonly ImageActionArtifact[],
  tasks: readonly NativeImageTaskSnapshot[],
  studio: StudioState,
  planning?: NativeImagePlanSnapshot,
  _displayNow = Date.now(),
): ImageOperationView {
  const original = actions[0];
  if (!original || original.event.kind !== 'start')
    throw new Error('image-operation-original-unavailable');
  const start = original.event.input;
  const sourceRevision = imageBytesHash(Buffer.from(JSON.stringify(start.source.ref)));
  const steps = actions.flatMap((action) =>
    action.event.kind === 'start' || action.event.kind === 'refine' ? [action.event.step] : [],
  );
  const candidates: ImageOperationCandidate[] = [];
  for (const task of tasks) {
    const step = steps.find((item) => item.actionId === task.actionId);
    if (!step) throw new Error('image-operation-task-action-mismatch');
    for (const [index, image] of (task.result?.response?.images ?? []).entries()) {
      const rawBytes = image.b64Json ? Buffer.from(image.b64Json, 'base64') : undefined;
      const rawHash = rawBytes ? imageBytesHash(rawBytes) : '';
      const rawMedia = studio.media.find((item) => item.sha256 === rawHash);
      const composite = task.result?.composites?.find((item) => item.sampleIndex === index);
      const bytes = step.novelAi?.inpaint
        ? composite && Buffer.from(composite.b64Json, 'base64')
        : rawBytes;
      const hash = bytes ? imageBytesHash(bytes) : '';
      const media = studio.media.find((item) => item.sha256 === hash);
      const sampleId = `${task.taskId}:${index + 1}`;
      const imported =
        media && ['indexed', 'bound', 'notified'].includes(media.stage) && !media.error;
      candidates.push({
        candidateId: `${handle.operationId}:${sampleId}`,
        sampleId,
        directionId: step.directionId,
        operationId: handle.operationId,
        projectId: original.packet.projectId,
        sourceRevision: sourceRevision,
        assetId: media?.assetId ?? '',
        assetVersion: media?.version ?? 0,
        contentHash: hash,
        studioVersionId: step.workVersionId,
        status: imported ? 'imported' : rawBytes ? 'received' : 'invalid',
        parentCandidateId: step.parent?.candidateId ?? null,
        references: step.novelAi
          ? step.novelAi.references.inputs.flatMap((input) => {
              const roles: ImageOperationCandidate['references'][number]['role'][] =
                input.kind === 'precise'
                  ? input.purpose === 'style'
                    ? ['style']
                    : input.purpose === 'character'
                      ? ['identity']
                      : input.purpose === 'character&style'
                        ? ['identity', 'style']
                        : []
                  : [input.kind === 'vibe' ? 'style' : input.kind];
              return roles.map((role) => ({
                assetId: input.assetId,
                version: input.version,
                contentHash: input.contentHash,
                role,
                use: 'generation' as const,
              }));
            })
          : step.parent
            ? [
                {
                  assetId: step.parent.assetId,
                  version: step.parent.assetVersion,
                  contentHash: step.parent.contentHash,
                  role: 'base',
                  use: 'generation',
                },
              ]
            : [],
        ...(step.novelAi?.inpaint
          ? {
              rawProviderImage: {
                contentHash: rawHash,
                assetId: rawMedia?.assetId ?? '',
                assetVersion: rawMedia?.version ?? 0,
              },
            }
          : {}),
        seed: null,
      });
    }
  }
  const selection = actions.filter((action) => action.event.kind === 'select').at(-1)?.event;
  const selectedCandidateId = selection?.kind === 'select' ? selection.input.candidateId : null;
  const active = tasks.find((task) => task.state === 'pending' || task.state === 'running');
  const stopped = actions.some((action) => action.event.kind === 'stop');
  const latestStep = steps.at(-1)!;
  return {
    handle,
    runId: handle.operationId,
    revision: actions.length,
    acceptedActionIds: actions.map((action) => action.packet.actionId),
    source: {
      projectId: original.packet.projectId,
      sourceId: start.source.ref.sourceId,
      sourceRevision: sourceRevision,
      qualificationId: sourceRevision,
      horizon: start.source.horizon,
      storyTime: start.source.storyTime,
      viewpoint: start.source.viewpoint,
    },
    target: start.target,
    purpose: start.purpose,
    phase: stopped
      ? 'stopped'
      : active
        ? !active.dispatched && !active.preparing
          ? 'queued'
          : latestStep.parent
            ? 'refining'
            : 'exploring'
        : planning?.state === 'planning'
          ? 'planning'
          : selectedCandidateId
            ? 'selected'
            : 'awaiting-selection',
    ...(planning?.plan ? { plan: planning.plan } : {}),
    ...(planning
      ? {
          planningStatus: {
            state: planning.state,
            ...(planning.error ? { error: planning.error } : {}),
          },
        }
      : {}),
    maxImages: start.maxImages,
    remainingImages: Math.max(0, start.maxImages - imageOperationOccupancy(actions, tasks)),
    ...(active?.pacing
      ? {
          pacing: {
            phase: active.pacing.phase === 'blocked' ? 'blocked' : 'queued',
            remainingMs: 0,
            until: null,
            reason: active.pacing.reason,
          },
        }
      : {}),
    candidates,
    selectedCandidateId,
    manualDraftRevision: latestStep.workVersionId,
    requestedCount: steps.reduce((sum, step) => sum + step.samples, 0),
    receivedCount: candidates.length,
    importedCount: candidates.filter((candidate) => candidate.status === 'imported').length,
    attempts: tasks.map((task) => ({
      taskId: task.taskId,
      attemptId: task.result?.attemptId ?? null,
      state: task.state,
      ...(task.result?.error ? { error: task.result.error } : {}),
    })),
    usage: 'unknown',
  };
}
