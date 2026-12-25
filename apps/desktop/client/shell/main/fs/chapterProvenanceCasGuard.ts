import { createHash } from 'node:crypto';
import { mergeTextCharLevelThreeWay } from '@closure/native-core';
import {
  parseChapterAuthorProvenance,
  type CharThreeWayMergeResult,
} from '@closure/shared-contracts';

export type ChapterCommitMode =
  'draft_autosave' | 'agent_write' | 'chain_accept' | 'swipe_switch' | 'audit_rescue' | 'lint_fix';

/** Automated write modes blocked when a chapter carries `author_provenance: human_locked`. */
export const AI_WRITE_COMMIT_MODES = [
  'agent_write',
  'chain_accept',
  'audit_rescue',
  'lint_fix',
] as const satisfies readonly ChapterCommitMode[];

const AI_WRITE_MODE_SET: ReadonlySet<ChapterCommitMode> = new Set(AI_WRITE_COMMIT_MODES);

export class ChapterHumanLockedError extends Error {
  readonly code = 'chapter-human-locked' as const;
  readonly provenance = 'human_locked' as const;

  constructor(
    readonly chapterId: string,
    readonly mode: ChapterCommitMode,
  ) {
    super(
      `chapter-human-locked: 章节 ${chapterId} 已标记为人工锁定（author_provenance: human_locked），拒绝 ${mode} 自动覆写。`,
    );
    this.name = 'ChapterHumanLockedError';
  }
}

export class ChapterCasConflictError extends Error {
  readonly code = 'chapter-cas-conflict' as const;
  readonly chapterId: string;
  readonly expectedContentHash: string;
  readonly actualContentHash: string;
  readonly mergePreview?: CharThreeWayMergeResult;

  constructor(input: {
    readonly chapterId: string;
    readonly expectedContentHash: string;
    readonly actualContentHash: string;
    readonly mergePreview?: CharThreeWayMergeResult;
  }) {
    super(
      `chapter-cas-conflict: 章节 ${input.chapterId} 磁盘内容已变更（expected=${input.expectedContentHash}, actual=${input.actualContentHash}）。`,
    );
    this.name = 'ChapterCasConflictError';
    this.chapterId = input.chapterId;
    this.expectedContentHash = input.expectedContentHash;
    this.actualContentHash = input.actualContentHash;
    if (input.mergePreview) {
      this.mergePreview = input.mergePreview;
    }
  }
}

/** Deterministic UTF-8 SHA-256 content hash (`sha256:<64hex>`). */
export function computeChapterContentHash(content: string | null | undefined): string {
  const digest = createHash('sha256')
    .update(content ?? '', 'utf8')
    .digest('hex');
  return `sha256:${digest}`;
}

/**
 * Enforce `author_provenance: human_locked` protection against automated write modes.
 * Human editing paths (`draft_autosave`, `swipe_switch`) remain writable unless explicitly blocked upstream.
 */
export function assertChapterProvenanceWritable(input: {
  readonly chapterId: string;
  readonly mode: ChapterCommitMode;
  readonly existingContent: string | null | undefined;
  readonly allowLockedOverride?: boolean;
}): void {
  if (input.allowLockedOverride === true) return;
  if (!AI_WRITE_MODE_SET.has(input.mode)) return;
  if (!input.existingContent) return;
  if (parseChapterAuthorProvenance(input.existingContent) === 'human_locked') {
    throw new ChapterHumanLockedError(input.chapterId, input.mode);
  }
}

/**
 * Verify optimistic CAS hash against disk content before writing.
 * When `casBaseContent` is supplied on mismatch, attaches a char-level 3-way merge preview.
 */
export function assertChapterCasMatch(input: {
  readonly chapterId: string;
  readonly existingContent: string | null | undefined;
  readonly incomingContent: string;
  readonly expectedContentHash?: string | null;
  readonly casBaseContent?: string | null;
}): { readonly actualContentHash: string } {
  const existing = input.existingContent ?? '';
  const actualContentHash = computeChapterContentHash(existing);
  const expected =
    typeof input.expectedContentHash === 'string' ? input.expectedContentHash.trim() : '';
  if (!expected) {
    return { actualContentHash };
  }
  if (expected.toLowerCase() !== actualContentHash) {
    const mergePreview =
      typeof input.casBaseContent === 'string'
        ? mergeTextCharLevelThreeWay(input.casBaseContent, existing, input.incomingContent)
        : undefined;
    throw new ChapterCasConflictError({
      chapterId: input.chapterId,
      expectedContentHash: expected,
      actualContentHash,
      ...(mergePreview ? { mergePreview } : {}),
    });
  }
  return { actualContentHash };
}

/** Combined provenance lock + CAS pre-write gate (invoked strictly after dual-track & 00000 gates). */
export function assertChapterProvenanceAndCas(input: {
  readonly chapterId: string;
  readonly mode: ChapterCommitMode;
  readonly existingContent: string | null | undefined;
  readonly incomingContent: string;
  readonly allowLockedOverride?: boolean;
  readonly expectedContentHash?: string | null;
  readonly casBaseContent?: string | null;
}): { readonly actualContentHash: string } {
  assertChapterProvenanceWritable({
    chapterId: input.chapterId,
    mode: input.mode,
    existingContent: input.existingContent,
    allowLockedOverride: input.allowLockedOverride,
  });
  return assertChapterCasMatch({
    chapterId: input.chapterId,
    existingContent: input.existingContent,
    incomingContent: input.incomingContent,
    expectedContentHash: input.expectedContentHash,
    casBaseContent: input.casBaseContent,
  });
}
