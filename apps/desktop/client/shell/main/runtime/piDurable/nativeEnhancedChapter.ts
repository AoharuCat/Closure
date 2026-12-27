import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import * as yaml from 'yaml';
import type {
  Json,
  PiNativeEnhancedGoalRunInput,
  PiNativeOperationRef,
  SourceRef,
} from '@closure/shared-contracts';
import { stripChapterFrontmatter } from '@closure/shared-contracts';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../fs/sourceObserver';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { readNativeChapterProjectDocumentWithSha } from '@closure/storage-engine/fs/nativeProjectDocument';
import {
  isShardedProjectRecord,
  serializeYamlObjectDeterministic,
} from '@closure/storage-engine/sync/projectCanonShards';
import { readWorldSourceProjection } from '../../db/worldStateRepository';
import { canonicalJsonHash, canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';
import { requireNativeDialoguePort } from '@closure/shell-core/core/nativeDialoguePorts';

type GoalRef = PiNativeEnhancedGoalRunInput['ref'];
const hash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
const refuse = (reason: string): never => {
  throw new Error(`native-enhanced-chapter:${reason}`);
};
function textFile(projectPath: string, relativePath: string) {
  const read = readNativeConsumedFile(path.resolve(projectPath, relativePath), projectPath);
  if (read.bytes === null || !isUtf8(read.bytes)) return refuse('full-text-unavailable');
  return read.bytes.toString('utf8');
}
function readProjectDocumentMaterial(projectPath: string): { text: string; digest: string } {
  let read: ReturnType<typeof readNativeChapterProjectDocumentWithSha>;
  try {
    read = readNativeChapterProjectDocumentWithSha(projectPath);
  } catch {
    return refuse('full-text-unavailable');
  }
  const raw = readNativeConsumedFile(path.resolve(projectPath, 'project.yaml'), projectPath);
  if (raw.bytes === null || !isUtf8(raw.bytes)) return refuse('full-text-unavailable');
  const rawText = raw.bytes.toString('utf8');
  if (raw.source.sha256 === read.sha256) {
    return { text: rawText, digest: read.sha256 };
  }
  let parsedRoot: unknown;
  try {
    parsedRoot = yaml.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    return refuse('material-bytes-changed');
  }
  if (!isShardedProjectRecord(parsedRoot)) {
    return refuse('material-bytes-changed');
  }
  return {
    text: serializeYamlObjectDeterministic(read.doc).yaml,
    digest: read.sha256,
  };
}

/** Called only after the host has qualified this original operation and chapter checkpoint. */
export async function prepareNativeEnhancedChapter(input: {
  operation: PiNativeOperationRef;
  goalKey: string;
  family: 'write' | 'revise';
  chapterId: string;
  runId: string;
}): Promise<{ ref: GoalRef; materials: { source: SourceRef; text: string }[] }> {
  const ref = { operation: { ...input.operation }, goalKey: input.goalKey };
  const checkpoint = await requireNativeDialoguePort('readNativeChapterCheckpoint')({
    projectPath: input.operation.projectPath,
    parentSessionId: chapterGoalLocator(input.goalKey).sessionId,
    expectedRunId: input.runId,
    forCancellation: true,
  });
  const snapshot = checkpoint?.snapshot as
    | { runId?: string; artifacts?: Record<string, unknown> }
    | undefined;
  if (
    !checkpoint ||
    snapshot?.runId !== input.runId ||
    hash(checkpoint.operation) !== hash(input.operation)
  )
    return refuse('checkpoint-mismatch');
  const work = resolveProjectWorkIdentity(input.operation.projectPath);
  if (!work.ok) return refuse(`work-${work.errorKind}`);
  const revisions = await requireNativeDialoguePort('readNativeOperationSourceRevisions')({
    operation: input.operation,
  });
  const basis = JSON.parse(revisions.native_chapter_source_basis) as {
    priorChapters: { chapterId: string; relativePath: string }[];
    world: { state: string };
  };
  const identities = [
    { work: work.identity, domain: 'project-document' as const, sourceId: 'project.yaml' },
    ...basis.priorChapters.map((chapter) => {
      if (chapter.relativePath.replaceAll('\\', '/') !== `chapters/${chapter.chapterId}.md`)
        return refuse('chapter-source-path-unsupported');
      return { work: work.identity, domain: 'chapter-file' as const, sourceId: chapter.chapterId };
    }),
    ...(basis.world.state === 'present'
      ? [
          {
            work: work.identity,
            domain: 'world-projection' as const,
            sourceId: work.identity.registryId,
          },
        ]
      : []),
  ];
  const materials: { source: SourceRef; text: string }[] = [];
  for (const identity of identities) {
    if (
      materials.some(
        (item) =>
          item.source.domain === identity.domain && item.source.sourceId === identity.sourceId,
      )
    )
      continue;
    const observed = await sourceLifecycleReadPort.observeSource({
      projectPath: input.operation.projectPath,
      identity,
    });
    if (!observed.ok) return refuse(`source-${observed.errorKind}`);
    const material = await readNativeEnhancedChapterMaterial({
      ref,
      source: observed.observation.ref,
    });
    materials.push({ source: material.source, text: material.text });
  }
  return { ref, materials };
}

/** The goal key is a durable chapter locator, never a prompt or an authority token. */
export function chapterGoalLocator(goalKey: string): { sessionId: string; runId: string } {
  if (!goalKey.startsWith('chapter:')) return refuse('goal-locator-invalid');
  const value = JSON.parse(goalKey.slice(8)) as { sessionId?: unknown; runId?: unknown };
  if (
    typeof value.sessionId !== 'string' ||
    !value.sessionId ||
    typeof value.runId !== 'string' ||
    !value.runId
  )
    return refuse('goal-locator-invalid');
  return { sessionId: value.sessionId, runId: value.runId };
}

/** SourceRef comes from SourceLifecycle. Native consumed-file witnesses are never converted into refs. */
export async function readNativeEnhancedChapterMaterial(input: {
  ref: GoalRef;
  source: SourceRef;
}): Promise<{ source: SourceRef; text: string; complete: boolean }> {
  const projectPath = input.ref.operation.projectPath;
  const qualify = async () => {
    const result = await sourceLifecycleReadPort.qualifySource({ projectPath, ref: input.source });
    if (result.status !== 'current') return refuse(`material-${result.status}`);
  };
  await qualify();
  let text: string;
  let digest: string;
  switch (input.source.domain) {
    case 'project-document': {
      const material = readProjectDocumentMaterial(projectPath);
      text = material.text;
      digest = material.digest;
      break;
    }
    case 'chapter-file':
      text = textFile(projectPath, `chapters/${input.source.sourceId}.md`);
      digest = createHash('sha256').update(text, 'utf8').digest('hex');
      break;
    case 'world-projection':
      text = canonicalJsonString(
        JSON.parse(JSON.stringify(readWorldSourceProjection(input.source.sourceId))),
      );
      digest = createHash('sha256').update(text, 'utf8').digest('hex');
      break;
    default:
      return refuse('material-domain-unsupported');
  }
  if (
    (input.source.domain === 'project-document' && input.source.contentHash !== digest) ||
    (input.source.domain === 'chapter-file' && input.source.revision !== digest) ||
    (input.source.domain === 'world-projection' && input.source.revision !== digest)
  )
    return refuse('material-bytes-changed');
  await qualify();
  return { source: structuredClone(input.source), text, complete: true };
}

/** A confirmed native occurrence is mandatory. Equal bytes alone never prove publication. */
export async function readNativeEnhancedChapterPublication(
  input: { ref: GoalRef; candidateSha256: string; receipt?: Json },
  deps: { confirmedReceipt?: Json },
): Promise<{ status: 'confirmed'; receipt: Json } | { status: 'unknown' }> {
  if (deps.confirmedReceipt === undefined) return { status: 'unknown' };
  const receipt = deps.confirmedReceipt as { metadata?: Record<string, unknown> };
  const meta = receipt?.metadata;
  const binding = meta?.nativeEnhancedChapter as
    | { ref?: GoalRef; candidateSha256?: string; data?: Record<string, Json> }
    | undefined;
  if (
    meta?.type !== 'workbench-chapter-landed' ||
    meta.applied !== true ||
    !binding?.data ||
    hash(binding.ref) !== hash(input.ref) ||
    binding.candidateSha256 !== input.candidateSha256 ||
    hash(binding.data) !== input.candidateSha256 ||
    (input.receipt !== undefined && hash(input.receipt) !== hash(deps.confirmedReceipt))
  )
    return { status: 'unknown' };
  const { chapterId, runId, relativePath } = meta;
  if (
    typeof chapterId !== 'string' ||
    typeof runId !== 'string' ||
    typeof relativePath !== 'string' ||
    chapterGoalLocator(input.ref.goalKey).runId !== runId ||
    typeof binding.data.title !== 'string' ||
    typeof binding.data.content !== 'string'
  )
    return { status: 'unknown' };
  const actual = readNativeChapterProjectDocumentWithSha(input.ref.operation.projectPath);
  const chapter = (
    actual.doc.novel as
      | {
          chapters?: {
            id: string;
            title?: string;
            sections?: { content_file?: string }[];
            [key: string]: unknown;
          }[];
        }
      | undefined
  )?.chapters?.find((item) => item.id === chapterId);
  const content = textFile(input.ref.operation.projectPath, relativePath);
  if (
    !chapter ||
    chapter.last_run_id !== runId ||
    chapter.title !== binding.data.title ||
    chapter.sections?.[0]?.content_file !== relativePath ||
    stripChapterFrontmatter(content) !== stripChapterFrontmatter(binding.data.content)
  )
    return { status: 'unknown' };
  // Detect changes across the independent metadata/body reads (including v2 canon shards) as well.
  if (
    readNativeChapterProjectDocumentWithSha(input.ref.operation.projectPath).sha256 !==
      actual.sha256 ||
    textFile(input.ref.operation.projectPath, relativePath) !== content
  )
    return { status: 'unknown' };
  return { status: 'confirmed', receipt: structuredClone(deps.confirmedReceipt) };
}
