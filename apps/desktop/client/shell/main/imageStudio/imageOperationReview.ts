import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  sameSourceRevision,
  type PiNativeLiveToolOccurrence,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import type {
  ImageOperationApi,
  ImageOperationHandle,
  ImageOperationSource,
  ImageOperationPixelObservation,
} from '@closure/shared-contracts';
import type { CapturedNativeProjectAuthorization } from '../core/nativeProjectAuthority';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { observeSourceLive, qualifySource } from '../fs/sourceObserver';
import { prepareOriginalVisionImage } from '@closure/media-research/research/visionAnalysis';
import {
  captureRoutedNativeOperation,
  runRoutedNativeOperationRoot,
  runRoutedNativeOperationOneShot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { imageBytesHash } from '@closure/media-research/imageStudio/imageOperationProjection';
import { loadStudioState, STUDIO_IMAGE_BYTES, StudioError, type StudioStorePorts } from '@closure/media-research/imageStudio/store';

interface ImagePixelReviewInput {
  api: ImageOperationApi;
  handle: ImageOperationHandle;
  candidateId: string;
  capture: CapturedNativeProjectAuthorization;
  studio: StudioStorePorts;
  source: ImageOperationSource;
  reviewId: string;
  instruction: string;
  abort: AbortSignal;
}
/** Main-only explicit author review. No read or manual export invokes a model. */
export function reviewImageOperationPixels(
  input: ImagePixelReviewInput,
): Promise<ImageOperationPixelObservation> {
  return reviewPixels(input);
}
/** AI callers supply their genuine native parent/live occurrence; no new author root/budget. */
export function reviewImageOperationPixelsForOperation(
  input: ImagePixelReviewInput & {
    operation: PiNativeOperationRef;
    toolOccurrence?: PiNativeLiveToolOccurrence;
  },
): Promise<ImageOperationPixelObservation> {
  return reviewPixels(input, { operation: input.operation, toolOccurrence: input.toolOccurrence });
}
async function reviewPixels(
  input: ImagePixelReviewInput,
  parent?: {
    operation: PiNativeOperationRef;
    toolOccurrence?: PiNativeLiveToolOccurrence;
  },
): Promise<ImageOperationPixelObservation> {
  z.string().uuid().parse(input.reviewId);
  const instruction = z.string().trim().min(1).max(8000).parse(input.instruction);
  const { capture, studio, source } = input,
    projectPath = capture.projectPath;
  const assertCallerSource = () => {
    capture.assertCurrent();
    studio.assertCurrent();
    input.abort.throwIfAborted();
    if (
      source.ref.work.namespace !== 'project' ||
      source.ref.work.workId !== studio.novelId ||
      source.ref.work.registryId !== studio.registryId
    ) {
      throw new StudioError('conflict', 'pixel review source belongs to another work');
    }
    const observed = observeSourceLive(projectPath, source.ref);
    if (!observed.ok || !sameSourceRevision(observed.observation.ref, source.ref)) {
      throw new StudioError('conflict', 'pixel review source changed');
    }
  };
  assertCallerSource();
  const view = await input.api.read(input.handle);
  if (
    view.source.sourceRevision !== imageBytesHash(Buffer.from(JSON.stringify(source.ref))) ||
    view.source.horizon !== source.horizon ||
    view.source.storyTime !== source.storyTime ||
    view.source.viewpoint !== source.viewpoint
  ) {
    throw new StudioError('conflict', 'pixel review source differs from the original image action');
  }
  const candidate = view.candidates.find(
    (item) => item.candidateId === input.candidateId && item.status === 'imported',
  );
  if (!candidate)
    throw new StudioError('not_found', 'imported candidate is required for pixel review');
  const readPixels = () => {
    assertCallerSource();
    const media = loadStudioState(studio).state.media.find(
      (item) =>
        item.assetId === candidate.assetId &&
        item.version === candidate.assetVersion &&
        item.sha256 === candidate.contentHash,
    );
    if (!media || !['indexed', 'bound', 'notified'].includes(media.stage)) {
      throw new StudioError('conflict', 'pixel review media version changed');
    }
    const file = path.resolve(projectPath, media.relativePath);
    assertWithinProject(projectPath, file);
    if (statSync(file).size > STUDIO_IMAGE_BYTES)
      throw new StudioError('invalid_input', 'pixel review image byte bound');
    const bytes = readFileSync(file);
    if (imageBytesHash(bytes) !== candidate.contentHash)
      throw new StudioError('conflict', 'pixel review image bytes changed');
    return { bytes, mimeType: media.mimeType };
  };
  const qualified = await qualifySource({ projectPath, ref: source.ref });
  if (qualified.status !== 'current')
    throw new StudioError('conflict', 'pixel review source is unqualified');
  const pixels = readPixels();
  const prepared = prepareOriginalVisionImage(pixels.bytes.toString('base64'), pixels.mimeType);
  if (!prepared.ok) throw new StudioError('invalid_input', prepared.reason);
  const invocationKey = `image:${input.handle.operationId}:review:${input.reviewId}`;
  const request = {
    source: 'image-operation-review',
    invocationKey,
    attempt: 1,
    role: 'vision',
    abort: input.abort,
    userContent: [
      { type: 'text' as const, text: instruction },
      {
        type: 'image' as const,
        image: { b64Json: prepared.buffer.toString('base64'), mimeType: prepared.mimeType },
      },
    ],
    sourceRevisions: {
      image_operation: input.handle.operationId,
      image_candidate: candidate.candidateId,
      image_asset_version: String(candidate.assetVersion),
      image_content_hash: candidate.contentHash,
      image_source_revision: view.source.sourceRevision,
    },
    validateSource: () => {
      readPixels();
    },
  };
  const result = parent
    ? await runRoutedNativeOperationOneShot({ ...request, ...parent })
    : await runRoutedNativeOperationRoot({
        ...request,
        projectPath,
        rootCallKey: `${invocationKey}#1`,
        capture: captureRoutedNativeOperation({
          projectPath,
          authorIntake: true,
          roles: { vision: { slot: 'vision-read' } },
        }),
      });
  readPixels();
  if (!result.operation || result.finishReason === 'length' || !result.content.trim()) {
    throw new StudioError('response_failed', 'pixel review did not return a complete observation');
  }
  return {
    assetId: candidate.assetId,
    assetVersion: candidate.assetVersion,
    contentHash: candidate.contentHash,
    operation: result.operation,
    nativeOriginalRequestId: result.operation.originalRequestId,
    nativeAnswerEntryId: result.nativeEntryId,
    modelRef: result.modelRef,
    replayed: result.replayed,
    observed: result.content,
  };
}
