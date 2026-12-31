import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ResearchSourceRange, ResearchSourceSnapshotReceipt } from '@closure/shared-contracts';
type ResearchSourceEvidence = NonNullable<ResearchSourceSnapshotReceipt['evidence']>;
import {
  mediaFrameEvidenceSchema,
  mediaSourceRevisionSchema,
  materialTranscriptEvidenceSchema,
} from '@closure/shared-contracts/contracts/media-evidence';
import { getMaterialRow } from '../db/materialIndexer';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { readTranscriptEvidence } from '@closure/shell-core/research/media/transcriptEvidence';
import { readRegisteredBrowserSnapshot } from './browserSnapshotRegistry';

async function assertSourceBytes(
  projectPath: string,
  relativePath: string,
  expected: string,
  limit: number,
) {
  const file = path.resolve(projectPath, relativePath);
  assertWithinProject(projectPath, file);
  const hash = createHash('sha256');
  let count = 0;
  for await (const chunk of createReadStream(file)) {
    count += chunk.length;
    if (count > limit) throw new Error('research-source-byte-limit');
    hash.update(chunk);
  }
  if ('sha256:' + hash.digest('hex') !== expected) throw new Error('research-source-bytes-changed');
}
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const id = z.string().regex(/^mat-[0-9a-f]{12}$/),
  revision = z.string().min(1);
const temporal = z
  .object({ startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() })
  .refine((r) => r.endMs > r.startMs);
const rangeSchema = z.union([
  z.object({
    kind: z.literal('web-observation'),
    materialId: id,
    revisionId: revision,
    observationId: z.string().uuid(),
    step: z.number().int().nonnegative().optional(),
  }),
  z
    .object({
      kind: z.literal('media-time'),
      materialId: id,
      revisionId: revision,
      startMs: z.number().int().nonnegative(),
      endMs: z.number().int().positive(),
      transcriptRevisionId: revision.optional(),
    })
    .refine((r) => r.endMs > r.startMs),
  z.object({
    kind: z.literal('transcript-cues'),
    materialId: id,
    revisionId: revision,
    cueIds: z.array(z.string().min(1)).min(1).max(10000),
  }),
  z.object({
    kind: z.literal('media-frames'),
    materialId: id,
    revisionId: revision,
    frameIds: z.array(z.string().uuid()).min(1).max(256),
    observationPath: z.string().min(1),
    observationHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  }),
]);
export function isEvidenceRange(range: ResearchSourceRange | undefined): boolean {
  return range !== undefined && range.kind !== 'full' && range.kind !== 'lines';
}
async function boundedRead(project: string, relative: string): Promise<Buffer> {
  const file = path.resolve(project, relative);
  assertWithinProject(project, file);
  if ((await stat(file)).size > 16 * 1024 * 1024) throw new Error('research-evidence-byte-limit');
  return readFile(file);
}

/** Reads registered immutable evidence. Video/image bytes never enter the UTF-8 source reader. */
export async function readResearchEvidence(
  projectPath: string,
  relativePath: string,
  input: ResearchSourceRange,
) {
  const range = rangeSchema.parse(input);
  const material = getMaterialRow(range.materialId),
    identity = resolveProjectWorkIdentity(projectPath);
  if (
    !material ||
    material.scope !== 'project' ||
    !identity.ok ||
    identity.identity.registryId !== material.projectId ||
    material.provenance.sourcePath !== relativePath
  )
    throw new Error('research-evidence-material-mismatch');
  if (range.kind === 'web-observation') {
    const { snapshot, raw, text } = await readRegisteredBrowserSnapshot(
      projectPath,
      range.materialId,
    );
    if (range.step !== undefined)
      throw new Error(
        'research-browser-step-index-not-recorded: use immutable observationId and actionBefore lineage',
      );
    if (snapshot.revisionId !== range.revisionId || snapshot.observationId !== range.observationId)
      throw new Error('research-browser-revision-mismatch');
    const evidence: ResearchSourceEvidence = {
      materialId: material.materialId,
      sourceId: snapshot.sourceId,
      revisionId: snapshot.revisionId,
      originalEvidenceHash: snapshot.originalEvidenceHash,
      derivedTextHash: snapshot.derivedTextHash,
      recipe: snapshot.recipe,
      artifactPaths: [
        snapshot.manifest.path,
        snapshot.evidence.path,
        snapshot.renderedText.path,
        ...snapshot.screenshots.map((s) => s.path),
      ],
      ...(snapshot.actionBefore ? { webActionBefore: snapshot.actionBefore } : {}),
      requested: range,
      covered: text.length ? [range] : [],
      uncovered: [
        {
          range,
          reason:
            'Source text read does not transport screenshot pixels; use browser observation image delivery for visual consumption',
        },
      ],
      modalities: text.length ? ['rendered-text'] : [],
      limitations: snapshot.limitations,
    };
    return { raw, decoded: text, content: text, evidence, truncated: true };
  }
  const root = path.join(projectPath, 'materials');
  let transcriptRefs = material.quality.transcriptEvidence
    ? [material.quality.transcriptEvidence]
    : [];
  let raw: Buffer, sourceRevisionId: string, originalHash: string, artifacts: string[];
  let durationMs: number | undefined;
  const media = material.quality.mediaEvidence;
  if (media) {
    const viewRelative = path.posix.join('materials', media.viewArtifact);
    raw = await boundedRead(projectPath, viewRelative);
    if (`sha256:${digest(raw)}` !== media.viewRevisionId)
      throw new Error('research-media-view-changed');
    const view = z
      .object({
        source: mediaSourceRevisionSchema,
        transcripts: z.array(materialTranscriptEvidenceSchema),
        notes: z.array(z.string()),
      })
      .parse(JSON.parse(raw.toString('utf8')));
    if (
      view.source.materialId !== material.materialId ||
      view.source.projectId !== material.projectId ||
      view.source.sourcePath !== relativePath ||
      view.source.revisionId !== media.revisionId ||
      view.source.sourceByteHash !== media.sourceByteHash
    )
      throw new Error('research-media-source-mismatch');
    sourceRevisionId = view.source.revisionId;
    originalHash = view.source.sourceByteHash;
    durationMs = view.source.durationMs;
    transcriptRefs = view.transcripts;
    const sourceManifestPath = path.posix.join('materials', media.manifestArtifact);
    const manifest = mediaSourceRevisionSchema.parse(
      JSON.parse((await boundedRead(projectPath, sourceManifestPath)).toString('utf8')),
    );
    if (JSON.stringify(manifest) !== JSON.stringify(view.source))
      throw new Error('research-media-manifest-mismatch');
    artifacts = [viewRelative, sourceManifestPath];
    await assertSourceBytes(projectPath, relativePath, originalHash, view.source.sizeBytes);
  } else {
    const ref = transcriptRefs.find((ref) => ref.transcriptRevisionId === range.revisionId);
    if (!ref) throw new Error('research-media-evidence-unavailable');
    raw = await boundedRead(projectPath, path.posix.join('materials', ref.rawArtifact));
    sourceRevisionId = ref.transcriptRevisionId;
    originalHash = ref.sourceByteHash;
    artifacts = [path.posix.join('materials', ref.rawArtifact)];
    await assertSourceBytes(projectPath, relativePath, originalHash, 50 * 1024 * 1024);
  }
  if (range.kind !== 'transcript-cues' && sourceRevisionId !== range.revisionId)
    throw new Error('research-media-revision-mismatch');
  const limitations: string[] = [
    'No audio was consumed. Frame samples do not establish continuous action or unsampled intervals.',
  ];
  let content = '',
    covered: ResearchSourceRange[] = [],
    truncated = false;
  const transcriptRevisions: NonNullable<ResearchSourceEvidence['transcriptRevisions']>[number][] =
    [];
  let frameEvidence: ResearchSourceEvidence['frameEvidence'];
  if (range.kind === 'media-frames') {
    const observationPath = range.observationPath;
    if (!media) throw new Error('research-frame-media-unavailable');
    const expectedRoot = path.posix.dirname(path.posix.join('materials', media.manifestArtifact));
    if (
      !observationPath.startsWith(`${expectedRoot}/observation-`) ||
      !observationPath.endsWith('/observation.json')
    )
      throw new Error('research-frame-observation-path-invalid');
    raw = await boundedRead(projectPath, observationPath);
    if ('sha256:' + digest(raw) !== range.observationHash)
      throw new Error('research-frame-observation-changed');
    const observation = z
      .object({
        source: mediaSourceRevisionSchema,
        frames: z.array(mediaFrameEvidenceSchema),
        requested: temporal,
        limitations: z.array(z.string()),
      })
      .parse(JSON.parse(raw.toString('utf8')));
    if (
      observation.source.revisionId !== range.revisionId ||
      observation.source.materialId !== range.materialId
    )
      throw new Error('research-frame-source-mismatch');
    const frames = observation.frames.filter((frame) => range.frameIds.includes(frame.frameId));
    if (frames.length !== new Set(range.frameIds).size)
      throw new Error('research-frame-id-missing');
    for (const frame of frames) {
      if (frame.sourceRevisionId !== range.revisionId)
        throw new Error('research-frame-revision-mismatch');
      if (!frame.imagePath.startsWith(path.posix.dirname(observationPath) + '/'))
        throw new Error('research-frame-outside-observation');
      const bytes = await boundedRead(projectPath, frame.imagePath);
      if (`sha256:${digest(bytes)}` !== frame.imageHash)
        throw new Error('research-frame-image-changed');
    }
    frameEvidence = frames;
    content = JSON.stringify({ frames, limitations: observation.limitations });
    artifacts.push(observationPath, ...frames.map((f) => f.imagePath));
    limitations.push(
      'Frame metadata and image hashes checked; the text source reader did not deliver frame pixels.',
    );
    truncated = true;
  } else {
    if (range.kind === 'media-time' && durationMs !== undefined && range.endMs > durationMs)
      throw new Error('research-media-time-outside-source');
    const refs =
      range.kind === 'transcript-cues'
        ? transcriptRefs.filter((ref) => ref.transcriptRevisionId === range.revisionId)
        : range.transcriptRevisionId
          ? transcriptRefs.filter((ref) => ref.transcriptRevisionId === range.transcriptRevisionId)
          : transcriptRefs;
    if (range.kind === 'media-time' && refs.length > 1)
      throw new Error('research-transcript-track-selection-required');
    if (range.kind === 'media-time' && range.transcriptRevisionId && refs.length !== 1)
      throw new Error('research-transcript-revision-unavailable');
    if (range.kind === 'transcript-cues' && refs.length !== 1)
      throw new Error('research-transcript-revision-unavailable');
    const cues = refs.flatMap((ref) => {
      const read = readTranscriptEvidence(root, ref, {
        maxCues: 10000,
        maxBytes: 16 * 1024 * 1024,
        ...(range.kind === 'media-time' ? { range } : { cueIds: range.cueIds }),
      });
      truncated ||= read.truncated;
      transcriptRevisions.push({
        revisionId: read.revision.revisionId,
        sourceByteHash: read.revision.sourceByteHash,
        transcriptHash: read.revision.transcriptHash,
        offsetMs: read.revision.offsetMs,
        calibrated: read.revision.calibrated,
        recipe: read.revision.recipe,
      });
      artifacts.push(path.posix.join('materials', ref.rawArtifact));
      return read.cues
        .filter((cue) => range.kind !== 'transcript-cues' || range.cueIds.includes(cue.cueId))
        .map((cue) => ({ ...cue, transcriptRevisionId: ref.transcriptRevisionId }));
    });
    if (range.kind === 'transcript-cues' && cues.length !== new Set(range.cueIds).size)
      throw new Error('research-cue-id-missing');
    content = cues
      .map((cue) => `[${cue.cueId} ${cue.startMs},${cue.endMs}) ${cue.text}`)
      .join('\n');
    covered = [...new Set(cues.map((cue) => cue.transcriptRevisionId))].map((revisionId) => ({
      kind: 'transcript-cues',
      materialId: range.materialId,
      revisionId,
      cueIds: cues.filter((cue) => cue.transcriptRevisionId === revisionId).map((cue) => cue.cueId),
    }));
    if (range.kind === 'media-time')
      limitations.push(
        'Only available subtitle cues in this interval were read; absent tracks, visuals and cue gaps remain unobserved.',
      );
  }
  const evidence: ResearchSourceEvidence = {
    materialId: range.materialId,
    sourceId: range.materialId,
    revisionId: range.revisionId,
    originalEvidenceHash: originalHash,
    derivedTextHash: `sha256:${digest(content)}`,
    recipe: { id: 'closure-research-evidence-read', version: 1 },
    ...(transcriptRevisions.length ? { transcriptRevisions } : {}),
    ...(frameEvidence?.length ? { frameEvidence } : {}),
    artifactPaths: [...new Set(artifacts)],
    requested: range,
    covered,
    uncovered:
      range.kind === 'transcript-cues' && !truncated
        ? []
        : [{ range, reason: limitations.join(' ') }],
    modalities: range.kind !== 'media-frames' && content ? ['subtitles'] : [],
    limitations,
  };
  return {
    raw,
    decoded: content,
    content,
    evidence,
    truncated: truncated || range.kind !== 'transcript-cues',
  };
}
