import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  MIN_PARTIAL_ABORTED_SWIPE_CHARS,
  chapterFrontmatterInner,
  doesEphemeralRevisionNoteApply,
  shouldExcludeChapterFromTrack,
  splitChapterFrontmatter,
  writingRulesConfigSchema,
  type ChapterSwipeRatingScope,
  type ChapterTrackMetadata,
  type EphemeralRevisionNote,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { readProjectDocumentRecordSync } from '@closure/storage-engine/sync/projectShardedReader';
import {
  appendChapterSwipe,
  buildE9ConditionalFeedbackBlock,
  computeSwipeBodySha256,
  countSwipeBodyChars,
  extractE9SceneAndLensContext,
  extractUnsavedDraftTextFromArtifacts,
  isShowcaseSandboxProjectDirLeaf,
  sanitizeChapterIdForSwipeFile,
} from '@closure/storage-engine/fs/chapterSwipesStore';

export {
  buildE9ConditionalFeedbackBlock,
  extractE9SceneAndLensContext,
  extractUnsavedDraftTextFromArtifacts,
};

const ADULT_VAL_RE = /^(?:adult_only|adult|r18|nsfw|18\+|erotica|explicit|mature|restricted)$/i;
const ADULT_RAW_RE =
  /(?:rating_scope|ratingScope|track|audience|rating)\s*:\s*['"]?(?:adult_only|adult|r18|nsfw|18\+|erotica|explicit)['"]?|(?:adult_only|adultOnly|is_adult|r18|nsfw)\s*:\s*true\b/i;

function hasAdultFrontmatterLeaf(raw?: string | null): boolean {
  if (typeof raw !== 'string' || !raw) return false;
  const inner = chapterFrontmatterInner(raw);
  if (inner === null)
    return /^\uFEFF?---[ \t]*\r?\n/.test(raw) && ADULT_RAW_RE.test(raw.slice(0, 4096));
  if (!inner.trim()) return false;
  try {
    const p = YAML.parse(inner) as Record<string, unknown> | null;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
    const boolHit = ['adult_only', 'adultOnly', 'is_adult', 'isAdult', 'r18', 'nsfw'].some(
      (k) => p[k] === true,
    );
    const strHit = ['rating_scope', 'ratingScope', 'track', 'audience', 'rating'].some(
      (k) => typeof p[k] === 'string' && ADULT_VAL_RE.test(p[k] as string),
    );
    const tags = Array.isArray(p.tags)
      ? p.tags
      : typeof p.tags === 'string'
        ? p.tags.split(/[,，\s]+/)
        : [];
    return (
      boolHit || strHit || tags.some((t) => typeof t === 'string' && ADULT_VAL_RE.test(t.trim()))
    );
  } catch {
    return ADULT_RAW_RE.test(inner);
  }
}

export function resolveChapterSwipeRatingScope(
  projectPath: string,
  chapterId: string,
  rawContent?: string | null,
): ChapterSwipeRatingScope {
  if (hasAdultFrontmatterLeaf(rawContent)) return 'adult_only';
  try {
    const doc = readProjectDocumentRecordSync(path.resolve(projectPath), {
      decodeNonUtf8: true,
    }) as {
      novel?: { chapters?: Array<Record<string, unknown>> };
    } | null;
    const ch = doc?.novel?.chapters?.find((c) => c?.id === chapterId);
    if (ch && shouldExcludeChapterFromTrack(ch as unknown as ChapterTrackMetadata, 'all_ages'))
      return 'adult_only';
  } catch {
    /* Best-effort track check */
  }
  return 'general';
}

export interface CaptureChapterRevisionSwipesInput {
  readonly projectPath: string;
  readonly chapterId: string;
  readonly previousRawContent?: string | null;
  readonly nextRawContent: string;
  readonly postSource: 'revised' | 'draw_adopt';
  readonly preLabel?: string;
  readonly postLabel?: string;
  readonly ratingScope?: ChapterSwipeRatingScope;
  readonly isShowcaseSandbox?: boolean;
}

export function captureChapterRevisionSwipesBestEffort(
  input: CaptureChapterRevisionSwipesInput,
): void {
  try {
    if (input.isShowcaseSandbox || isShowcaseSandboxProjectDirLeaf(input.projectPath)) return;
    const nextBody = splitChapterFrontmatter(input.nextRawContent).body;
    if (!nextBody.trim()) return;
    const prevBody =
      typeof input.previousRawContent === 'string'
        ? splitChapterFrontmatter(input.previousRawContent).body
        : '';
    const base = { projectPath: input.projectPath, chapterId: input.chapterId };
    const scopeOf = (raw?: string | null) =>
      input.ratingScope ?? resolveChapterSwipeRatingScope(input.projectPath, input.chapterId, raw);
    if (prevBody.trim() && computeSwipeBodySha256(prevBody) !== computeSwipeBodySha256(nextBody))
      appendChapterSwipe({
        ...base,
        rawOrBodyMarkdown: prevBody,
        source: 'pre_revision',
        label: input.preLabel ?? '改稿前原稿',
        ratingScope: scopeOf(input.previousRawContent),
        activate: false,
      });
    appendChapterSwipe({
      ...base,
      rawOrBodyMarkdown: nextBody,
      source: input.postSource,
      label: input.postLabel ?? (input.postSource === 'draw_adopt' ? '抽卡采纳稿' : '改稿新稿'),
      ratingScope: scopeOf(input.nextRawContent),
      activate: true,
    });
  } catch {
    /* Best-effort swipe capture */
  }
}

export function captureAbortedPartialSwipeBestEffort(input: {
  readonly projectPath: string;
  readonly chapterId?: string | null;
  readonly partialMarkdown?: string | null;
  readonly artifacts?: Record<string, unknown> | null;
  readonly label?: string;
  readonly ratingScope?: ChapterSwipeRatingScope;
  readonly isShowcaseSandbox?: boolean;
}): boolean {
  try {
    if (input.isShowcaseSandbox || isShowcaseSandboxProjectDirLeaf(input.projectPath)) return false;
    const briefId = (input.artifacts?.chapter_brief_input as { chapterId?: unknown } | undefined)
      ?.chapterId;
    const rawId = input.chapterId?.trim() || (typeof briefId === 'string' ? briefId.trim() : '');
    const candidate =
      (input.partialMarkdown?.trim() ? input.partialMarkdown : null) ??
      extractUnsavedDraftTextFromArtifacts(input.artifacts);
    if (!rawId || !candidate) return false;
    const safeId = sanitizeChapterIdForSwipeFile(rawId);
    const body = splitChapterFrontmatter(candidate).body;
    if (countSwipeBodyChars(body) < MIN_PARTIAL_ABORTED_SWIPE_CHARS) return false;
    const base = { projectPath: input.projectPath, chapterId: safeId };
    const scopeOf = (raw: string) =>
      input.ratingScope ?? resolveChapterSwipeRatingScope(input.projectPath, safeId, raw);
    const diskPath = path.join(path.resolve(input.projectPath), 'chapters', `${safeId}.md`);
    if (existsSync(diskPath)) {
      const diskRaw = decodeFileToUtf8(readFileSync(diskPath));
      const diskBody = splitChapterFrontmatter(diskRaw).body;
      if (diskBody.trim())
        appendChapterSwipe({
          ...base,
          rawOrBodyMarkdown: diskBody,
          source: 'pre_revision',
          label: '当前磁盘原稿',
          ratingScope: scopeOf(diskRaw),
          activate: true,
        });
    }
    appendChapterSwipe({
      ...base,
      rawOrBodyMarkdown: body,
      source: 'partial_aborted',
      label: input.label ?? '中止保留半稿',
      ratingScope: scopeOf(candidate),
      activate: false,
    });
    return true;
  } catch {
    return false;
  }
}
export async function consumeEphemeralRevisionNoteForChapter(
  projectPath: string,
  chapterId: string,
): Promise<EphemeralRevisionNote | null> {
  const { isProjectLockHeld, withProjectLock } = await import(
    '@closure/storage-engine/fs/projectWriteLock'
  );
  const { isShowcaseSandboxTarget } = await import(
    '@closure/shell-core/core/showcaseExecutionPolicy'
  );
  const run = async (): Promise<EphemeralRevisionNote | null> => {
    const rulesPath = path.resolve(projectPath, 'settings', 'writing-rules.json');
    if (!existsSync(rulesPath)) return null;
    let rawObj: Record<string, unknown>;
    try {
      const p = JSON.parse(decodeFileToUtf8(readFileSync(rulesPath)));
      if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
      rawObj = p as Record<string, unknown>;
    } catch {
      return null;
    }
    const v = writingRulesConfigSchema.safeParse(rawObj);
    const note = v.success ? v.data.ephemeralRevisionNote : undefined;
    if (!doesEphemeralRevisionNoteApply(note, chapterId)) return null;
    if (isShowcaseSandboxTarget({ projectPath }) || isShowcaseSandboxProjectDirLeaf(projectPath))
      return note!;
    const { ephemeralRevisionNote: _removed, ...rest } = rawObj;
    await import('./projectWatcher')
      .then((m) => m.registerSelfWrite(rulesPath))
      .catch(() => undefined);
    const out = `${JSON.stringify({ ...rest, updatedAt: new Date().toISOString() }, null, 2)}\n`;
    atomicWriteFileSync(rulesPath, out, 'utf8');
    return note!;
  };
  return isProjectLockHeld(projectPath) ? run() : withProjectLock(projectPath, run);
}
