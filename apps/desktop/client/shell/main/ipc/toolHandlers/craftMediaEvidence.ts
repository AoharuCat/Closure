import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  craftMediaEvidenceSchema,
  craftMediaTeachingSchema,
  type CraftClaim,
  type CraftTeaching,
  type CraftMediaMergeClaim,
  type Material,
} from '@closure/shared-contracts';
import type { WebSnapshotRevision } from '@closure/shared-contracts/contracts/browser-research';
import {
  mediaSourceRevisionSchema,
  materialTranscriptEvidenceSchema,
  transcriptRevisionSchema,
  type MediaObservation,
  type MediaSourceRevision,
  type TranscriptRevision,
  type MaterialTranscriptEvidence,
} from '@closure/shared-contracts/contracts/media-evidence';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { hashSourceFileBytes } from '@closure/shell-core/core/materialPaths';
import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { observeLocalMaterialSource } from '../../runtime/piDurable/globalMaterialLocalOutcome';

export type MediaTeaching = Extract<CraftTeaching, { evidenceKind: 'media' }>;
export type MediaEvidence = MediaTeaching['mediaEvidence'];
export type MediaSource = MediaEvidence['source'];
const digest = (value: string) => (value.startsWith('sha256:') ? value : `sha256:${value}`);
export interface CraftMediaCandidate {
  claim: CraftClaim;
  tags: string[];
  observation: string;
  mediaEvidence: MediaEvidence;
}
/** Supplied by the owning, authorized research call, after actual model consumption. */
export interface CraftMediaDistillInput {
  candidates: readonly CraftMediaCandidate[];
  /** Rechecks the registered source revision and consumption/analysis artifact, across every await. */
  assertCurrent: () => void;
  sourceGuard?: CraftMediaSourceGuard;
}

/** A main-only byte qualification, not model or author authority. */
export interface CraftMediaSourceGuard {
  assertCurrent(): void;
}
const sourceGuards = new WeakMap<
  CraftMediaSourceGuard,
  { materialId: string; root: string; source: string }
>();
const sourceKey = (source: MediaSource) =>
  JSON.stringify([
    source.kind,
    source.sourceId,
    source.revisionId,
    source.originalHash,
    source.derivedHash,
    source.recipe.id,
    source.recipe.version,
  ]);

function videoSourceObservation(source: MediaSourceRevision, material: Material, root: string) {
  if (source.sourcePath !== material.provenance.sourcePath)
    throw new Error('craft-media/original-path-changed');
  const observed = observeLocalMaterialSource(path.resolve(root), source.sourcePath);
  if (observed.kind !== 'file' || observed.sizeBytes !== source.sizeBytes)
    throw new Error('craft-media/original-changed');
  return observed;
}

/** Stream once after the caller's last async artifact write, then recheck identity at synchronous publication. */
export async function captureCraftMediaSourceGuard(
  evidence: MediaEvidence,
  material: Material,
  root: string,
  options: { signal?: AbortSignal } = {},
): Promise<CraftMediaSourceGuard> {
  options.signal?.throwIfAborted();
  const source = assertCraftMediaArtifactsCurrent(evidence, material, root);
  let assertCurrent: () => void;
  if (source) {
    const before = videoSourceObservation(source, material, root),
      expected = JSON.stringify(before);
    const hasher = createHash('sha256');
    let used = 0;
    const file = path.resolve(root, source.sourcePath);
    for await (const chunk of createReadStream(file, { signal: options.signal })) {
      used += chunk.length;
      if (used > source.sizeBytes) throw new Error('craft-media/original-changed');
      hasher.update(chunk);
    }
    options.signal?.throwIfAborted();
    if (
      used !== source.sizeBytes ||
      `sha256:${hasher.digest('hex')}` !== evidence.source.originalHash ||
      JSON.stringify(videoSourceObservation(source, material, root)) !== expected
    )
      throw new Error('craft-media/original-changed');
    assertCurrent = () => {
      options.signal?.throwIfAborted();
      if (JSON.stringify(videoSourceObservation(source, material, root)) !== expected)
        throw new Error('craft-media/original-changed');
    };
  } else {
    assertCurrent = () => {
      options.signal?.throwIfAborted();
      assertCraftMediaArtifactsCurrent(evidence, material, root);
    };
  }
  const guard = Object.freeze({ assertCurrent });
  sourceGuards.set(guard, {
    materialId: material.materialId,
    root: path.resolve(root),
    source: sourceKey(evidence.source),
  });
  guard.assertCurrent();
  return guard;
}

export function mediaTeachingIdFor(materialId: string, evidence: MediaEvidence): string {
  const canonical = craftMediaEvidenceSchema.parse(evidence);
  return `tea-${createHash('sha256')
    .update(JSON.stringify([materialId, canonical.source, canonical.analysis, canonical.anchors]))
    .digest('hex')
    .slice(0, 12)}`;
}

export function mediaTeachingFromNewClaim(
  claim: CraftMediaMergeClaim,
  note: string | null,
): MediaTeaching {
  return craftMediaTeachingSchema.parse({
    teachingId: mediaTeachingIdFor(claim.materialId, claim.mediaEvidence),
    materialId: claim.materialId,
    materialContentHash: claim.materialContentHash,
    author: claim.author,
    rank: 'normal',
    note,
    stale: false,
    evidenceKind: 'media',
    originKind: 'media_analysis',
    observation: claim.observation,
    mediaEvidence: claim.mediaEvidence,
    ...(claim.originTier ? { originTier: claim.originTier } : {}),
  });
}

export function webCraftEvidence(
  snapshot: WebSnapshotRevision,
  analysis: MediaEvidence['analysis'],
  consumedScreenshotPaths: readonly string[],
): MediaEvidence {
  if (!analysis.actualModalities.includes('screenshots') || !consumedScreenshotPaths.length) {
    throw new Error('craft-media/screenshots-not-consumed');
  }
  const anchors = consumedScreenshotPaths.map((artifactPath) => {
    const image = snapshot.screenshots.find((item) => item.path === artifactPath);
    if (!image) throw new Error('craft-media/screenshot-outside-snapshot');
    return {
      kind: 'web_screenshot' as const,
      observationId: snapshot.observationId,
      artifactPath,
      imageHash: digest(image.sha256),
      width: image.width,
      height: image.height,
      ...(image.clip ? { clip: image.clip } : {}),
    };
  });
  return {
    source: {
      kind: 'web_snapshot',
      sourceId: snapshot.sourceId,
      revisionId: snapshot.revisionId,
      originalHash: digest(snapshot.originalEvidenceHash),
      derivedHash: digest(snapshot.derivedTextHash),
      recipe: { id: snapshot.recipe.id, version: String(snapshot.recipe.version) },
    },
    analysis: {
      ...analysis,
      limitations: [...new Set([...analysis.limitations, ...snapshot.limitations])],
    },
    anchors,
  };
}

export function videoCraftEvidence(
  sourceId: string,
  observation: MediaObservation,
  viewRevisionId: string,
  analysis: MediaEvidence['analysis'],
  consumedFrameIds: readonly string[],
  cues: readonly {
    revision: TranscriptRevision;
    cueIds: readonly string[];
    artifactPath: string;
  }[] = [],
): MediaEvidence {
  if (observation.sourceStatus !== 'current') throw new Error('craft-media/source-not-current');
  const anchors: MediaEvidence['anchors'] = consumedFrameIds.map((frameId) => {
    if (!analysis.actualModalities.includes('frames'))
      throw new Error('craft-media/frames-not-consumed');
    const frame = observation.frames.find((item) => item.frameId === frameId);
    if (!frame || frame.sourceRevisionId !== observation.source.revisionId)
      throw new Error('craft-media/frame-outside-revision');
    return {
      kind: 'video_frame',
      frameId,
      sourceRevisionId: frame.sourceRevisionId,
      actualMs: frame.actualMs,
      decodedPtsSeconds: frame.decodedPtsSeconds,
      timestampBasis: frame.timestampBasis,
      artifactPath: frame.imagePath,
      imageHash: frame.imageHash,
      requestedMs: frame.requestedMs,
      width: frame.width,
      height: frame.height,
      ...(frame.crop ? { crop: frame.crop } : {}),
    };
  });
  for (const selection of cues) {
    if (!analysis.actualModalities.includes('subtitles'))
      throw new Error('craft-media/subtitles-not-consumed');
    const ref = observation.transcripts.find(
      (item) => item.transcriptRevisionId === selection.revision.revisionId,
    );
    if (
      !ref ||
      ref.sourceByteHash !== selection.revision.sourceByteHash ||
      ref.transcriptHash !== selection.revision.transcriptHash ||
      ref.rawArtifact !== selection.artifactPath ||
      !selection.cueIds.length
    )
      throw new Error('craft-media/transcript-outside-view');
    const selected = selection.cueIds.map((id) => {
      const cue = selection.revision.cues.find((item) => item.cueId === id);
      if (!cue) throw new Error('craft-media/unknown-cue');
      return cue;
    });
    anchors.push({
      kind: 'subtitle_cues',
      transcriptRevisionId: selection.revision.revisionId,
      sourceByteHash: ref.sourceByteHash,
      transcriptHash: ref.transcriptHash,
      artifactPath: ref.rawArtifact,
      cueIds: [...selection.cueIds],
      startMs: Math.min(...selected.map((item) => item.startMs)),
      endMs: Math.max(...selected.map((item) => item.endMs)),
      calibrated: selection.revision.calibrated,
      offsetMs: selection.revision.offsetMs,
    });
  }
  if (!anchors.length) throw new Error('craft-media/no-consumed-anchor');
  return {
    source: {
      kind: 'video',
      sourceId,
      revisionId: observation.source.revisionId,
      originalHash: observation.source.sourceByteHash,
      derivedHash: viewRevisionId,
      recipe: { id: observation.source.recipe, version: '1' },
    },
    analysis: {
      ...analysis,
      limitations: [...new Set([...analysis.limitations, ...observation.limitations])],
    },
    anchors,
  };
}

const hash = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** Root is the project root (or the existing global material root for a global snapshot). */
export function assertCraftMediaEvidenceCurrent(
  evidence: MediaEvidence,
  material: Material,
  root: string,
  sourceGuard?: CraftMediaSourceGuard,
): void {
  const source = assertCraftMediaArtifactsCurrent(evidence, material, root);
  if (sourceGuard) {
    const binding = sourceGuards.get(sourceGuard);
    if (
      !binding ||
      binding.materialId !== material.materialId ||
      binding.root !== path.resolve(root) ||
      binding.source !== sourceKey(evidence.source)
    )
      throw new Error('craft-media/source-guard-mismatch');
    sourceGuard.assertCurrent();
  } else if (source) {
    const before = JSON.stringify(videoSourceObservation(source, material, root));
    if (
      hashSourceFileBytes(path.resolve(root, source.sourcePath)) !== evidence.source.originalHash ||
      JSON.stringify(videoSourceObservation(source, material, root)) !== before
    )
      throw new Error('craft-media/original-changed');
  }
}

function assertCraftMediaArtifactsCurrent(
  evidence: MediaEvidence,
  material: Material,
  root: string,
): MediaSourceRevision | undefined {
  if (material.status !== 'ready' && material.status !== 'low-confidence')
    throw new Error('craft-media/material-not-ready');
  const read = (relative: string) => {
    if (/^(?:[a-zA-Z]:|[\\/])/.test(relative)) throw new Error('craft-media/absolute-artifact');
    const target = path.resolve(root, relative);
    assertWithinProject(root, target);
    return readFileSync(target);
  };
  if (material.sourceByteHash !== evidence.source.originalHash)
    throw new Error('craft-media/original-changed');
  let transcriptRefs: MaterialTranscriptEvidence[] = [];
  let videoSource: MediaSourceRevision | undefined;
  if (evidence.source.kind === 'video') {
    const current = material.quality.mediaEvidence;
    if (
      !current ||
      current.revisionId !== evidence.source.revisionId ||
      current.sourceByteHash !== evidence.source.originalHash ||
      current.viewRevisionId !== evidence.source.derivedHash ||
      evidence.source.recipe.id !== 'closure-local-media-v1' ||
      evidence.source.recipe.version !== '1'
    )
      throw new Error('craft-media/view-changed');
    const source = mediaSourceRevisionSchema.parse(
      JSON.parse(read('materials/' + current.manifestArtifact).toString('utf8')),
    );
    videoSource = source;
    const { revisionId, ...basis } = source;
    const viewBytes = read('materials/' + current.viewArtifact);
    if (
      revisionId !== current.revisionId ||
      hash(Buffer.from(JSON.stringify(basis))) !== current.revisionId ||
      source.materialId !== material.materialId ||
      source.projectId !== material.projectId ||
      source.sourceByteHash !== evidence.source.originalHash ||
      source.recipe !== evidence.source.recipe.id ||
      hash(viewBytes) !== current.viewRevisionId
    ) {
      throw new Error('craft-media/manifest-changed');
    }
    const view = JSON.parse(viewBytes.toString('utf8'));
    if (JSON.stringify(mediaSourceRevisionSchema.parse(view.source)) !== JSON.stringify(source))
      throw new Error('craft-media/view-source-changed');
    transcriptRefs = materialTranscriptEvidenceSchema.array().parse(view.transcripts);
  } else {
    if (
      material.contentHash !== evidence.source.derivedHash ||
      evidence.source.recipe.id !== 'closure-browser-visible-text' ||
      evidence.source.recipe.version !== '1'
    )
      throw new Error('craft-media/web-view-changed');
    const original = read(material.provenance.sourcePath);
    if (hash(original) !== evidence.source.originalHash)
      throw new Error('craft-media/web-evidence-changed');
    const snapshot = JSON.parse(original.toString('utf8')) as WebSnapshotRevision;
    if (snapshot.revisionId !== evidence.source.revisionId)
      throw new Error('craft-media/web-revision-changed');
    for (const anchor of evidence.anchors) {
      if (
        anchor.kind !== 'web_screenshot' ||
        anchor.observationId !== snapshot.observationId ||
        !snapshot.screenshots.some(
          (image) =>
            image.path === anchor.artifactPath && digest(image.sha256) === anchor.imageHash,
        )
      ) {
        throw new Error('craft-media/screenshot-outside-snapshot');
      }
    }
  }
  if (hash(read(evidence.analysis.artifactPath)) !== evidence.analysis.artifactHash)
    throw new Error('craft-media/analysis-changed');
  for (const anchor of evidence.anchors) {
    if (anchor.kind !== 'subtitle_cues') {
      if (hash(read(anchor.artifactPath)) !== anchor.imageHash)
        throw new Error('craft-media/image-changed');
      if (anchor.kind === 'video_frame' && anchor.sourceRevisionId !== evidence.source.revisionId)
        throw new Error('craft-media/frame-revision-changed');
    } else {
      if (
        !transcriptRefs.some(
          (ref) =>
            ref.rawArtifact === anchor.artifactPath &&
            ref.transcriptRevisionId === anchor.transcriptRevisionId &&
            ref.sourceByteHash === anchor.sourceByteHash &&
            ref.transcriptHash === anchor.transcriptHash,
        )
      )
        throw new Error('craft-media/transcript-outside-view');
      const revision = transcriptRevisionSchema.parse(
        JSON.parse(read('materials/' + anchor.artifactPath).toString('utf8')),
      );
      const { revisionId: _revisionId, ...basis } = revision;
      if (
        revision.revisionId !== anchor.transcriptRevisionId ||
        revision.sourceByteHash !== anchor.sourceByteHash ||
        revision.transcriptHash !== anchor.transcriptHash ||
        revision.offsetMs !== anchor.offsetMs ||
        revision.calibrated !== anchor.calibrated ||
        hash(Buffer.from(JSON.stringify(basis))) !== revision.revisionId ||
        hash(Buffer.from(JSON.stringify(revision.cues))) !== revision.transcriptHash
      )
        throw new Error('craft-media/transcript-changed');
      const selected = anchor.cueIds.map((id) => revision.cues.find((item) => item.cueId === id));
      if (
        selected.some((item) => !item) ||
        Math.min(...selected.map((item) => item!.startMs)) !== anchor.startMs ||
        Math.max(...selected.map((item) => item!.endMs)) !== anchor.endMs
      )
        throw new Error('craft-media/cue-changed');
    }
  }
  return videoSource;
}

registerDbRuntimePorts({
  craftMediaEvidence: {
    assertCraftMediaEvidenceCurrent: assertCraftMediaEvidenceCurrent as never,
    captureCraftMediaSourceGuard: captureCraftMediaSourceGuard as never,
  },
});
registerPiDurableHostPorts({
  mediaCraftAnalysis: {
    captureCraftMediaSourceGuard: captureCraftMediaSourceGuard as never,
    videoCraftEvidence: videoCraftEvidence as never,
    webCraftEvidence: webCraftEvidence as never,
  },
});
