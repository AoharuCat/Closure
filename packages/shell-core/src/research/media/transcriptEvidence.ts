import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  derivedTranscriptMappingSchema,
  mediaRangeSchema,
  transcriptRevisionSchema,
  type DerivedTranscriptMapping,
  type MaterialTranscriptEvidence,
  type TranscriptRevision,
} from '@closure/shared-contracts/contracts/media-evidence';
import { type SubtitleCue, type SubtitleFormat } from '@closure/shared-contracts';
import { joinSubtitleCues } from '@closure/shared-contracts/server';
import { assertWithinProject } from '../../core/pathGuard';

export function mediaDigest(value: string | Buffer): string {
  return 'sha256:' + createHash('sha256').update(value).digest('hex');
}

export function createTranscriptRevision(input: {
  sourceByteHash: string;
  format: SubtitleFormat;
  cues: readonly SubtitleCue[];
  notes: string[];
  sourceKind?: 'explicit' | 'embedded';
  trackId?: string;
  language?: string;
  offsetMs?: number;
  calibrated?: boolean;
  sourcePath?: string;
}): TranscriptRevision {
  const cues = input.cues.map((cue, index) => ({
    cueId:
      'cue-' +
      mediaDigest(
        JSON.stringify([index, cue.startMs, cue.endMs, cue.text, cue.track ?? null]),
      ).slice(7, 31),
    startMs: cue.startMs,
    endMs: cue.endMs,
    text: cue.text,
    ...(cue.track !== undefined ? { track: cue.track } : {}),
  }));
  const basis = {
    sourceByteHash: input.sourceByteHash,
    transcriptHash: mediaDigest(JSON.stringify(cues)),
    format: input.format,
    sourceKind: input.sourceKind ?? 'explicit',
    ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
    trackId: input.trackId ?? null,
    language: input.language ?? null,
    offsetMs: input.offsetMs ?? 0,
    calibrated: input.calibrated ?? false,
    recipe: 'closure-subtitle-cues-v1' as const,
    cues,
    notes: [...input.notes],
  };
  return transcriptRevisionSchema.parse({
    ...basis,
    revisionId: mediaDigest(JSON.stringify(basis)),
  });
}

/** Only current exact text matches get cue precision. Rewriting never uses character ratios. */
export function mapTranscriptText(
  raw: TranscriptRevision,
  text: string,
  transformed: boolean,
): DerivedTranscriptMapping {
  const mappings: DerivedTranscriptMapping['mappings'] = [];
  const paragraphs = joinSubtitleCues(raw.cues);
  const blocks = /[^\n]+(?:\n(?!\n)[^\n]+)*/g;
  for (const match of text.matchAll(blocks)) {
    if (/^<!--\s*mat-chapter\b/.test(match[0])) continue;
    const quote = match[0];
    const matches = paragraphs.filter((paragraph) => paragraph.text === quote);
    const cueIds =
      matches.length === 1
        ? raw.cues
            .filter((cue) => cue.startMs >= matches[0].startMs && cue.endMs <= matches[0].endMs)
            .map((cue) => cue.cueId)
        : [];
    mappings.push({
      charStart: match.index!,
      charEnd: match.index! + quote.length,
      status: matches.length === 1 ? 'exact' : transformed ? 'approximate' : 'unanchored',
      cueIds: matches.length === 1 ? cueIds : transformed ? raw.cues.map((cue) => cue.cueId) : [],
      scope: matches.length === 1 ? 'span' : transformed ? 'document' : 'none',
    });
  }
  const basis = {
    transcriptRevisionId: raw.revisionId,
    derivedHash: mediaDigest(text),
    recipe: 'closure-subtitle-mapping-v1' as const,
    mappings,
  };
  return derivedTranscriptMappingSchema.parse({
    ...basis,
    revisionId: mediaDigest(JSON.stringify(basis)),
  });
}

export interface TranscriptEvidenceWrite {
  relativePath: string;
  content: string;
}
export type PersistTranscriptEvidence = (write: TranscriptEvidenceWrite) => Promise<void> | void;

export function transcriptArtifactPath(materialId: string, revisionId: string): string {
  if (!/^mat-[0-9a-f]{12}$/.test(materialId) || !/^sha256:[0-9a-f]{64}$/.test(revisionId))
    throw new Error('invalid-transcript-identity');
  return '.derived/.media/' + materialId + '/' + revisionId.slice(7) + '/transcript.json';
}

/** The native global owner must inject an admitted durable writer; never bypass its memory staging. */
export function persistTranscriptArtifact(
  root: string,
  write: TranscriptEvidenceWrite,
  assertCurrent?: () => void,
): void {
  const target = path.resolve(root, write.relativePath);
  assertWithinProject(root, target);
  assertCurrent?.();
  try {
    const existing = readFileSync(target, 'utf8');
    if (existing !== write.content) throw new Error('transcript-artifact-conflict');
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  assertWithinProject(root, target);
  assertCurrent?.();
  atomicWriteFileSync(target, write.content, 'utf8');
}

export async function saveRawTranscript(
  materialId: string,
  raw: TranscriptRevision,
  persist: PersistTranscriptEvidence,
): Promise<MaterialTranscriptEvidence> {
  const rawArtifact = transcriptArtifactPath(materialId, raw.revisionId);
  await persist({ relativePath: rawArtifact, content: JSON.stringify(raw) });
  return {
    transcriptRevisionId: raw.revisionId,
    sourceByteHash: raw.sourceByteHash,
    transcriptHash: raw.transcriptHash,
    rawArtifact,
  };
}

export async function saveTranscriptMapping(
  raw: TranscriptRevision,
  ref: MaterialTranscriptEvidence,
  text: string,
  transformed: boolean,
  persist: PersistTranscriptEvidence,
): Promise<MaterialTranscriptEvidence> {
  const mapping = mapTranscriptText(raw, text, transformed);
  const mappingArtifact =
    path.posix.dirname(ref.rawArtifact) + '/mapping-' + mapping.revisionId.slice(7) + '.json';
  await persist({ relativePath: mappingArtifact, content: JSON.stringify(mapping) });
  return { ...ref, mappingArtifact, derivedHash: mapping.derivedHash };
}

/** Bounded tool/source consumer. Missing evidence is an error, never a fabricated zero-second anchor. */
export function readTranscriptEvidence(
  root: string,
  reference: MaterialTranscriptEvidence,
  options: {
    maxCues: number;
    maxBytes: number;
    range?: { startMs: number; endMs: number };
    cueIds?: readonly string[];
  },
): {
  revision: Omit<TranscriptRevision, 'cues'>;
  cues: TranscriptRevision['cues'];
  truncated: boolean;
  bytesRead: number;
} {
  if (
    !Number.isInteger(options.maxCues) ||
    options.maxCues <= 0 ||
    options.maxCues > 10_000 ||
    !Number.isInteger(options.maxBytes) ||
    options.maxBytes <= 0 ||
    options.maxBytes > 50 * 1024 * 1024
  )
    throw new Error('transcript-read-budget-required');
  if (
    !/^\.derived\/\.media\/mat-[0-9a-f]{12}\/[0-9a-f]{64}\/transcript\.json$/.test(
      reference.rawArtifact,
    )
  )
    throw new Error('invalid-transcript-artifact');
  const target = path.resolve(root, reference.rawArtifact);
  assertWithinProject(root, target);
  const range = options.range ? mediaRangeSchema.parse(options.range) : undefined;
  const fd = openSync(target, 'r');
  let rawBytes: Buffer;
  try {
    if (fstatSync(fd).size > options.maxBytes) throw new Error('transcript-read-byte-limit');
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= options.maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, options.maxBytes + 1 - total));
      const length = readSync(fd, chunk, 0, chunk.length, null);
      if (length === 0) break;
      total += length;
      if (total > options.maxBytes) throw new Error('transcript-read-byte-limit');
      chunks.push(chunk.subarray(0, length));
    }
    rawBytes = Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
  const raw = transcriptRevisionSchema.parse(JSON.parse(rawBytes.toString('utf8')));
  const { revisionId, ...basis } = raw;
  if (
    revisionId !== reference.transcriptRevisionId ||
    raw.sourceByteHash !== reference.sourceByteHash ||
    raw.transcriptHash !== reference.transcriptHash ||
    mediaDigest(JSON.stringify(raw.cues)) !== raw.transcriptHash ||
    mediaDigest(JSON.stringify(basis)) !== revisionId
  )
    throw new Error('transcript-evidence-hash-mismatch');
  const requested = options.cueIds ? new Set(options.cueIds) : undefined;
  const selected = raw.cues.filter(
    (cue) =>
      (!requested || requested.has(cue.cueId)) &&
      (!range ||
        (cue.endMs + raw.offsetMs > range.startMs && cue.startMs + raw.offsetMs < range.endMs)),
  );
  const { cues: _cues, ...revision } = raw;
  return {
    revision,
    cues: selected.slice(0, options.maxCues),
    truncated: selected.length > options.maxCues,
    bytesRead: rawBytes.length,
  };
}
