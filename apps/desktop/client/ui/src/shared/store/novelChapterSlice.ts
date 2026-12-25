import type { StateCreator } from 'zustand';
import type { z } from 'zod';
import {
  createDefaultChapterDistributionPolicy,
  type BookDistributionProfile,
  type ChapterKind,
  type ModelRef,
  type storyMemoryEntrySchema,
} from '@closure/shared-contracts';
import { storage } from './storage';
import { registerProjectReset } from './resetRegistry';
import { deriveChaptersFromDisk } from './chapterDiskDerivation';
import { normalizePath } from '../utils/paths';
import { sameProjectPath } from './projectRunBusy';
import { createEntry, writeFile } from '../api/filesystem';
import type {
  ChapterStatus,
  NovelChapterMeta,
  NovelChapterNumberingEntry,
  NovelCrossChapterContextView,
} from './novelChapterTypes';
import { callDesktop, getDesktopNamespace } from '../api/callDesktop';

export type {
  ChapterStatus,
  NovelChapterMeta,
  NovelChapterNumberingEntry,
  NovelCrossChapterContextView,
  SectionMeta,
} from './novelChapterTypes';

export type ChapterCandidate = {
  chapterId: string;
  runId: string;
  title?: string;
  content: string;
  summary?: string;
  wordCount?: number;
};

export type ChapterCandidateStatus =
  | 'idle'
  | 'running'
  | 'pending'
  | 'accepted'
  | 'rejected'
  | 'failed';

export type StoryMemoryEntry = z.infer<typeof storyMemoryEntrySchema>;

export type NovelChapterSlice = {
  novelChapters: NovelChapterMeta[];
  chaptersMetaPending: boolean;
  creatingFirstChapter: boolean;
  createFirstNovelChapter: () => Promise<{ ok: boolean; error?: string }>;
  setNovelChapters: (chapters: NovelChapterMeta[], options?: { persist?: boolean }) => void;
  flushChaptersMeta: () => Promise<{ ok: boolean; error?: string }>;
  moveNovelChapter: (fromIndex: number, toIndex: number) => void;

  activeChapterId: string | null;
  selectChapter: (chapterId: string) => void;

  chapterCandidate: ChapterCandidate | null;
  chapterCandidateStatus: ChapterCandidateStatus;
  chapterCandidateError: string | null;

  acceptChapterCandidate: () => Promise<void>;
  rejectChapterCandidate: () => void;

  memoryEntries: StoryMemoryEntry[];
  setMemoryEntries: (entries: StoryMemoryEntry[]) => void;

  selectedNovelRef: ModelRef | null;
  setSelectedNovelRef: (ref: ModelRef | null) => void;

  /** 整书发布与记忆隔离轨道（默认 public_serialized） */
  bookDistributionProfile: BookDistributionProfile;
  setBookDistributionProfile: (profile: BookDistributionProfile) => void;
  /** 从正篇主线章（如第 12 章）一键分叉衍生 12.5 间章，不挤占第 13 章序号 */
  branchInterludeChapter: (
    sourceMainlineChapterId: string,
    options?: { title?: string; bookProfile?: BookDistributionProfile },
  ) => NovelChapterMeta | null;
  /** 更新单章双轨属性、备选章名或脱敏事实摘要 */
  updateChapterDistributionMeta: (
    chapterId: string,
    patch: Partial<
      Pick<
        NovelChapterMeta,
        | 'title'
        | 'chapterKind'
        | 'displayNumber'
        | 'distributionMode'
        | 'unlockedRatingCeiling'
        | 'canonMemoryPolicy'
        | 'candidateTitles'
        | 'sanitizedFactSummary'
      >
    >,
  ) => void;
  /** 计算当前全部章节的独立主线序号与 12.5 展示章号 */
  getChapterDisplayNumbers: () => NovelChapterNumberingEntry[];
  /** 解析目标章节的前文尾段与记忆隔离/贯通上下文视图 */
  getCrossChapterContextFor: (
    targetChapterId: string,
    chapterBodies?: Readonly<Record<string, string>>,
  ) => NovelCrossChapterContextView;
};

/**
 * 独立主线计号器：正篇主线章（`mainline`）连续编号 1, 2, ..., 12, 13；
 * `interlude_bonus` 自动编号 `12.5`、`12.6`，`side_story` 自动编号 `番外1`，绝不把第 13 章挤成第 14 章。
 */
export function computeNovelChapterDisplayNumbers(
  chapters: readonly Pick<
    NovelChapterMeta,
    'id' | 'chapterKind' | 'displayNumber' | 'sourceMainlineChapterId'
  >[],
): NovelChapterNumberingEntry[] {
  let mainlineTotal = 0;
  let sideStoryTotal = 0;
  const mainlineOrdinalById = new Map<string, number>();
  const interludeSubByAnchor = new Map<number, number>();

  for (const ch of chapters) {
    const kind: ChapterKind = ch.chapterKind ?? 'mainline';
    if (kind === 'mainline') {
      mainlineTotal += 1;
      mainlineOrdinalById.set(ch.id, mainlineTotal);
    }
  }

  let currentMainline = 0;
  return chapters.map((ch) => {
    const kind: ChapterKind = ch.chapterKind ?? 'mainline';
    if (kind === 'mainline') {
      currentMainline = mainlineOrdinalById.get(ch.id) ?? currentMainline + 1;
      return {
        id: ch.id,
        chapterKind: 'mainline',
        mainlineOrdinal: currentMainline,
        displayNumber: ch.displayNumber?.trim() || String(currentMainline),
      };
    }
    if (kind === 'interlude_bonus') {
      const anchor =
        (ch.sourceMainlineChapterId
          ? mainlineOrdinalById.get(ch.sourceMainlineChapterId)
          : undefined) ?? currentMainline;
      const sub = (interludeSubByAnchor.get(anchor) ?? 0) + 1;
      interludeSubByAnchor.set(anchor, sub);
      const suffix = sub === 1 ? 5 : 4 + sub;
      return {
        id: ch.id,
        chapterKind: 'interlude_bonus',
        mainlineOrdinal: null,
        displayNumber: ch.displayNumber?.trim() || `${anchor}.${suffix}`,
      };
    }
    sideStoryTotal += 1;
    return {
      id: ch.id,
      chapterKind: 'side_story',
      mainlineOrdinal: null,
      displayNumber: ch.displayNumber?.trim() || `番外${sideStoryTotal}`,
    };
  });
}

/**
 * 统一幕间插曲章节 ID 生成规则（与磁盘 `chapters/<id>.md` 文件名 stem 1:1 对齐，避免重扫描分叉）。
 */
export function buildInterludeChapterId(
  displayNumber: string,
  existingIds: ReadonlySet<string> | readonly string[],
): string {
  const idSet = existingIds instanceof Set ? existingIds : new Set(existingIds);
  const safeIdBase = `第${displayNumber}章`;
  let newId = safeIdBase;
  let collisionIdx = 2;
  while (idSet.has(newId)) {
    newId = `${safeIdBase}_${collisionIdx}`;
    collisionIdx += 1;
  }
  return newId;
}

/**
 * 从指定主线章分叉生成 `12.5` 间章，并返回重排 `sortOrder` 后的新章节列表与新章节元数据。
 */
export function deriveInterludeChapterMeta(
  chapters: readonly NovelChapterMeta[],
  sourceMainlineChapterId: string,
  options?: { title?: string; bookProfile?: BookDistributionProfile },
): { derived: NovelChapterMeta; nextChapters: NovelChapterMeta[] } | null {
  const sourceIdx = chapters.findIndex((c) => c.id === sourceMainlineChapterId);
  if (sourceIdx < 0) return null;

  const sourceChapter = chapters[sourceIdx]!;
  const bookProfile = options?.bookProfile ?? 'dual_track_hybrid';
  const policy = createDefaultChapterDistributionPolicy('interlude_bonus', bookProfile);

  // 找到源主线章及其既有衍生间章的末尾插入位
  let insertAfterIdx = sourceIdx;
  for (let i = sourceIdx + 1; i < chapters.length; i += 1) {
    const candidate = chapters[i]!;
    if (
      candidate.chapterKind === 'interlude_bonus' &&
      candidate.sourceMainlineChapterId === sourceMainlineChapterId
    ) {
      insertAfterIdx = i;
    } else {
      break;
    }
  }

  const simulated = [
    ...chapters.slice(0, insertAfterIdx + 1),
    {
      id: '__pending_interlude__',
      chapterKind: 'interlude_bonus' as const,
      sourceMainlineChapterId,
    },
    ...chapters.slice(insertAfterIdx + 1),
  ];
  const numbered = computeNovelChapterDisplayNumbers(simulated);
  const displayNumber =
    numbered.find((n) => n.id === '__pending_interlude__')?.displayNumber ?? '0.5';

  const newId = buildInterludeChapterId(
    displayNumber,
    chapters.map((c) => c.id),
  );

  const derived: NovelChapterMeta = {
    id: newId,
    title: options?.title?.trim() || `${sourceChapter.title}·间章`,
    sortOrder: insertAfterIdx + 1,
    status: 'draft',
    sections: [
      {
        id: `${newId}-sec-1`,
        sortOrder: 0,
        contentFile: `chapters/${newId}.md`,
      },
    ],
    chapterKind: 'interlude_bonus',
    displayNumber,
    distributionMode: policy.distributionMode,
    ...(policy.unlockedRatingCeiling
      ? { unlockedRatingCeiling: policy.unlockedRatingCeiling }
      : {}),
    canonMemoryPolicy: policy.canonMemoryPolicy,
    sourceMainlineChapterId,
  };

  const merged = [
    ...chapters.slice(0, insertAfterIdx + 1),
    derived,
    ...chapters.slice(insertAfterIdx + 1),
  ].map((ch, idx) => ({ ...ch, sortOrder: idx }));

  return {
    derived: merged[insertAfterIdx + 1]!,
    nextChapters: merged,
  };
}

const EXPLICIT_TERM_SANITIZE_RE = /(?:一丝不挂|赤身裸体|交合|抽插|高潮痉挛|呻吟喘息|体液交融)/gu;

function sanitizeFactSummaryText(text: string): string {
  return text.replace(EXPLICIT_TERM_SANITIZE_RE, '亲密相处').trim();
}

/**
 * 解析跨章前文尾段与记忆检索视图：
 * - `adult_native_r18`（纯 R18）：100% 全量前文尾段与记忆原生贯通，零隔离墙；
 * - `dual_track_hybrid` / `public_serialized` 下公开章（如第 13 章）紧随 `12.5`（`facts_only_sanitized`）：
 *   `12.5` 未删减正文 **0 字节** 进入第 13 章 `previousChapterTail`（自动回溯取第 12 章主线尾段），仅保留脱敏关系事实摘要，并过滤内部解限章的原始记忆条目防回流污染。
 */
export function resolveNovelCrossChapterContext(params: {
  chapters: readonly NovelChapterMeta[];
  targetChapterId: string;
  bookDistributionProfile: BookDistributionProfile;
  chapterBodies?: Readonly<Record<string, string>>;
  memoryEntries?: readonly StoryMemoryEntry[];
  maxTailChars?: number;
}): NovelCrossChapterContextView {
  const maxTailChars = params.maxTailChars ?? 1200;
  const bodies = params.chapterBodies ?? {};
  const targetIdx = params.chapters.findIndex((c) => c.id === params.targetChapterId);
  const target = targetIdx >= 0 ? params.chapters[targetIdx] : undefined;
  const preceding = targetIdx >= 0 ? params.chapters.slice(0, targetIdx) : [...params.chapters];

  const defaultTargetPolicy = createDefaultChapterDistributionPolicy(
    target?.chapterKind ?? 'mainline',
    params.bookDistributionProfile,
  );
  const targetMode =
    params.bookDistributionProfile === 'adult_native_r18'
      ? 'internal_unlocked'
      : params.bookDistributionProfile === 'public_serialized'
        ? 'public_platform'
        : (target?.distributionMode ?? defaultTargetPolicy.distributionMode);

  const mapMemoryEntry = (m: StoryMemoryEntry) => {
    const rec = m as Record<string, unknown>;
    const chapterId =
      typeof rec.chapterId === 'string'
        ? rec.chapterId
        : typeof rec.sourceChapterId === 'string'
          ? rec.sourceChapterId
          : undefined;
    const content =
      typeof rec.summary === 'string'
        ? rec.summary
        : typeof rec.content === 'string'
          ? rec.content
          : JSON.stringify(m);
    return { id: m.id, ...(chapterId ? { chapterId } : {}), content };
  };

  if (
    params.bookDistributionProfile === 'adult_native_r18' ||
    (params.bookDistributionProfile !== 'public_serialized' && targetMode === 'internal_unlocked')
  ) {
    let tailSource: NovelChapterMeta | undefined;
    if (params.bookDistributionProfile !== 'adult_native_r18' && target?.sourceMainlineChapterId) {
      tailSource = preceding.find((c) => c.id === target.sourceMainlineChapterId);
    }
    if (!tailSource) {
      for (let i = preceding.length - 1; i >= 0; i -= 1) {
        const candidate = preceding[i]!;
        if (
          candidate.canonMemoryPolicy === 'isolated_if_branch' &&
          (target?.chapterKind ?? 'mainline') === 'mainline'
        ) {
          continue;
        }
        if ((bodies[candidate.id] ?? '').trim().length > 0) {
          tailSource = candidate;
          break;
        }
      }
    }
    const rawBody = tailSource ? (bodies[tailSource.id] ?? '') : '';
    const slicedTail =
      rawBody.length > maxTailChars ? rawBody.slice(rawBody.length - maxTailChars) : rawBody;

    const visibleMemories = (params.memoryEntries ?? []).map(mapMemoryEntry).filter((entry) => {
      if (!entry.chapterId) return true;
      const srcCh = params.chapters.find((c) => c.id === entry.chapterId);
      if (
        srcCh?.canonMemoryPolicy === 'isolated_if_branch' &&
        (target?.chapterKind ?? 'mainline') === 'mainline'
      ) {
        return false;
      }
      return true;
    });

    return {
      bookDistributionProfile: params.bookDistributionProfile,
      previousChapterTail: slicedTail,
      tailSourceChapterId: tailSource?.id ?? null,
      sanitizedBridgeFacts: [],
      isolatedChapterIds: [],
      visibleMemoryEntries: visibleMemories,
    };
  }

  // 公开正篇模式：隔离 internal_unlocked / facts_only_sanitized / isolated_if_branch 原文
  let tailSource: NovelChapterMeta | undefined;
  const sanitizedBridgeFacts: string[] = [];
  const isolatedChapterIds: string[] = [];

  for (let i = preceding.length - 1; i >= 0; i -= 1) {
    const ch = preceding[i]!;
    const def = createDefaultChapterDistributionPolicy(
      ch.chapterKind ?? 'mainline',
      params.bookDistributionProfile,
    );
    const mode = ch.distributionMode ?? def.distributionMode;
    const canon = ch.canonMemoryPolicy ?? def.canonMemoryPolicy;

    if (canon === 'isolated_if_branch') {
      isolatedChapterIds.push(ch.id);
      continue;
    }
    if (mode === 'internal_unlocked' || canon === 'facts_only_sanitized') {
      isolatedChapterIds.push(ch.id);
      const rawFact = ch.sanitizedFactSummary ?? ch.summary;
      if (canon === 'facts_only_sanitized' && rawFact?.trim()) {
        sanitizedBridgeFacts.unshift(sanitizeFactSummaryText(rawFact));
      }
      continue;
    }
    if (!tailSource && (bodies[ch.id] ?? '').trim().length > 0) {
      tailSource = ch;
    }
  }

  const rawBody = tailSource ? (bodies[tailSource.id] ?? '') : '';
  const slicedTail =
    rawBody.length > maxTailChars ? rawBody.slice(rawBody.length - maxTailChars) : rawBody;

  const isolatedMemorySet = new Set(isolatedChapterIds);
  for (const ch of params.chapters) {
    const def = createDefaultChapterDistributionPolicy(
      ch.chapterKind ?? 'mainline',
      params.bookDistributionProfile,
    );
    const mode = ch.distributionMode ?? def.distributionMode;
    const canon = ch.canonMemoryPolicy ?? def.canonMemoryPolicy;
    if (
      canon === 'isolated_if_branch' ||
      mode === 'internal_unlocked' ||
      canon === 'facts_only_sanitized'
    ) {
      isolatedMemorySet.add(ch.id);
    }
  }
  const visibleMemoryEntries = (params.memoryEntries ?? [])
    .map(mapMemoryEntry)
    .filter((entry) => !entry.chapterId || !isolatedMemorySet.has(entry.chapterId));

  return {
    bookDistributionProfile: params.bookDistributionProfile,
    previousChapterTail: slicedTail,
    tailSourceChapterId: tailSource?.id ?? null,
    sanitizedBridgeFacts,
    isolatedChapterIds,
    visibleMemoryEntries,
  };
}

async function persistChaptersMeta(
  chapters: NovelChapterMeta[],
  projectPath?: string,
  baseChapterIds?: string[],
) {
  if (!projectPath || !getDesktopNamespace('project')?.syncChaptersMeta) {
    return { ok: false, error: 'chapter metadata bridge unavailable' } as const;
  }
  const serializedChapters = chapters.map((ch) => ({
    id: ch.id,
    title: ch.title,
    sort_order: ch.sortOrder,
    status: ch.status,
    summary: ch.summary,
    summary_source: ch.summarySource,
    sections: ch.sections.map((sec) => ({
      id: sec.id,
      title: sec.title,
      sort_order: sec.sortOrder,
      content_file: sec.contentFile,
      word_count: sec.wordCount,
    })),
    ...(ch.chapterKind !== undefined ? { chapter_kind: ch.chapterKind } : {}),
    ...(ch.displayNumber !== undefined ? { display_number: ch.displayNumber } : {}),
    ...(ch.distributionMode !== undefined ? { distribution_mode: ch.distributionMode } : {}),
    ...(ch.unlockedRatingCeiling !== undefined
      ? { unlocked_rating_ceiling: ch.unlockedRatingCeiling }
      : {}),
    ...(ch.canonMemoryPolicy !== undefined ? { canon_memory_policy: ch.canonMemoryPolicy } : {}),
    ...(ch.sourceMainlineChapterId !== undefined
      ? { source_mainline_chapter_id: ch.sourceMainlineChapterId }
      : {}),
    ...(ch.candidateTitles !== undefined ? { candidate_titles: ch.candidateTitles } : {}),
    ...(ch.sanitizedFactSummary !== undefined
      ? { sanitized_fact_summary: ch.sanitizedFactSummary }
      : {}),
    ...(ch.episodeRefs && ch.episodeRefs.length > 0 ? { episode_refs: ch.episodeRefs } : {}),
  }));
  return callDesktop('project', 'syncChaptersMeta', projectPath, serializedChapters as Parameters<
      NonNullable<typeof window.closureDesktop.project.syncChaptersMeta>
    >[1], baseChapterIds);
}

export const createNovelChapterSlice: StateCreator<
  NovelChapterSlice & { currentProject: { path?: string } | null },
  [],
  [],
  NovelChapterSlice
> = (set, get) => {
  let scope = 0;
  let pendingVersion = 0;
  let savedVersion = 0;
  let inFlight: Promise<{ ok: boolean; error?: string }> | null = null;
  // R5 外部写守卫（渲染侧）：本 UI 在盘上见过的章节 id 集。flushChaptersMeta 把它作为
  // baseChapterIds 传给 shell，shell 在锁内只合回「盘上有、payload 没有、且此集没有」的
  // 章——即工具在待存快照之后新增、UI 从未见过的章。用户已知章的删除/重排不在此集语义内，
  // 不会被复活。盘上水合（refreshProjectDocument 传 options 的两条路径）与每次成功落盘后更新。
  let knownDiskChapterIds = new Set<string>();
  const queueSave = () => {
    const state = get() as { flushDirty?: () => Promise<unknown> };
    if (state.flushDirty) void state.flushDirty();
    else void get().flushChaptersMeta();
  };
  // Chapter list, active selection and any in-flight candidate belong to the
  // current project. Clear on switch; projectSubscription re-hydrates the list
  // from the new project's novel.chapters. Memory entries are also per-project.
  registerProjectReset(() => {
    scope += 1;
    pendingVersion = 0;
    savedVersion = 0;
    inFlight = null;
    knownDiskChapterIds = new Set();
    set({
      novelChapters: [],
      chaptersMetaPending: false,
      creatingFirstChapter: false,
      activeChapterId: null,
      chapterCandidate: null,
      chapterCandidateStatus: 'idle',
      chapterCandidateError: null,
      memoryEntries: [],
      bookDistributionProfile: 'public_serialized',
    });
  });

  return {
    novelChapters: [],
    chaptersMetaPending: false,
    creatingFirstChapter: false,
    createFirstNovelChapter: async () => {
      const projectPath = get().currentProject?.path;
      if (!projectPath || get().creatingFirstChapter || get().novelChapters.length !== 0)
        return { ok: false };
      const requestScope = scope;
      const isCurrent = () =>
        scope === requestScope && sameProjectPath(get().currentProject?.path, projectPath);
      const failed = () => ({
        ok: false,
        ...(isCurrent() ? { error: 'novelChapter.createFirstFailed' } : {}),
      });
      set({ creatingFirstChapter: true });
      try {
        const fullPath = normalizePath(`${projectPath}/chapters/第01章.md`);
        // createEntry refuses an existing path. Never put a generated draft into this empty skeleton.
        if ((await createEntry(fullPath, false)) !== true) return failed();
        if (!isCurrent()) return { ok: false };
        if ((await writeFile(fullPath, '---\norder: 0\n---\n\n# 未命名章节\n')) !== true)
          return failed();
        if (!isCurrent()) return { ok: false };
        const chapters = await deriveChaptersFromDisk(projectPath, get().novelChapters);
        if (!isCurrent()) return { ok: false };
        if (!chapters.some((chapter) => chapter.id === '第01章')) return failed();
        get().setNovelChapters(chapters, { persist: true });
        const result = await get().flushChaptersMeta();
        if (!isCurrent()) return { ok: false };
        return result.ok ? { ok: true } : failed();
      } catch {
        return failed();
      } finally {
        if (isCurrent()) set({ creatingFirstChapter: false });
      }
    },
    setNovelChapters: (chapters, options) => {
      const sorted = [...chapters].sort((a, b) => a.sortOrder - b.sortOrder);
      if (
        options?.persist !== true &&
        JSON.stringify(sorted) === JSON.stringify(get().novelChapters)
      )
        return;
      set({ novelChapters: sorted });
      // options（persist true/false）= 盘上水合/派生路径（refreshProjectDocument）——列表即
      // 盘上事实，刷新「已见」集。显式编辑调用（不传 options）不改此集：编辑可以故意偏离盘。
      if (options) knownDiskChapterIds = new Set(sorted.map((ch) => ch.id));
      if (options?.persist === false || !get().currentProject?.path) return;
      pendingVersion += 1;
      set({ chaptersMetaPending: true });
      // 立即持久化（非防抖）：章节编辑（重命名/接受候选/重排）是离散的用户动作，不是击键流；
      // 沿用章节写侧「编辑即存」的既有语义。flushDirty 的空跑快路径让随后的自动保存防抖
      // 触发变成纯空跑，不产生重复 IPC。
      queueSave();
    },
    flushChaptersMeta: () => {
      if (inFlight) return inFlight;
      const projectPath = get().currentProject?.path;
      if (!projectPath || pendingVersion <= savedVersion) return Promise.resolve({ ok: true });
      const requestScope = scope;
      const run = async (): Promise<{ ok: boolean; error?: string }> => {
        while (true) {
          if (scope !== requestScope || get().currentProject?.path !== projectPath) {
            // 项目已在写入途中切换：本次运行不再代表当前 store，不得对旧结果报成功。
            return { ok: false, error: 'project changed during chapter save' };
          }
          if (pendingVersion <= savedVersion) return { ok: true };
          const version = pendingVersion;
          const snapshot = get().novelChapters;
          try {
            const result = await persistChaptersMeta(snapshot, projectPath, [
              ...knownDiskChapterIds,
            ]);
            if (scope !== requestScope || get().currentProject?.path !== projectPath) {
              return { ok: false, error: 'project changed during chapter save' };
            }
            if (!result.ok) {
              console.warn('[chapters] metadata save failed:', result.error);
              return result;
            }
            savedVersion = version;
            // shell 合回的外部新增章（mergedChapterIds）此刻也在盘上——计入「已见」，
            // 避免下一次 flush 把它们再次当作外部新增（幂等）。
            const writtenIds = new Set(snapshot.map((ch) => ch.id));
            if (result.mergedChapterIds)
              for (const id of result.mergedChapterIds) writtenIds.add(id);
            knownDiskChapterIds = writtenIds;
            set((state) => ({
              chaptersMetaPending: pendingVersion > savedVersion,
              // A failed candidate accept can be recovered by a later background
              // or status-bar retry. The badge must then reflect the disk result.
              ...(state.chapterCandidateStatus === 'failed' &&
              state.chapterCandidateError === 'novelChapter.acceptFailed' &&
              state.chapterCandidate === null
                ? { chapterCandidateStatus: 'accepted' as const, chapterCandidateError: null }
                : {}),
            }));
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (scope === requestScope && get().currentProject?.path === projectPath) {
              console.warn('[chapters] metadata save failed:', message);
            }
            return { ok: false, error: message };
          }
        }
      };
      // inFlight 以 promise 身份判等清理：scope 变更（防御路径，未走 reset）也不会把已完成的
      // 旧 promise 留成永久的假共享令牌——后续调用会开新运行而不是复用过期的成功结果。
      const flight = run().finally(() => {
        if (inFlight === flight) inFlight = null;
      });
      inFlight = flight;
      return flight;
    },

    moveNovelChapter: (fromIndex, toIndex) => {
      const { novelChapters } = get();
      if (fromIndex === toIndex) return;
      if (fromIndex < 0 || fromIndex >= novelChapters.length) return;
      if (toIndex < 0 || toIndex >= novelChapters.length) return;
      const next = [...novelChapters];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      const reordered = next.map((ch, i) => ({ ...ch, sortOrder: i }));
      get().setNovelChapters(reordered);
    },

    activeChapterId: null,
    selectChapter: (chapterId) => {
      set({
        activeChapterId: chapterId,
        chapterCandidate: null,
        chapterCandidateStatus: 'idle',
        chapterCandidateError: null,
      });
    },

    chapterCandidate: null,
    chapterCandidateStatus: 'idle',
    chapterCandidateError: null,

    async acceptChapterCandidate() {
      const candidate = get().chapterCandidate;
      const project = get().currentProject;
      if (!candidate || !project?.path) return;

      try {
        const updated = get().novelChapters.map((ch) =>
          ch.id === candidate.chapterId
            ? {
                ...ch,
                status: 'final' as ChapterStatus,
                summary: candidate.summary ?? ch.summary,
                title: candidate.title ?? ch.title,
              }
            : ch,
        );
        get().setNovelChapters(updated);
        set({
          chapterCandidate: null,
          chapterCandidateStatus: 'accepted',
        });
        const syncResult = await get().flushChaptersMeta();
        if (get().currentProject?.path !== project.path) return;
        if (!syncResult.ok) throw new Error(syncResult.error);
        // Candidate markdown was written to disk; refresh the project word count.
        void (get() as { refreshWordCount?: () => Promise<void> }).refreshWordCount?.();
      } catch (error) {
        if (get().currentProject?.path !== project.path) return;
        console.warn('[chapters] candidate metadata save failed:', error);
        set({
          chapterCandidateStatus: 'failed',
          chapterCandidateError: 'novelChapter.acceptFailed',
        });
      }
    },

    rejectChapterCandidate() {
      set({
        chapterCandidate: null,
        chapterCandidateStatus: 'rejected',
        chapterCandidateError: null,
      });
    },

    memoryEntries: [],
    setMemoryEntries: (entries) => set({ memoryEntries: [...entries] }),

    selectedNovelRef: storage.get<ModelRef | null>('selectedNovelRef', null),
    setSelectedNovelRef(ref) {
      storage.set('selectedNovelRef', ref);
      set({ selectedNovelRef: ref });
    },

    bookDistributionProfile: 'public_serialized',
    setBookDistributionProfile(profile) {
      set({ bookDistributionProfile: profile });
    },

    branchInterludeChapter(sourceMainlineChapterId, options) {
      const current = get().novelChapters;
      const effectiveProfile = options?.bookProfile ?? get().bookDistributionProfile;
      const derivedResult = deriveInterludeChapterMeta(current, sourceMainlineChapterId, {
        title: options?.title,
        bookProfile: effectiveProfile,
      });
      if (!derivedResult) return null;
      get().setNovelChapters(derivedResult.nextChapters);
      return derivedResult.derived;
    },

    updateChapterDistributionMeta(chapterId, patch) {
      const current = get().novelChapters;
      if (!current.some((ch) => ch.id === chapterId)) return;
      const updated = current.map((ch) => (ch.id === chapterId ? { ...ch, ...patch } : ch));
      get().setNovelChapters(updated);
    },

    getChapterDisplayNumbers() {
      return computeNovelChapterDisplayNumbers(get().novelChapters);
    },

    getCrossChapterContextFor(targetChapterId, chapterBodies) {
      return resolveNovelCrossChapterContext({
        chapters: get().novelChapters,
        targetChapterId,
        bookDistributionProfile: get().bookDistributionProfile,
        chapterBodies,
        memoryEntries: get().memoryEntries,
      });
    },
  };
};
