import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  preserveChapterFrontmatter,
  resolveEffectiveRatingTrack,
  shouldExcludeChapterFromTrack,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  captureChapterRevisionSwipesBestEffort,
  resolveChapterSwipeRatingScope,
} from './chapterSwipeCaptureHelper';
import { isShowcaseSandboxProjectDirLeaf } from '@closure/storage-engine/fs/chapterSwipesStore';
import {
  assertChapterProvenanceAndCas,
  computeChapterContentHash,
  type ChapterCommitMode,
} from '@closure/storage-engine/fs/chapterProvenanceCasGuard';
export {
  AI_WRITE_COMMIT_MODES,
  ChapterCasConflictError,
  ChapterHumanLockedError,
  computeChapterContentHash,
  type ChapterCommitMode,
} from '@closure/storage-engine/fs/chapterProvenanceCasGuard';
type Priority = 'draft' | 'finalized';

export class ChapterTrackWriteDeniedError extends Error {
  readonly code = 'dual-track-adult-write-denied' as const;
  constructor(
    readonly chapterId: string,
    readonly reason: string,
  ) {
    super(`dual-track-adult-write-denied: 章节 ${chapterId} 全龄/公开轨道禁写（${reason}）。`);
    this.name = 'ChapterTrackWriteDeniedError';
  }
}

export interface ChapterPostWriteDeps {
  publishDerivedSourceFile?: (
    dir: string,
    file: string,
    content: string,
    opts?: { priority?: Priority },
  ) => Promise<void>;
  scheduleSdkNwmRefresh?: (i: {
    projectPath: string;
    reason: string;
    priority?: Priority;
  }) => void | Promise<void>;
  notifyUiEvent?: (
    e:
      | { type: 'chapter:changed'; projectPath: string; chapterId: string }
      | { type: 'file:changed'; projectPath: string; path: string },
  ) => void;
  onChapterWritten?: (projectPath: string, chapterId: string) => void;
}

export interface AssertChapterWritableOnTrackInput {
  projectPath: string;
  chapterId: string;
  relativePath?: string;
  absPath?: string;
  existingContent?: string | null;
  incomingContent?: string | null;
  readContext?: unknown;
  projectDoc?: Record<string, unknown> | null;
  checkInlineAdultContent?: boolean;
  allowAdultOverride?: boolean;
}

export interface EmitChapterDiskWrittenEffectsInput {
  projectPath: string;
  chapterId: string;
  relativePath?: string;
  absPath?: string;
  writtenContent: string;
  mode: ChapterCommitMode;
  reason: string;
  priority?: Priority;
  syncProjectMeta?: boolean;
  syncExplicitTitle?: boolean;
  markStale?: boolean;
  publishDerived?: boolean;
  scheduleSdkNwm?: boolean;
  emitEvents?: boolean;
  registerSelfWritePaths?: readonly string[];
  afterMetaAndStaleSynced?: () => Promise<void>;
  deps?: ChapterPostWriteDeps;
}

export interface CommitChapterWriteUnlockedInput
  extends Omit<EmitChapterDiskWrittenEffectsInput, 'writtenContent'>,
    AssertChapterWritableOnTrackInput {
  incomingContent: string;
  skipTrackCheck?: boolean;
  preserveFrontmatter?: boolean;
  expectedContentHash?: string | null;
  casBaseContent?: string | null;
  allowLockedOverride?: boolean;
  snapshotLocalHistory?: boolean;
  captureSwipes?: boolean;
  swipePostSource?: 'revised' | 'draw_adopt';
  swipePostLabel?: string;
  deferPostWriteEffects?: boolean;
  beforeDiskWrite?: () => void | Promise<void>;
  snapshotToLocalHistoryFn?: (dir: string, file: string, next?: string) => void;
  registerSelfWriteFn?: (filePath: string) => void;
}

const ADULT_FM = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const ADULT_PATH_RE = /(?:^|\/)(?:r18|nsfw|adult(?:[-_]?only)?|18\+)(?:\/|[._-]|$)/i;
const INLINE_ADULT_RE =
  /<!--\s*\/?\s*ADULT_ONLY\s*-->|<\s*\/?\s*adult_only\b[^>]*>|\[\s*\/?\s*adult_only\s*\]|尺度轨[:：]\s*R18/i;
const best = (fn: () => unknown) =>
  Promise.resolve()
    .then(fn)
    .catch(() => undefined);
const runIf = (ok: boolean, fn: () => unknown) => (ok ? best(fn) : Promise.resolve());
const denyIf = (hit: unknown, id: string, why: string) => {
  if (hit) throw new ChapterTrackWriteDeniedError(id, why);
};

function resolvePaths(dir: string, id: string, rel?: string, abs?: string) {
  const root = path.resolve(dir);
  const raw = rel?.trim() || (abs?.trim() ? path.relative(root, path.resolve(abs)) : '');
  const relPosix = (raw || `chapters/${id}.md`).replace(/\\/g, '/').replace(/^\/+/, '');
  return { relPosix, absPath: abs ? path.resolve(abs) : path.resolve(root, relPosix) };
}

function readPrev(absPath: string, provided?: string | null) {
  if (provided !== undefined) return provided;
  return existsSync(absPath) ? decodeFileToUtf8(readFileSync(absPath)) : null;
}

function tryReadObj(filePath: string, isYaml: boolean): Record<string, any> | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = decodeFileToUtf8(readFileSync(filePath));
    const parsed = isYaml ? YAML.parse(raw) : JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readNonEmptyStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function readContextChapterScope(readContext: unknown): {
  readonly scoped: boolean;
  readonly chapterId?: string;
  readonly episodeId?: string;
} {
  if (!readContext || typeof readContext !== 'object' || Array.isArray(readContext)) {
    return { scoped: false };
  }
  const rc = readContext as Record<string, unknown>;
  const target =
    rc.target && typeof rc.target === 'object' && !Array.isArray(rc.target)
      ? (rc.target as Record<string, unknown>)
      : undefined;
  const h =
    rc.h && typeof rc.h === 'object' && !Array.isArray(rc.h)
      ? (rc.h as Record<string, unknown>)
      : undefined;
  const order =
    rc.presentationOrder &&
    typeof rc.presentationOrder === 'object' &&
    !Array.isArray(rc.presentationOrder)
      ? (rc.presentationOrder as Record<string, unknown>)
      : undefined;
  const orderedIds = Array.isArray(order?.orderedEpisodeIds)
    ? order.orderedEpisodeIds.filter((v): v is string => typeof v === 'string')
    : [];
  const chapterId = (
    readNonEmptyStr(target?.chapterId) ??
    readNonEmptyStr(rc.targetChapterId) ??
    readNonEmptyStr(rc.chapterId)
  )
    ?.replace(/\.md$/i, '')
    .trim();
  let episodeId =
    readNonEmptyStr(target?.episodeId) ??
    readNonEmptyStr(rc.targetEpisodeId) ??
    readNonEmptyStr(rc.episodeId);
  if (!episodeId && h?.kind === 'chapter-bounded' && typeof h.targetOrdinal === 'number') {
    episodeId = readNonEmptyStr(orderedIds[h.targetOrdinal]);
  }
  return {
    scoped: Boolean(chapterId || episodeId || h?.kind === 'chapter-bounded'),
    chapterId,
    episodeId,
  };
}

function findChapterForScope(
  doc: Record<string, any> | null,
  chs: Record<string, any>[],
  chapterId?: string,
  episodeId?: string,
): Record<string, any> | undefined {
  if (chapterId) return chs.find((c) => c?.id === chapterId);
  if (!episodeId) return undefined;
  const byRef = chs.find((c) => Array.isArray(c?.episodeRefs) && c.episodeRefs.includes(episodeId));
  if (byRef) return byRef;
  const eps: Record<string, any>[] = Array.isArray(doc?.episode_outlines)
    ? doc.episode_outlines
    : [];
  const ep = eps.find((e) => e?.id === episodeId);
  return typeof ep?.index === 'number' ? chs.find((c) => c?.sort_order === ep.index) : undefined;
}

/** Synchronous leaf dual-track & 00000 sandbox gate for sync repository/patch writers. */
export function assertChapterWritableOnTrackSync(input: AssertChapterWritableOnTrackInput) {
  const { chapterId: id, existingContent, incomingContent: inc, checkInlineAdultContent } = input;
  const dir = path.resolve(input.projectPath);
  const doc =
    (input.projectDoc as Record<string, any> | null) ??
    tryReadObj(path.join(dir, 'project.yaml'), true);
  const box = isShowcaseSandboxProjectDirLeaf(dir) || doc?.is_showcase_sandbox === true;
  if (box || doc?.meta?.id === '00000') throw new Error('showcase-sandbox-readonly');
  const rules = tryReadObj(path.join(dir, 'settings', 'writing-rules.json'), false);
  const profile = (rules?.bookDistributionProfile ??
    doc?.creative_brief?.bookDistributionProfile) as string | undefined;
  const chs: Record<string, any>[] = Array.isArray(doc?.novel?.chapters) ? doc.novel.chapters : [];
  const ch = chs.find((c) => c?.id === id);
  const cr = doc?.meta?.content_rating;
  const legacy =
    !profile &&
    (cr === 'r18' || cr?.r18 === true || cr?.rating === 'r18' || doc?.creative_brief?.allowAdult);
  const rcScope = readContextChapterScope(input.readContext);
  const scopeTrack = rcScope.scoped
    ? (() => {
        const rcCh = findChapterForScope(doc, chs, rcScope.chapterId, rcScope.episodeId);
        return resolveEffectiveRatingTrack({
          bookDistributionProfile: profile,
          chapterDistributionMode: rcCh?.distribution_mode ?? rcCh?.distributionMode,
          legacyBookAllowAdult: Boolean(legacy),
          inProjectContext: true,
        });
      })()
    : undefined;
  const targetTrack = resolveEffectiveRatingTrack({
    bookDistributionProfile: profile,
    chapterDistributionMode: ch?.distribution_mode ?? ch?.distributionMode,
    legacyBookAllowAdult: Boolean(legacy),
    inProjectContext: true,
  });
  const ratingTrack = scopeTrack && !scopeTrack.allowAdult ? scopeTrack : targetTrack;
  const allowAdult = input.allowAdultOverride === false ? false : ratingTrack.allowAdult;
  const { relPosix, absPath } = resolvePaths(dir, id, input.relativePath, input.absPath);
  if (!allowAdult) {
    const prev = readPrev(absPath, existingContent);
    const isAdult = (s?: string | null) =>
      resolveChapterSwipeRatingScope(dir, id, s) === 'adult_only';
    denyIf(ADULT_PATH_RE.test(relPosix), id, 'restricted-adult-path');
    denyIf(isAdult(prev), id, 'chapter-or-frontmatter-adult');
    denyIf(inc && isAdult(inc), id, 'incoming-adult-frontmatter');
    denyIf(checkInlineAdultContent && inc && INLINE_ADULT_RE.test(inc), id, 'inline-adult-content');
  }
  const ratingScope = (allowAdult ? 'adult_only' : 'general') as 'general' | 'adult_only';
  return { ratingTrack, allowAdult, ratingScope };
}

/** Authoritative async dual-track & 00000 sandbox gate (lazy-imports IPC policy to keep DAG acyclic). */
export async function assertChapterWritableOnTrack(input: AssertChapterWritableOnTrackInput) {
  const { projectPath: dir, chapterId: id, incomingContent: inc } = input;
  const [policy, san] = await Promise.all([
    import('@closure/shell-core/core/showcaseExecutionPolicy'),
    import('@closure/shell-core/core/restrictedBlockSanitizer'),
  ]);
  policy.assertNotShowcaseSandboxWrite(dir);
  const rcScope = readContextChapterScope(input.readContext);
  const ratingTrack = rcScope.scoped
    ? (() => {
        const scopeTrack = policy.resolveProjectEffectiveRatingTrack(dir, {
          readContext: input.readContext,
        });
        return scopeTrack.allowAdult
          ? policy.resolveProjectEffectiveRatingTrack(dir, {
              targetChapterId: id,
              readContext: input.readContext,
            })
          : scopeTrack;
      })()
    : policy.resolveProjectEffectiveRatingTrack(dir, {
        targetChapterId: id,
        ...(input.readContext !== undefined ? { readContext: input.readContext } : {}),
      });
  const allowAdult = input.allowAdultOverride === false ? false : ratingTrack.allowAdult;
  const { relPosix, absPath } = resolvePaths(dir, id, input.relativePath, input.absPath);
  if (!allowAdult) {
    const chMeta = policy.readProjectChapterTrackMetadata(dir, id);
    const prev = readPrev(absPath, input.existingContent);
    const hasFm = (s?: string | null) =>
      Boolean(s && san.hasRestrictedFrontmatterDocument(s, ADULT_FM));
    denyIf(shouldExcludeChapterFromTrack(chMeta, ratingTrack.track), id, 'chapter-track-metadata');
    denyIf(san.isRestrictedAdultRelativePath(relPosix), id, 'restricted-adult-path');
    denyIf(hasFm(prev), id, 'existing-adult-frontmatter');
    denyIf(hasFm(inc), id, 'incoming-adult-frontmatter');
    denyIf(
      input.checkInlineAdultContent && inc && san.hasAdultRestrictedTextContent(inc),
      id,
      'inline-adult-content',
    );
  }
  const ratingScope = (allowAdult ? 'adult_only' : 'general') as 'general' | 'adult_only';
  return { ratingTrack, allowAdult, ratingScope };
}

let watcherMod: { registerSelfWrite: (p: string) => void } | null = null;
const loadWatcher = () =>
  watcherMod
    ? Promise.resolve(watcherMod)
    : import('./projectWatcher').then((m) => ((watcherMod = m), m)).catch(() => null);
void loadWatcher();
const toPaths = (p: string | readonly string[]) => (typeof p === 'string' ? [p] : p);
const applySelf = (list: readonly string[], fn: (p: string) => void) => {
  for (const p of list) if (p) fn(p);
};

export async function registerSelfWriteBestEffort(paths: string | readonly string[]) {
  const list = toPaths(paths);
  const mod = list.length ? await loadWatcher() : null;
  if (mod) applySelf(list, (p) => mod.registerSelfWrite(p));
}

export function registerSelfWriteSyncBestEffort(
  paths: string | readonly string[],
  customFn?: (filePath: string) => void,
) {
  const list = toPaths(paths);
  if (!list.length) return;
  if (customFn) applySelf(list, customFn);
  else if (watcherMod) applySelf(list, (p) => watcherMod!.registerSelfWrite(p));
  else void registerSelfWriteBestEffort(list);
}

type SyncCommitInput = Omit<CommitChapterWriteUnlockedInput, 'mode' | 'reason'> & {
  mode?: ChapterCommitMode;
};

function prepWrite(input: SyncCommitInput, keepFm: boolean) {
  const { projectPath, chapterId, relativePath, absPath: abs } = input;
  const { relPosix, absPath } = resolvePaths(projectPath, chapterId, relativePath, abs);
  const prev = readPrev(absPath, input.existingContent);
  const next = keepFm
    ? preserveChapterFrontmatter(prev, input.incomingContent)
    : input.incomingContent;
  const track = {
    ...input,
    relativePath: relPosix,
    absPath,
    existingContent: prev,
    incomingContent: next,
  };
  return { relPosix, absPath, prev, next, track };
}

function writeAndSwipe(
  input: SyncCommitInput,
  absPath: string,
  prev: string | null,
  next: string,
  doSwipe: boolean,
) {
  if (!existsSync(path.dirname(absPath))) mkdirSync(path.dirname(absPath), { recursive: true });
  atomicWriteFileSync(absPath, next, 'utf8');
  if (!doSwipe) return;
  captureChapterRevisionSwipesBestEffort({
    projectPath: input.projectPath,
    chapterId: input.chapterId,
    previousRawContent: prev,
    nextRawContent: next,
    postSource: input.swipePostSource ?? 'revised',
    ...(input.swipePostLabel ? { postLabel: input.swipePostLabel } : {}),
  });
}

export async function emitChapterDiskWrittenEffects(
  input: EmitChapterDiskWrittenEffectsInput,
): Promise<{ metaChanged: boolean; relativePath: string; absPath: string }> {
  const { projectPath: dir, chapterId: id, writtenContent: body, mode, reason, deps } = input;
  const { relPosix, absPath } = resolvePaths(dir, id, input.relativePath, input.absPath);
  const priority = input.priority ?? (mode === 'draft_autosave' ? 'draft' : undefined);
  if (input.registerSelfWritePaths?.length)
    await registerSelfWriteBestEffort(input.registerSelfWritePaths);
  let metaChanged = false;
  await runIf(input.syncProjectMeta !== false, async () => {
    await registerSelfWriteBestEffort(path.join(dir, 'project.yaml'));
    const { syncChapterMetaInProjectDocumentUnlocked } = await import('../ipc/chapterTitleSync');
    const syncExplicitTitle = input.syncExplicitTitle ?? mode !== 'swipe_switch';
    metaChanged = await syncChapterMetaInProjectDocumentUnlocked(dir, id, body, {
      syncExplicitTitle,
    });
  });
  await runIf(input.markStale !== false, async () =>
    (await import('../ipc/projectMetaIpc')).markImportedChapterStaleNoLlm(dir, id),
  );
  if (input.afterMetaAndStaleSynced) await input.afterMetaAndStaleSynced();
  await best(async () => {
    const fn =
      deps?.onChapterWritten ?? (await import('./sourceObserver')).reportChapterFileWritten;
    if (typeof fn === 'function') fn(dir, id);
  });
  await runIf(input.publishDerived !== false, async () => {
    const pub =
      deps?.publishDerivedSourceFile ??
      (await import('../ipc/projectFileIpc')).publishDerivedSourceFileBestEffort;
    await (priority ? pub(dir, absPath, body, { priority }) : pub(dir, absPath, body));
  });
  await runIf(input.scheduleSdkNwm !== false, async () => {
    const sched =
      deps?.scheduleSdkNwmRefresh ??
      (await import('../graphRag/applicationProduction')).scheduleBestEffortSdkNwmPostWriteRefresh;
    await sched({ projectPath: dir, reason, ...(priority ? { priority } : {}) });
  });
  await runIf(input.emitEvents !== false, async () => {
    const emit =
      deps?.notifyUiEvent ?? (await import('@closure/shell-core/core/toolNotify')).notifyUI;
    if (mode !== 'draft_autosave' || metaChanged)
      emit({ type: 'chapter:changed', projectPath: dir, chapterId: id });
    if (mode !== 'draft_autosave') emit({ type: 'file:changed', projectPath: dir, path: relPosix });
  });
  return { metaChanged, relativePath: relPosix, absPath };
}

/** Synchronous disk write + track gate + provenance/CAS + LocalHistory + Swipes for sync writers. */
export function commitChapterDiskWriteSync(input: SyncCommitInput) {
  const mode = input.mode ?? 'chain_accept';
  const { relPosix, absPath, prev, next, track } = prepWrite(
    input,
    input.preserveFrontmatter !== false,
  );
  if (!input.skipTrackCheck) assertChapterWritableOnTrackSync(track);
  assertChapterProvenanceAndCas({
    ...input,
    mode,
    existingContent: prev,
    incomingContent: next,
  });
  try {
    input.snapshotToLocalHistoryFn?.(input.projectPath, absPath, next);
  } catch {}
  registerSelfWriteSyncBestEffort(absPath, input.registerSelfWriteFn);
  writeAndSwipe(input, absPath, prev, next, input.captureSwipes !== false);
  return {
    writtenContent: next,
    previousContent: prev,
    relativePath: relPosix,
    absPath,
    contentHash: computeChapterContentHash(next),
  };
}

/** Single-source unlocked chapter commit kernel (caller holds `withProjectLock`). */
export async function commitChapterWriteUnlocked(input: CommitChapterWriteUnlockedInput) {
  const { mode } = input;
  const keepFm = input.preserveFrontmatter ?? mode !== 'draft_autosave';
  const { relPosix, absPath, prev, next, track } = prepWrite(input, keepFm);
  if (!input.skipTrackCheck) await assertChapterWritableOnTrack(track);
  assertChapterProvenanceAndCas({
    ...input,
    mode,
    existingContent: prev,
    incomingContent: next,
  });
  if (input.beforeDiskWrite) await input.beforeDiskWrite();
  await runIf(input.snapshotLocalHistory !== false, async () =>
    (await import('@closure/storage-engine/fs/localHistory')).snapshotToLocalHistory(
      input.projectPath,
      absPath,
      next,
    ),
  );
  await registerSelfWriteBestEffort(absPath);
  const doSwipe = input.captureSwipes ?? (mode !== 'draft_autosave' && mode !== 'swipe_switch');
  writeAndSwipe(input, absPath, prev, next, doSwipe);
  const post = input.deferPostWriteEffects
    ? null
    : await emitChapterDiskWrittenEffects({
        ...input,
        relativePath: relPosix,
        absPath,
        writtenContent: next,
      });
  return {
    writtenContent: next,
    previousContent: prev,
    relativePath: relPosix,
    absPath,
    contentHash: computeChapterContentHash(next),
    metaChanged: post?.metaChanged ?? false,
  };
}
