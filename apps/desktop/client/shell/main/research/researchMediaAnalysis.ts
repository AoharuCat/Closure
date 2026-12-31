import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  WORKSPACE_DIRECTORY_NAME,
  PI_NATIVE_IMAGE_REFERENCE_MIME,
  piNativeImageReferenceEnvelopeSchema,
  piNativeToolImageOriginSchema,
  piNativeImageReferenceSchema,
  type PiNativeToolImageSet,
} from '@closure/shared-contracts';
import { researchMediaCandidateInputSchema } from '@closure/shared-contracts/server';
import {
  mediaSourceRevisionSchema,
  mediaFrameEvidenceSchema,
  materialTranscriptEvidenceSchema,
} from '@closure/shared-contracts/contracts/media-evidence';
import { getMaterialRow } from '../db/materialIndexer';
import { listCraftTerms } from '../db/closureCraftTermRepository';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import type { ToolHandlerContext, ToolExecuteResponse } from '../ipc/toolHandlers/types';
import { qualifyToolImageReferences } from '../ipc/toolImageReferences';
import { effectApplied } from '../ipc/toolHandlers/effectEvidence';
import { getPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import type { readNativeToolImageDeliveryForProject as ReadNativeToolImageDeliveryFn } from '../runtime/piDurable/dialogueHostRegistry';
import { readNativeToolImageDeliveryForProject as readNativeToolImageDeliveryViaPort } from '@closure/shell-core/core/nativeDialoguePorts';
const readNativeToolImageDeliveryForProject = ((
  ...args: Parameters<typeof ReadNativeToolImageDeliveryFn>
) => readNativeToolImageDeliveryViaPort(...args)) as typeof ReadNativeToolImageDeliveryFn;
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import type { ResearchToolParent } from './browserHost';
import { readRegisteredBrowserSnapshot } from './browserSnapshotRegistry';
import { readResearchEvidence } from './researchEvidenceReader';

const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const imagesSchema = piNativeToolImageOriginSchema.extend({
  sessionId: z.string().min(1),
  references: z.array(piNativeImageReferenceSchema).min(1).max(256),
});
const sourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('web'),
      materialId: z.string(),
      revisionId: z.string(),
      observationId: z.string(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('video'),
      materialId: z.string(),
      range: z
        .object({
          kind: z.literal('media-frames'),
          materialId: z.string(),
          revisionId: z.string(),
          frameIds: z.array(z.string()).min(1).max(256),
          observationPath: z.string(),
          observationHash: z.string(),
        })
        .strict(),
    })
    .strict(),
]);
export type ResearchImageSource = z.infer<typeof sourceSchema>;
const receiptSchema = z
  .object({
    version: z.literal(1),
    projectId: z.string(),
    parentId: z.string(),
    images: imagesSchema,
    source: sourceSchema,
  })
  .strict();
function receiptPath(project: string, token: string): string {
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('research-media/invalid-observation-token');
  const file = path.join(
    project,
    WORKSPACE_DIRECTORY_NAME,
    'research-media/tool-images',
    token,
    'research-observation.json',
  );
  assertWithinProject(project, file);
  return file;
}
async function immutable(file: string, bytes: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  try {
    await writeFile(file, bytes, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if ((await readFile(file, 'utf8')) !== bytes)
      throw new Error('research-media/immutable-artifact-conflict');
  }
}
/** Producer receipt, colocated with the exact native tool images. This grants no consumption status. */
export async function recordResearchImageObservation(
  context: ToolHandlerContext,
  parent: ResearchToolParent,
  source: ResearchImageSource,
  images: PiNativeToolImageSet,
): Promise<{ observationToken: string; observationReceiptHash: string }> {
  qualifyToolImageReferences(context.projectDir, images, images);
  const token = path.posix.basename(path.posix.dirname(images.references[0].path));
  const file = receiptPath(context.projectDir, token);
  parent.assertCurrent();
  parent.signal.throwIfAborted();
  context.abort.throwIfAborted();
  const raw = JSON.stringify(
    receiptSchema.parse({
      version: 1,
      projectId: parent.projectId,
      parentId: parent.parentId,
      images,
      source,
    }),
  );
  await immutable(file, raw);
  parent.assertCurrent();
  parent.signal.throwIfAborted();
  context.abort.throwIfAborted();
  return { observationToken: token, observationReceiptHash: 'sha256:' + hash(raw) };
}

/** Bind the local source receipt to the producer output already committed in native history. */
function assertCommittedObservation(
  projectPath: string,
  conversationId: string,
  images: PiNativeToolImageSet,
  token: string,
  receiptHash: string,
): void {
  const occurrence = images.toolOccurrence;
  const assistant = /^pi@([1-9][0-9]*)$/.exec(occurrence.sourceMessageId);
  if (!assistant || !Number.isSafeInteger(Number(assistant[1])))
    throw new Error('research-media/producer-entry-invalid');
  withNativeReadonlySnapshot(projectPath, (tx) => {
    const rows = tx.allSync<{ record: string }>(
      `SELECT e.record FROM tasks t JOIN entries e ON e.id=json_extract(t.record,'$.state.outcome.result.entryId')
       WHERE t.conversation_id=? AND json_extract(t.record,'$.kind')='pi.tool'
       AND json_extract(t.record,'$.input.assistant')=? AND json_extract(t.record,'$.input.callId')=?`,
      Number(conversationId),
      Number(assistant[1]),
      occurrence.callId,
    );
    if (rows.length !== 1) throw new Error('research-media/producer-result-unavailable');
    const entry = JSON.parse(rows[0].record);
    const message = entry.model?.[0];
    if (
      entry.kind !== 'pi.tool-result' ||
      String(entry.conversationId) !== conversationId ||
      message?.role !== 'toolResult' ||
      message.toolCallId !== occurrence.callId ||
      message.toolName !== occurrence.toolName ||
      message.isError !== false
    )
      throw new Error('research-media/producer-result-mismatch');
    const text = message.content
      .filter((part: { type: string }) => part.type === 'text')
      .map((part: { text: string }) => part.text)
      .join('');
    const output = JSON.parse(text);
    if (output.observationToken !== token || output.observationReceiptHash !== receiptHash)
      throw new Error('research-media/committed-observation-changed');
  });
}

/** Model analysis enters as a live tool call. Only durable successful provider delivery proves which pixels were sent. */
export async function submitResearchMediaCandidate(
  context: ToolHandlerContext,
  parent: ResearchToolParent,
): Promise<ToolExecuteResponse> {
  const input = researchMediaCandidateInputSchema.parse(context.params);
  const assertCurrent = () => {
    parent.assertCurrent();
    parent.signal.throwIfAborted();
    context.abort.throwIfAborted();
  };
  assertCurrent();
  const file = receiptPath(parent.projectPath, input.observationToken);
  if ((await stat(file)).size > 1024 * 1024) throw new Error('research-media/receipt-too-large');
  const receiptRaw = await readFile(file, 'utf8');
  const receipt = receiptSchema.parse(JSON.parse(receiptRaw));
  assertCurrent();
  if (receipt.projectId !== parent.projectId || receipt.parentId !== parent.parentId)
    throw new Error('research-media/observation-parent-mismatch');
  const delivery = await readNativeToolImageDeliveryForProject({
    projectPath: parent.projectPath,
    images: receipt.images,
  });
  assertCurrent();
  if (
    !delivery ||
    JSON.stringify([delivery.conversationId, delivery.images.originalRequestId]) !== parent.parentId
  ) {
    throw new Error('research-media/original-pixels-not-delivered');
  }
  assertCommittedObservation(
    parent.projectPath,
    delivery.conversationId,
    delivery.images,
    input.observationToken,
    'sha256:' + hash(receiptRaw),
  );
  qualifyToolImageReferences(parent.projectPath, receipt.images, delivery.images);
  const material = getMaterialRow(receipt.source.materialId);
  if (!material || material.scope !== 'project' || material.projectId !== parent.projectId)
    throw new Error('research-media/material-unavailable');
  const web =
    receipt.source.kind === 'web'
      ? await readRegisteredBrowserSnapshot(parent.projectPath, material.materialId)
      : undefined;
  let video: z.infer<typeof observationSchema> | undefined;
  if (receipt.source.kind === 'video') {
    await readResearchEvidence(
      parent.projectPath,
      material.provenance.sourcePath,
      receipt.source.range,
    );
    const target = path.resolve(parent.projectPath, receipt.source.range.observationPath);
    assertWithinProject(parent.projectPath, target);
    const raw = await readFile(target);
    if ('sha256:' + hash(raw) !== receipt.source.range.observationHash)
      throw new Error('research-media/observation-changed');
    video = observationSchema.parse(JSON.parse(raw.toString('utf8')));
    if (video.sourceStatus !== 'current' || !material.quality.mediaEvidence)
      throw new Error('research-media/current-video-required');
  }
  assertCurrent();
  if (
    web &&
    receipt.source.kind === 'web' &&
    (web.snapshot.revisionId !== receipt.source.revisionId ||
      web.snapshot.observationId !== receipt.source.observationId)
  ) {
    throw new Error('research-media/web-observation-changed');
  }
  const expected = web
    ? web.snapshot.screenshots.map((shot) => shot.sha256)
    : video!.frames.map((frame) => frame.imageHash.slice(7));
  if (
    JSON.stringify(expected) !==
    JSON.stringify(delivery.images.references.map((reference) => reference.sha256))
  )
    throw new Error('research-media/source-image-mismatch');
  if (!input.candidates)
    return {
      title: 'research_media_candidate',
      output: JSON.stringify({
        status: 'classification-required',
        observationToken: input.observationToken,
        terms: listCraftTerms({ status: 'active' }).map((term) => ({
          termId: term.termId,
          name: term.name,
          category: term.category,
        })),
        limitations: web?.snapshot.limitations ?? video!.limitations,
      }),
    };
  const artifact = JSON.stringify({
    version: 1,
    kind: 'research-media-analysis',
    source: receipt.source,
    delivery,
    analysisOccurrence: context.nativeTurnReference,
    candidates: input.candidates,
  });
  const artifactHash = 'sha256:' + hash(artifact);
  const artifactPath = path.posix.join(
    WORKSPACE_DIRECTORY_NAME,
    'research-media/analyses',
    hash(artifact) + '.json',
  );
  const target = path.resolve(parent.projectPath, artifactPath);
  assertWithinProject(parent.projectPath, target);
  await immutable(target, artifact);
  assertCurrent();
  const candidates = input.candidates.map((candidate, index) => {
    const analysis = {
      artifactPath,
      artifactHash,
      revisionId: artifactHash,
      recipe: { id: 'closure-research-media-analysis', version: '1' },
      claimId: hash(artifact) + ':' + index,
      kind: 'craft_candidate' as const,
      actualModalities: web ? ['screenshots' as const] : ['frames' as const],
      limitations: candidate.limitations,
    };
    const mediaPort = getPiDurableHostPorts().mediaCraftAnalysis;
    if (
      !mediaPort?.webCraftEvidence ||
      !mediaPort.videoCraftEvidence ||
      !mediaPort.captureCraftMediaSourceGuard ||
      !mediaPort.stageMediaCraftCandidatesForReview
    ) {
      throw new Error('core-port-unregistered:piDurableHostPorts.mediaCraftAnalysis');
    }
    return {
      ...candidate,
      mediaEvidence: web
        ? mediaPort.webCraftEvidence(
            web.snapshot,
            analysis,
            web.snapshot.screenshots.map((shot) => shot.path),
          )
        : mediaPort.videoCraftEvidence(
            material.materialId,
            video!,
            material.quality.mediaEvidence!.viewRevisionId,
            analysis,
            video!.frames.map((frame) => frame.frameId),
          ),
    };
  });
  const mediaPort = getPiDurableHostPorts().mediaCraftAnalysis!;
  // Last asynchronous boundary: hash the actual source after the immutable analysis is written.
  const sourceGuard = await mediaPort.captureCraftMediaSourceGuard!(
    candidates[0].mediaEvidence,
    material,
    parent.projectPath,
    { signal: context.abort },
  );
  assertCurrent();
  // No await between capture and the synchronous pending-review transaction.
  const result = mediaPort.stageMediaCraftCandidatesForReview!(material.materialId, {
    candidates,
    assertCurrent,
    sourceGuard,
  }) as { ok: boolean; message?: string; [key: string]: unknown };
  if (!result.ok) throw new Error('research-media/candidate-refused: ' + result.message);
  assertCurrent();
  return {
    title: 'research_media_candidate',
    output: JSON.stringify({ status: 'pending_review', ...result, artifactPath, artifactHash }),
    metadata: {
      researchMediaAnalysis: { artifactPath, artifactHash, deliveryAttemptId: delivery.attemptId },
      ...result,
    },
    ...effectApplied('research-media:pending-review'),
  };
}
const observationSchema = z.object({
  source: mediaSourceRevisionSchema,
  sourceStatus: z.enum(['current', 'stale', 'missing']),
  frames: z.array(mediaFrameEvidenceSchema).min(1),
  requested: z.object({ startMs: z.number(), endMs: z.number() }),
  modalities: z.array(z.enum(['frames', 'subtitles'])),
  limitations: z.array(z.string()),
  transcripts: z.array(materialTranscriptEvidenceSchema),
});

/** Freeze actual committed tool observations into the existing research finding artifact. */
export async function readResearchCardImageEvidence(input: {
  projectPath: string;
  conversationId: string;
  requestId: string;
  records: readonly string[];
}) {
  const observations = [];
  for (const record of input.records) {
    const message = JSON.parse(record).model?.[0];
    if (
      message?.role !== 'toolResult' ||
      message.isError !== false ||
      !['browser_start', 'browser_action', 'browser_observe', 'media_observe'].includes(
        message.toolName,
      )
    )
      continue;
    const envelopes = message.content
      .filter(
        (part: { type: string; mimeType?: string }) =>
          part.type === 'image' && part.mimeType === PI_NATIVE_IMAGE_REFERENCE_MIME,
      )
      .map((part: { data: string }) =>
        piNativeImageReferenceEnvelopeSchema.parse(JSON.parse(part.data)),
      );
    if (!envelopes.length || envelopes[0].toolOrigin?.originalRequestId !== input.requestId)
      continue;
    const raw = message.content
      .filter((part: { type: string }) => part.type === 'text')
      .map((part: { text: string }) => part.text)
      .join('');
    let output: Record<string, unknown>;
    try {
      output = JSON.parse(raw);
    } catch {
      continue;
    }
    if (
      typeof output.observationToken !== 'string' ||
      typeof output.observationReceiptHash !== 'string'
    )
      continue;
    const file = receiptPath(input.projectPath, output.observationToken);
    if ((await stat(file)).size > 1024 * 1024) throw new Error('research-media/receipt-too-large');
    const receiptRaw = await readFile(file, 'utf8'),
      receipt = receiptSchema.parse(JSON.parse(receiptRaw));
    if (receipt.parentId !== JSON.stringify([input.conversationId, input.requestId])) continue;
    if ('sha256:' + hash(receiptRaw) !== output.observationReceiptHash)
      throw new Error('research-media/committed-observation-changed');
    assertCommittedObservation(
      input.projectPath,
      input.conversationId,
      receipt.images,
      output.observationToken,
      output.observationReceiptHash,
    );
    const material = getMaterialRow(receipt.source.materialId);
    if (!material || material.projectId !== receipt.projectId || material.scope !== 'project')
      throw new Error('research-media/material-unavailable');
    const range =
      receipt.source.kind === 'web'
        ? {
            kind: 'web-observation' as const,
            materialId: receipt.source.materialId,
            revisionId: receipt.source.revisionId,
            observationId: receipt.source.observationId,
          }
        : receipt.source.range;
    const read = await readResearchEvidence(
      input.projectPath,
      material.provenance.sourcePath,
      range,
    );
    const delivery = await readNativeToolImageDeliveryForProject({
      projectPath: input.projectPath,
      images: receipt.images,
    });
    if (
      delivery &&
      (delivery.conversationId !== input.conversationId ||
        delivery.images.originalRequestId !== input.requestId)
    )
      throw new Error('research-media/delivery-parent-mismatch');
    observations.push({
      source: receipt.source,
      evidence: read.evidence,
      producer: receipt.images,
      ...(delivery ? { delivery } : {}),
      deliveredModalities: delivery
        ? [receipt.source.kind === 'web' ? 'screenshots' : 'frames']
        : [],
      limitations: [
        ...read.evidence.limitations,
        'Delivery proves the provider received these original pixels; it does not verify each model claim.',
      ],
    });
  }
  return observations;
}
