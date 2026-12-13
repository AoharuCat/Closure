import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_MAX_CHAPTER_SWIPES,
  WORKSPACE_DIRECTORY_NAME,
  chapterSwipesSnapshotSchema,
  doesEphemeralRevisionNoteApply,
  formatConditionalFeedbackPromptBlock,
  matchConditionalFeedbackRules,
  splitChapterFrontmatter,
  type BookScreenwritingConstitution,
  type ChapterSceneExecutionContract,
  type ChapterSwipeEntry,
  type ChapterSwipeRatingScope,
  type ChapterSwipeSource,
  type ChapterSwipesSnapshot,
  type RevisionScope,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';

export const CHAPTER_SWIPES_SUBDIR = 'chapter-swipes' as const;
const MAX_CHAPTER_ID_LEN = 128;
const INVALID_CHAPTER_ID_RE = /[\\/]|\.\.|[:*?"<>|\x00-\x1f\x7f]|[. ]$/;

export function sanitizeChapterIdForSwipeFile(chapterId: string): string {
  const trimmed = String(chapterId ?? '').trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed.length > MAX_CHAPTER_ID_LEN ||
    INVALID_CHAPTER_ID_RE.test(trimmed)
  )
    throw new Error(`chapter-swipes: invalid-chapter-id "${chapterId}"`);
  return trimmed;
}

export function getChapterSwipesRelativePath(chapterId: string): string {
  return `${WORKSPACE_DIRECTORY_NAME}/${CHAPTER_SWIPES_SUBDIR}/${sanitizeChapterIdForSwipeFile(chapterId)}.json`;
}
export function getExistingChapterSwipesRelativePath(projectPath: string, chapterId: string) {
  try {
    const rel = getChapterSwipesRelativePath(chapterId);
    return existsSync(path.join(path.resolve(projectPath), rel)) ? rel : null;
  } catch {
    return null;
  }
}
function resolveRealPathWithAncestors(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (existsSync(abs)) return realpathSync.native(abs);
  const parts: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return abs;
    parts.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(realpathSync.native(cursor), ...parts);
}
export function resolveChapterSwipesFilePath(projectPath: string, chapterId: string): string {
  const safeId = sanitizeChapterIdForSwipeFile(chapterId);
  const swipesDir = path.join(
    path.resolve(projectPath),
    WORKSPACE_DIRECTORY_NAME,
    CHAPTER_SWIPES_SUBDIR,
  );
  const filePath = path.join(swipesDir, `${safeId}.json`);
  const rel = path.relative(
    resolveRealPathWithAncestors(swipesDir),
    resolveRealPathWithAncestors(filePath),
  );
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel))
    throw new Error(`chapter-swipes: path-escape-rejected "${chapterId}"`);
  if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink())
    throw new Error(`chapter-swipes: symlink-rejected "${chapterId}"`);
  return filePath;
}

/** Leaf-safe 00000 sandbox guard without importing main/db or main/ipc (zero circular deps). */
export function isShowcaseSandboxProjectDirLeaf(projectPath: string): boolean {
  const normalized = path.resolve(projectPath).replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('/showcase-sandbox/magical-girl-rice-shower')) return true;
  if (path.basename(normalized) === '00000') return true;
  const projectYaml = path.join(path.resolve(projectPath), 'project.yaml');
  if (existsSync(projectYaml)) {
    try {
      const head = readFileSync(projectYaml, 'utf8').slice(0, 1024);
      if (/^\s*(?:id|project_id)\s*:\s*['"]?00000['"]?\s*$/m.test(head)) return true;
      if (/^\s*is_showcase_sandbox\s*:\s*true\s*$/m.test(head)) return true;
    } catch {}
  }
  return false;
}
export function computeSwipeBodySha256(bodyMarkdown: string): string {
  return createHash('sha256').update(bodyMarkdown.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}
export function countSwipeBodyChars(bodyMarkdown: string): number {
  return bodyMarkdown.replace(/\s+/g, '').length;
}
const emptySnapshot = (chapterId: string, maxSwipes = DEFAULT_MAX_CHAPTER_SWIPES) =>
  ({ chapterId, activeSwipeId: null, maxSwipes, swipes: [] }) satisfies ChapterSwipesSnapshot;
function normalizeSwipesSnapshot(raw: ChapterSwipesSnapshot): ChapterSwipesSnapshot {
  const swipes = raw.swipes.map((entry, idx) => ({ ...entry, index: idx + 1 }));
  const activeExists =
    raw.activeSwipeId !== null && swipes.some((e) => e.swipeId === raw.activeSwipeId);
  const activeSwipeId = activeExists
    ? raw.activeSwipeId
    : (swipes[swipes.length - 1]?.swipeId ?? null);
  return { chapterId: raw.chapterId, activeSwipeId, maxSwipes: raw.maxSwipes, swipes };
}
function readStoredSnapshotRaw(projectPath: string, chapterId: string, isShowcase?: boolean) {
  const safeId = sanitizeChapterIdForSwipeFile(chapterId);
  if (isShowcase || isShowcaseSandboxProjectDirLeaf(projectPath)) return emptySnapshot(safeId);
  const filePath = resolveChapterSwipesFilePath(projectPath, safeId);
  if (!existsSync(filePath)) return emptySnapshot(safeId);
  try {
    const parsed = chapterSwipesSnapshotSchema.safeParse(
      JSON.parse(decodeFileToUtf8(readFileSync(filePath))),
    );
    return parsed.success ? normalizeSwipesSnapshot(parsed.data) : emptySnapshot(safeId);
  } catch {
    return emptySnapshot(safeId);
  }
}
export function readChapterSwipes(
  projectPath: string,
  chapterId: string,
  options: { readonly allowAdult?: boolean; readonly isShowcaseSandbox?: boolean } = {},
): ChapterSwipesSnapshot {
  const safeId = sanitizeChapterIdForSwipeFile(chapterId);
  const raw = readStoredSnapshotRaw(projectPath, safeId, options.isShowcaseSandbox);
  if (options.allowAdult === true) return raw;
  const swipes = raw.swipes
    .filter((e) => e.ratingScope !== 'adult_only')
    .map((e, i) => ({ ...e, index: i + 1 }));
  const activeVisible =
    raw.activeSwipeId !== null && swipes.some((e) => e.swipeId === raw.activeSwipeId);
  return {
    chapterId: safeId,
    activeSwipeId: activeVisible ? raw.activeSwipeId : null,
    maxSwipes: raw.maxSwipes,
    swipes,
  };
}
export function findStoredChapterSwipe(
  projectPath: string,
  chapterId: string,
  swipeId: string,
  opts: { readonly isShowcaseSandbox?: boolean } = {},
): ChapterSwipeEntry | undefined {
  return readStoredSnapshotRaw(projectPath, chapterId, opts.isShowcaseSandbox).swipes.find(
    (entry) => entry.swipeId === swipeId,
  );
}
function writeSnapshotAtomic(projectPath: string, chapterId: string, snap: ChapterSwipesSnapshot) {
  const filePath = resolveChapterSwipesFilePath(projectPath, chapterId);
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(filePath, `${JSON.stringify(snap, null, 2)}\n`, 'utf8');
}

export interface AppendChapterSwipeInput {
  readonly projectPath: string;
  readonly chapterId: string;
  readonly rawOrBodyMarkdown: string;
  readonly source: ChapterSwipeSource;
  readonly label?: string;
  readonly ratingScope: ChapterSwipeRatingScope;
  readonly activate?: boolean;
  readonly maxSwipes?: number;
  readonly isShowcaseSandbox?: boolean;
  readonly nowIso?: string;
}

export function appendChapterSwipe(input: AppendChapterSwipeInput): ChapterSwipesSnapshot | null {
  const safeId = sanitizeChapterIdForSwipeFile(input.chapterId);
  if (input.isShowcaseSandbox || isShowcaseSandboxProjectDirLeaf(input.projectPath)) return null;

  const bodyMarkdown = splitChapterFrontmatter(input.rawOrBodyMarkdown).body;
  if (!bodyMarkdown.trim()) return readStoredSnapshotRaw(input.projectPath, safeId, false);
  const maxSwipes = Math.max(2, Math.min(32, input.maxSwipes ?? DEFAULT_MAX_CHAPTER_SWIPES));
  const current = readStoredSnapshotRaw(input.projectPath, safeId, false);
  const sha256 = computeSwipeBodySha256(bodyMarkdown);
  const activate = input.activate !== false;
  const existingIdx = current.swipes.findIndex((entry) => entry.sha256 === sha256);
  if (existingIdx !== -1) {
    const existing = current.swipes[existingIdx]!;
    const scope: ChapterSwipeRatingScope =
      existing.ratingScope === 'adult_only' || input.ratingScope === 'adult_only'
        ? 'adult_only'
        : 'general';
    const activeSwipeId = activate ? existing.swipeId : current.activeSwipeId;
    if (activeSwipeId === current.activeSwipeId && scope === existing.ratingScope) return current;
    const swipes = current.swipes.map((e, i) =>
      i === existingIdx ? { ...e, ratingScope: scope } : e,
    );
    const next = normalizeSwipesSnapshot({ chapterId: safeId, activeSwipeId, maxSwipes, swipes });
    writeSnapshotAtomic(input.projectPath, safeId, next);
    return next;
  }
  const newEntry: ChapterSwipeEntry = {
    swipeId: `swipe_${randomUUID().slice(0, 12)}`,
    index: current.swipes.length + 1,
    source: input.source,
    ...(input.label?.trim() ? { label: input.label.trim().slice(0, 120) } : {}),
    createdAtIso: input.nowIso ?? new Date().toISOString(),
    charCount: countSwipeBodyChars(bodyMarkdown),
    sha256,
    bodyMarkdown,
    ratingScope: input.ratingScope,
  };
  const swipes = [...current.swipes, newEntry];
  const activeSwipeId = activate ? newEntry.swipeId : (current.activeSwipeId ?? newEntry.swipeId);
  while (swipes.length > maxSwipes) {
    const evictIdx = swipes.findIndex((entry) => entry.swipeId !== activeSwipeId);
    swipes.splice(evictIdx >= 0 ? evictIdx : 0, 1);
  }
  const next = normalizeSwipesSnapshot({ chapterId: safeId, activeSwipeId, maxSwipes, swipes });
  writeSnapshotAtomic(input.projectPath, safeId, next);
  return next;
}
export function setActiveChapterSwipe(input: {
  readonly projectPath: string;
  readonly chapterId: string;
  readonly swipeId: string;
  readonly isShowcaseSandbox?: boolean;
}): ChapterSwipesSnapshot | null {
  const safeId = sanitizeChapterIdForSwipeFile(input.chapterId);
  if (input.isShowcaseSandbox || isShowcaseSandboxProjectDirLeaf(input.projectPath)) return null;
  const current = readStoredSnapshotRaw(input.projectPath, safeId, false);
  if (!current.swipes.some((entry) => entry.swipeId === input.swipeId)) return null;
  const next = normalizeSwipesSnapshot({ ...current, activeSwipeId: input.swipeId });
  writeSnapshotAtomic(input.projectPath, safeId, next);
  return next;
}

export function deleteSwipesForChapter(
  projectPath: string,
  chapterId: string,
  options: { readonly isShowcaseSandbox?: boolean } = {},
): boolean {
  const safeId = sanitizeChapterIdForSwipeFile(chapterId);
  if (options.isShowcaseSandbox || isShowcaseSandboxProjectDirLeaf(projectPath)) return false;
  const filePath = resolveChapterSwipesFilePath(projectPath, safeId);
  if (!existsSync(filePath)) return false;
  rmSync(filePath, { force: true });
  return true;
}
export function extractUnsavedDraftTextFromArtifacts(
  artifacts: Record<string, unknown> | null | undefined,
): string | null {
  if (!artifacts || typeof artifacts !== 'object') return null;
  for (const key of ['draft.polished', 'draft.revised', 'draft.initial', 'draft']) {
    const val = artifacts[key];
    if (typeof val === 'string' && val.trim().length > 0) return val;
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      for (const f of ['text', 'content', 'markdown'])
        if (typeof rec[f] === 'string' && (rec[f] as string).trim()) return rec[f] as string;
    }
  }
  return null;
}
const RESHAPE_GUIDANCE =
  '### 改稿档位：受护栏整章重塑（whole_chapter_reshape）\n允许整体重构段落节奏与叙事推进，但严禁突破事实、时间线、角色认知边界与内容分级红线。';
export function extractE9SceneAndLensContext(
  contract?: ChapterSceneExecutionContract | null,
  constitution?: BookScreenwritingConstitution | null,
  sceneGraph?: unknown,
  matchedChapter?: Record<string, unknown> | null,
): { sceneTags: string[]; philosophyLenses: string[] } {
  const tags = new Set<string>();
  const lenses = new Set<string>();
  const push = (set: Set<string>, v: unknown): void => {
    if (typeof v === 'string' && v.trim()) set.add(v.trim());
    else if (Array.isArray(v)) for (const x of v) push(set, x);
  };
  push(lenses, contract?.effectivePhilosophyLens?.effectiveArchetypes);
  push(lenses, constitution?.effectivePhilosophyLens?.effectiveArchetypes);
  push(tags, [matchedChapter?.tags, matchedChapter?.sceneTags, matchedChapter?.scene_tags]);
  const sceneIds = new Set<string>();
  for (const sc of contract?.scenes ?? []) {
    sceneIds.add(sc.sceneId);
    push(tags, [sc.location_refs, sc.role, sc.pacingRole, sc.outcomeType]);
    push(lenses, sc.craftBlueprint?.activePhilosophyLens);
  }
  const nodes = (sceneGraph as { nodes?: Array<Record<string, unknown>> } | null)?.nodes;
  if (Array.isArray(nodes)) {
    const picked = sceneIds.size ? nodes.filter((n) => sceneIds.has(String(n?.id ?? ''))) : nodes;
    for (const n of picked) push(tags, [n?.tags, n?.sceneTags, n?.mood]);
  }
  return { sceneTags: [...tags], philosophyLenses: [...lenses] };
}
export function buildE9ConditionalFeedbackBlock(input: {
  readonly writingRules: WritingRulesConfig | null | undefined;
  readonly allowAdult: boolean;
  readonly chapterId: string;
  readonly revisionScope: RevisionScope;
  readonly baseConstitutionMarkdown: string;
  readonly chapterKind?: string | null;
  readonly characterIds?: readonly string[];
  readonly sceneTags?: readonly string[];
  readonly philosophyLenses?: readonly string[];
}) {
  const matchedRules = matchConditionalFeedbackRules(input.writingRules?.conditionalFeedbackRules, {
    ...input,
    applyTo: 'review',
  });
  const note = input.writingRules?.ephemeralRevisionNote;
  const hasApplicableEphemeralNote = doesEphemeralRevisionNoteApply(note, input.chapterId);
  const conditionalFeedbackBlock = formatConditionalFeedbackPromptBlock({
    matchedRules,
    ephemeralNote: hasApplicableEphemeralNote ? note : undefined,
    chapterId: input.chapterId,
    includeEphemeralNote: true,
  });
  const bookConstitutionMarkdown = [
    input.baseConstitutionMarkdown,
    conditionalFeedbackBlock,
    input.revisionScope === 'whole_chapter_reshape' ? RESHAPE_GUIDANCE : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return { bookConstitutionMarkdown, conditionalFeedbackBlock, hasApplicableEphemeralNote };
}
