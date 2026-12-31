import path from 'node:path';
import type {
  EntityRenamePreviewDto,
  ExecuteEntityRenameIpcResult,
  PiNativeConsumedFileState,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { getLogger } from '@closure/shell-core/logger';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { reportProjectDocumentSaved } from '../fs/sourceObserver';
import { FAILED_NO_EFFECT_DISPOSITION } from '../ipc/toolHandlers/preWriteNoEffect';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterSourceMutationSchema,
  readNativeChapterProjectDocumentWithSha,
  type NativeChapterSourceMutation,
  type NativeChapterSourceTarget,
} from './nativeChapterSourceReceipt';
import {
  captureChapterSourceMutationSnapshot,
  diffChapterSourceMutationSnapshot,
  type ChapterSourceMutationSnapshot,
} from './nativeChapterSourceSnapshot';

const hashFact = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));

interface CapturedChapterFileEntry {
  readonly chapterId: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly source: PiNativeConsumedFileState;
}

export interface EntityRenameSourceSnapshot {
  readonly base: ChapterSourceMutationSnapshot;
  readonly chaptersSha256: string;
  readonly decisionsSha256: string;
  readonly chapters: readonly CapturedChapterFileEntry[];
}

function readNovelSourceHashes(doc: Record<string, unknown>): {
  readonly chaptersSha256: string;
  readonly decisionsSha256: string;
} {
  const novel = doc.novel as { chapters?: unknown; story_decisions?: unknown } | undefined;
  return {
    chaptersSha256: hashFact(Array.isArray(novel?.chapters) ? novel.chapters : []),
    decisionsSha256: hashFact(Array.isArray(novel?.story_decisions) ? novel.story_decisions : []),
  };
}

function enumerateRegisteredChapters(
  projectDir: string,
  doc: Record<string, unknown>,
): CapturedChapterFileEntry[] {
  const novel = doc.novel as { chapters?: unknown } | undefined;
  const entries: CapturedChapterFileEntry[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(novel?.chapters) ? novel.chapters : []) {
    const chapter = raw as { id?: unknown; sections?: unknown };
    if (typeof chapter?.id !== 'string' || !chapter.id || !Array.isArray(chapter.sections)) {
      continue;
    }
    for (const section of chapter.sections as Array<{ content_file?: unknown }>) {
      if (typeof section?.content_file !== 'string' || !section.content_file) continue;
      const absolutePath = path.resolve(projectDir, section.content_file);
      try {
        assertWithinProject(projectDir, absolutePath);
      } catch {
        continue;
      }
      const relativePath = path.relative(projectDir, absolutePath).replace(/\\/g, '/');
      if (seen.has(relativePath)) continue;
      seen.add(relativePath);
      const consumed = readNativeConsumedFile(absolutePath, projectDir);
      if (consumed.bytes === null || consumed.source.sha256 === null) continue;
      entries.push({
        chapterId: chapter.id,
        relativePath,
        absolutePath,
        source: consumed.source,
      });
    }
  }
  return entries;
}

/**
 * Captures before-state across project.yaml, creative fields, project meta,
 * settings/*.md, world state, and registered chapter markdown files so
 * `safe_entity_rename` execute/undo can emit exact native source receipts.
 */
export function captureEntityRenameSourceSnapshot(projectDir: string): EntityRenameSourceSnapshot {
  const base = captureChapterSourceMutationSnapshot(projectDir);
  const { chaptersSha256, decisionsSha256 } = readNovelSourceHashes(base.doc.doc);
  return {
    base,
    chaptersSha256,
    decisionsSha256,
    chapters: enumerateRegisteredChapters(projectDir, base.doc.doc),
  };
}

/**
 * Computes the complete before->after `NativeChapterSourceMutation` for a
 * `safe_entity_rename` execute or undo operation across project.yaml, settings,
 * and registered chapter files.
 */
export function diffEntityRenameSourceSnapshot(
  projectDir: string,
  before: EntityRenameSourceSnapshot,
): {
  readonly mutation: NativeChapterSourceMutation | undefined;
  readonly projectDocChanged: boolean;
} {
  const baseDiff = diffChapterSourceMutationSnapshot(projectDir, before.base);
  const targets: NativeChapterSourceTarget[] = baseDiff.mutation
    ? [...baseDiff.mutation.targets]
    : [];

  const afterDoc = readNativeChapterProjectDocumentWithSha(projectDir);
  const afterNovel = readNovelSourceHashes(afterDoc.doc);
  const chaptersMetaChanged = before.chaptersSha256 !== afterNovel.chaptersSha256;

  let emittedChapterTarget = false;
  let fallbackExistingChapter:
    | {
        readonly entry: CapturedChapterFileEntry;
        readonly afterSource: PiNativeConsumedFileState;
      }
    | undefined;

  for (const entry of before.chapters) {
    const afterConsumed = readNativeConsumedFile(entry.absolutePath, projectDir);
    if (afterConsumed.bytes === null || afterConsumed.source.sha256 === null) continue;
    fallbackExistingChapter ??= { entry, afterSource: afterConsumed.source };
    if (hashFact(entry.source) !== hashFact(afterConsumed.source)) {
      targets.push({
        kind: 'chapter-source',
        chapterId: entry.chapterId,
        relativePath: entry.relativePath,
        before: {
          fileSha256: entry.source.sha256,
          chaptersSha256: before.chaptersSha256,
          decisionsSha256: before.decisionsSha256,
          fileSource: entry.source,
        },
        after: {
          fileSha256: afterConsumed.source.sha256,
          chaptersSha256: afterNovel.chaptersSha256,
          decisionsSha256: afterNovel.decisionsSha256,
          fileSource: afterConsumed.source,
        },
      });
      emittedChapterTarget = true;
    }
  }

  if (chaptersMetaChanged && !emittedChapterTarget && fallbackExistingChapter) {
    const { entry, afterSource } = fallbackExistingChapter;
    targets.push({
      kind: 'chapter-source',
      chapterId: entry.chapterId,
      relativePath: entry.relativePath,
      before: {
        fileSha256: entry.source.sha256,
        chaptersSha256: before.chaptersSha256,
        decisionsSha256: before.decisionsSha256,
        fileSource: entry.source,
      },
      after: {
        fileSha256: afterSource.sha256,
        chaptersSha256: afterNovel.chaptersSha256,
        decisionsSha256: afterNovel.decisionsSha256,
        fileSource: afterSource,
      },
    });
  }

  return {
    mutation:
      targets.length > 0
        ? nativeChapterSourceMutationSchema.parse({ version: 1, targets })
        : undefined,
    projectDocChanged: baseDiff.projectDocChanged,
  };
}

export interface SettledEntityRenameNativeReceipt {
  readonly mutation?: NativeChapterSourceMutation;
  readonly uncertain: boolean;
  readonly metadata: Record<string, unknown>;
}

/**
 * Executes a `safe_entity_rename` write operation (`execute` or `undo`) under
 * native chapter source receipt accounting so follow-up model turns accept
 * renamed chapters/settings/project.yaml without tripping `model-admission-denied`,
 * while external concurrent tampering remains strictly fail-closed.
 */
export async function runEntityRenameWithNativeReceipt<T>(
  projectDir: string,
  run: () => Promise<T>,
): Promise<{ readonly value: T; readonly receipt: SettledEntityRenameNativeReceipt }> {
  const native = await assertNativeChapterSourceCurrent(projectDir);
  const beforeSnapshot = native ? captureEntityRenameSourceSnapshot(projectDir) : undefined;
  let recordedMutation: NativeChapterSourceMutation | undefined;
  let mutationRecordFailed = false;
  let value: T;
  try {
    value = await run();
  } finally {
    if (native && beforeSnapshot) {
      const settle = async () => {
        const diff = diffEntityRenameSourceSnapshot(projectDir, beforeSnapshot);
        if (!diff.mutation) return;
        native.markEffectStarted();
        await native.recordSourceMutation(diff.mutation);
        recordedMutation = diff.mutation;
        if (diff.projectDocChanged) {
          try {
            reportProjectDocumentSaved(projectDir);
          } catch {
            // Best-effort source observer notification.
          }
        }
      };
      try {
        await (isProjectLockHeld(projectDir) ? settle() : withProjectLock(projectDir, settle));
      } catch (err) {
        mutationRecordFailed = true;
        if (recordedMutation === undefined) {
          try {
            native.markEffectStarted();
          } catch {
            // Already marked started.
          }
        }
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err), projectDir },
          'safe_entity_rename: failed to record native source mutation receipt',
        );
      }
    }
  }

  if (mutationRecordFailed) {
    return {
      value,
      receipt: {
        uncertain: true,
        metadata: {
          possiblePartialEffect: true,
          nativeChapterSourceMutationUncertain: true,
        },
      },
    };
  }
  if (native && recordedMutation === undefined) {
    return {
      value,
      receipt: {
        uncertain: false,
        metadata: { ...FAILED_NO_EFFECT_DISPOSITION },
      },
    };
  }
  if (native && recordedMutation !== undefined) {
    return {
      value,
      receipt: {
        mutation: recordedMutation,
        uncertain: false,
        metadata: {
          nativeChapterSourceMutation: recordedMutation,
          nativeLeafDisposition: {
            status: 'confirmed' as const,
            evidence: {
              kind: 'native-chapter-source-mutation' as const,
              version: 1 as const,
              operation: native.operation,
              occurrenceKey: native.occurrenceKey,
              toolId: native.toolId,
              paramsHash: native.paramsHash,
              manifestRevision: native.manifestRevision,
              mutation: recordedMutation,
            },
          },
        },
      },
    };
  }
  return { value, receipt: { uncertain: false, metadata: {} } };
}

/**
 * Formats a `safe_entity_rename` write (`execute` / `undo`) tool response with
 * its settled native source receipt metadata, failing closed when uncertain.
 */
export async function executeEntityRenamePreviewWithReceipt<
  T extends { readonly entity: { readonly oldName: string }; readonly newName: string },
>(input: {
  readonly projectDir: string;
  readonly run: () => Promise<T>;
  readonly formatPreview: (preview: T) => unknown;
}): Promise<{
  readonly title: string;
  readonly output: string;
  readonly metadata: Record<string, unknown>;
}> {
  const native = await assertNativeChapterSourceCurrent(input.projectDir);
  const preview = await input.run();
  const safePreview = input.formatPreview(preview);
  return {
    title: `safe_entity_rename: preview (${preview.entity.oldName} -> ${preview.newName})`,
    output: JSON.stringify(safePreview, null, 2),
    metadata: {
      ok: true,
      action: 'preview',
      preview: safePreview,
      ...(native ? FAILED_NO_EFFECT_DISPOSITION : {}),
    },
  };
}

export async function executeEntityRenameWriteWithReceipt<T>(input: {
  readonly projectDir: string;
  readonly action: 'execute' | 'undo';
  readonly payloadKey: 'executed' | 'undone';
  readonly run: () => Promise<T>;
  readonly formatTitle: (value: T) => string;
  readonly formatPayload: (value: T) => unknown;
  readonly isOk: (value: T) => boolean;
  readonly formatEffectEvidence: (value: T) => Record<string, unknown>;
}): Promise<
  {
    readonly title: string;
    readonly output: string;
    readonly isError?: true;
    readonly metadata: Record<string, unknown>;
  } & Record<string, unknown>
> {
  const { value, receipt } = await runEntityRenameWithNativeReceipt(input.projectDir, input.run);
  return buildEntityRenameWriteResponse({
    title: input.formatTitle(value),
    action: input.action,
    payloadKey: input.payloadKey,
    payload: input.formatPayload(value),
    ok: input.isOk(value),
    receipt,
    effectEvidence: input.formatEffectEvidence(value),
  });
}

export function buildEntityRenameWriteResponse(input: {
  readonly title: string;
  readonly action: 'execute' | 'undo';
  readonly payloadKey: 'executed' | 'undone';
  readonly payload: unknown;
  readonly ok: boolean;
  readonly receipt: SettledEntityRenameNativeReceipt;
  readonly effectEvidence: Record<string, unknown>;
}): {
  readonly title: string;
  readonly output: string;
  readonly isError?: true;
  readonly metadata: Record<string, unknown>;
} & Record<string, unknown> {
  const output = JSON.stringify(input.payload, null, 2);
  if (input.receipt.uncertain) {
    return {
      title: input.title,
      output,
      isError: true,
      metadata: {
        ok: false,
        isError: true,
        action: input.action,
        [input.payloadKey]: input.payload,
        ...input.receipt.metadata,
      },
    };
  }
  return {
    title: input.title,
    output,
    metadata: {
      ok: input.ok,
      action: input.action,
      [input.payloadKey]: input.payload,
      ...input.receipt.metadata,
    },
    ...input.effectEvidence,
  };
}

/** Compact, leak-proof Agent summary for `safe_entity_rename(execute)` (zero raw `project.yaml` / chapter dumps). */
export function summarizeEntityRenameExecuteForAgent(executed: ExecuteEntityRenameIpcResult) {
  const patch = executed.undoPatch;
  const patchChanges: EntityRenamePreviewDto['fileChanges'] =
    patch && Array.isArray(patch.fileChanges) ? patch.fileChanges : [];
  return {
    ok: executed.ok,
    snapshotId: executed.snapshotId,
    changedFiles: executed.changedFiles,
    chapterReplacements: executed.chapterReplacements,
    structuredReplacements: executed.structuredReplacements,
    ...(patch
      ? {
          undoPatch: {
            patchId: patch.patchId,
            label: patch.label,
            snapshotId: patch.snapshotId,
            projectPath: patch.projectPath,
            entityId: patch.entityId,
            oldName: patch.oldName,
            newName: patch.newName,
            createdAt: patch.createdAt,
            fileChanges: patchChanges.map((fc) => ({
              filePath: fc.filePath,
              targetKind: fc.targetKind,
              matchCount: fc.replacementCount,
              beforeHash: fc.beforeHash,
              afterHash: fc.afterHash,
            })),
          },
        }
      : {}),
  };
}
