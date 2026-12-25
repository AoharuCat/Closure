import {
  chapterFrontmatterInner,
  countManuscriptWords,
  parseChapterFrontmatterOrder,
  sortChapterOrderingEntries,
  type CanonMemoryPolicy,
  type ChapterKind,
  type DistributionMode,
  type FileTreeEntry,
} from '@closure/shared-contracts';
import type { ChapterRuleOverrides } from '@closure/shared-contracts';
import type { ChapterStatus, NovelChapterMeta, SectionMeta } from './novelChapterTypes';
import { normalizePath } from '../utils/paths';
import { stripFrontmatter } from '../utils/frontmatter';
import { getDesktopBridge } from '../api/callDesktop';

export type ProjectShellSnapshot = {
  projectId: string;
  openEpoch: number;
  meta: Record<string, unknown>;
  creativeFields: Record<string, unknown>;
  fieldMetadata?: Record<string, unknown>;
  sceneGraphSnapshot?: unknown;
  storedChapters: Array<Record<string, unknown>>;
  initialWordCount: number;
};

export type ReconcileChaptersMetaResult = {
  openEpoch: number;
  chapters: Array<Record<string, unknown>>;
  totalWordCount: number;
  changed: boolean;
};

export type ProjectHydrationProgressEvent = {
  projectPath: string;
  epoch: number;
  phase: 'shell' | 'chapters' | 'sources' | 'indexing' | 'ready';
  current?: number;
  total?: number;
};

export type ExportManuscriptPdfPayload = {
  outputPath: string;
  title: string;
  html: string;
};

export type DesktopAsyncShellBridge = {
  project?: {
    openProjectShell?: (projectPath: string) => Promise<ProjectShellSnapshot | null>;
    reconcileChaptersMeta?: (
      projectPath: string,
      openEpoch?: number,
    ) => Promise<ReconcileChaptersMetaResult | null>;
    onProjectHydrationProgress?: (cb: (evt: ProjectHydrationProgressEvent) => void) => () => void;
  };
  fs?: {
    exportManuscriptPdf?: (
      payload: ExportManuscriptPdfPayload,
    ) => Promise<{ ok: boolean; error?: string }>;
  };
};

export function getAsyncShellBridge(): typeof window.closureDesktop | undefined {
  if (typeof window === 'undefined') return undefined;
  return getDesktopBridge();
}

export type NovelChapterWithOverrides = NovelChapterMeta & {
  ruleOverrides?: ChapterRuleOverrides;
};

type DiskChapter = {
  id: string;
  fileName: string;
  title: string;
  contentFile: string;
  explicitOrder: number | null;
  wordCount?: number;
  chapterKind?: ChapterKind;
  displayNumber?: string;
  distributionMode?: DistributionMode;
  canonMemoryPolicy?: CanonMemoryPolicy;
  sourceMainlineChapterId?: string;
  candidateTitles?: string[];
  sanitizedFactSummary?: string;
  episodeRefs?: string[];
};

const MARKDOWN_EXT = /\.md$/i;
const HEADING_RE = /^#\s+(.+?)\s*#*\s*$/m;

function normalizeEpisodeRefs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = [
    ...new Set(
      raw
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim()),
    ),
  ];
  return cleaned.length > 0 ? cleaned : undefined;
}

function stripYamlScalarQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseOptionalFrontmatterMeta(
  text: string,
): Partial<
  Pick<
    DiskChapter,
    | 'chapterKind'
    | 'displayNumber'
    | 'distributionMode'
    | 'canonMemoryPolicy'
    | 'sourceMainlineChapterId'
    | 'candidateTitles'
    | 'sanitizedFactSummary'
    | 'episodeRefs'
  >
> {
  const fm = chapterFrontmatterInner(text);
  if (!fm) return {};
  const out: Partial<
    Pick<
      DiskChapter,
      | 'chapterKind'
      | 'displayNumber'
      | 'distributionMode'
      | 'canonMemoryPolicy'
      | 'sourceMainlineChapterId'
      | 'candidateTitles'
      | 'sanitizedFactSummary'
      | 'episodeRefs'
    >
  > = {};

  const kindMatch = fm.match(/^(?:chapter_kind|chapterKind)\s*:\s*(.+)$/m);
  if (kindMatch) {
    const val = stripYamlScalarQuotes(kindMatch[1]!);
    if (val === 'mainline' || val === 'interlude_bonus' || val === 'side_story') {
      out.chapterKind = val;
    }
  }

  const dispMatch = fm.match(/^(?:display_number|displayNumber)\s*:\s*(.+)$/m);
  if (dispMatch) {
    const val = stripYamlScalarQuotes(dispMatch[1]!);
    if (val) out.displayNumber = val;
  }

  const distMatch = fm.match(/^(?:distribution_mode|distributionMode)\s*:\s*(.+)$/m);
  if (distMatch) {
    const val = stripYamlScalarQuotes(distMatch[1]!);
    if (val === 'public_platform' || val === 'internal_unlocked') {
      out.distributionMode = val;
    }
  }

  const canonMatch = fm.match(/^(?:canon_memory_policy|canonMemoryPolicy)\s*:\s*(.+)$/m);
  if (canonMatch) {
    const val = stripYamlScalarQuotes(canonMatch[1]!);
    if (
      val === 'facts_only_sanitized' ||
      val === 'isolated_if_branch' ||
      val === 'full_canon_merge'
    ) {
      out.canonMemoryPolicy = val;
    }
  }

  const srcMatch = fm.match(/^(?:source_mainline_chapter_id|sourceMainlineChapterId)\s*:\s*(.+)$/m);
  if (srcMatch) {
    const val = stripYamlScalarQuotes(srcMatch[1]!);
    if (val) out.sourceMainlineChapterId = val;
  }

  const sanMatch = fm.match(/^(?:sanitized_fact_summary|sanitizedFactSummary)\s*:\s*(.+)$/m);
  if (sanMatch) {
    const val = stripYamlScalarQuotes(sanMatch[1]!);
    if (val) out.sanitizedFactSummary = val;
  }

  const candMatch = fm.match(/^(?:candidate_titles|candidateTitles)\s*:\s*\[([^\]]*)\]\s*$/m);
  if (candMatch) {
    const items = candMatch[1]!
      .split(',')
      .map((s) => stripYamlScalarQuotes(s))
      .filter(Boolean);
    if (items.length > 0) out.candidateTitles = items;
  }

  const epRefsMatch = fm.match(/^(?:episode_refs|episodeRefs)\s*:\s*\[([^\]]*)\]\s*$/m);
  if (epRefsMatch) {
    const items = epRefsMatch[1]!
      .split(',')
      .map((s) => stripYamlScalarQuotes(s))
      .filter(Boolean);
    if (items.length > 0) out.episodeRefs = [...new Set(items)];
  } else {
    const singleEpMatch = fm.match(/^(?:episode_id|episodeId)\s*:\s*(.+)$/m);
    if (singleEpMatch) {
      const val = stripYamlScalarQuotes(singleEpMatch[1]!);
      if (val) out.episodeRefs = [val];
    }
  }

  return out;
}

export function chaptersFromStoredRecords(rawChapters: unknown): NovelChapterWithOverrides[] {
  if (!Array.isArray(rawChapters)) return [];
  return rawChapters.map((ch: any, idx: number) => {
    const chapterKind = ch.chapter_kind ?? ch.chapterKind;
    const displayNumber = ch.display_number ?? ch.displayNumber;
    const distributionMode = ch.distribution_mode ?? ch.distributionMode;
    const unlockedRatingCeiling = ch.unlocked_rating_ceiling ?? ch.unlockedRatingCeiling;
    const canonMemoryPolicy = ch.canon_memory_policy ?? ch.canonMemoryPolicy;
    const sourceMainlineChapterId = ch.source_mainline_chapter_id ?? ch.sourceMainlineChapterId;
    const candidateTitles = ch.candidate_titles ?? ch.candidateTitles;
    const sanitizedFactSummary = ch.sanitized_fact_summary ?? ch.sanitizedFactSummary;
    const episodeRefs = normalizeEpisodeRefs(ch.episode_refs ?? ch.episodeRefs);
    const ruleOverrides = ch.rule_overrides ?? ch.ruleOverrides;
    const rawSections = Array.isArray(ch.sections) ? ch.sections : [];
    const fallbackContentFile = ch.content_file ?? ch.contentFile;
    const fallbackWordCount = ch.word_count ?? ch.wordCount;
    const sections: SectionMeta[] =
      rawSections.length > 0
        ? rawSections.map((s: any, sIdx: number) => ({
            id: s.id ?? `${ch.id}_sec_${sIdx}`,
            title: s.title,
            sortOrder: s.sort_order ?? s.sortOrder ?? sIdx,
            contentFile: s.content_file ?? s.contentFile ?? `chapters/${ch.id}.md`,
            wordCount: s.word_count ?? s.wordCount,
          }))
        : typeof fallbackContentFile === 'string' && fallbackContentFile
          ? [
              {
                id: `${ch.id}_main`,
                sortOrder: 0,
                contentFile: fallbackContentFile,
                wordCount: typeof fallbackWordCount === 'number' ? fallbackWordCount : undefined,
              },
            ]
          : [];

    return {
      id: ch.id,
      title: ch.title ?? ch.id,
      sortOrder:
        typeof (ch.sort_order ?? ch.sortOrder) === 'number' ? (ch.sort_order ?? ch.sortOrder) : idx,
      status: ch.status ?? 'draft',
      summary: ch.summary,
      summarySource: ch.summary_source ?? ch.summarySource,
      sections,
      ...(chapterKind !== undefined ? { chapterKind } : {}),
      ...(displayNumber !== undefined ? { displayNumber } : {}),
      ...(distributionMode !== undefined ? { distributionMode } : {}),
      ...(unlockedRatingCeiling !== undefined ? { unlockedRatingCeiling } : {}),
      ...(canonMemoryPolicy !== undefined ? { canonMemoryPolicy } : {}),
      ...(sourceMainlineChapterId !== undefined ? { sourceMainlineChapterId } : {}),
      ...(Array.isArray(candidateTitles) ? { candidateTitles } : {}),
      ...(sanitizedFactSummary !== undefined ? { sanitizedFactSummary } : {}),
      ...(episodeRefs !== undefined ? { episodeRefs } : {}),
      ...(ruleOverrides && typeof ruleOverrides === 'object' ? { ruleOverrides } : {}),
    };
  });
}

export function chaptersFromProjectDocument(doc: unknown): NovelChapterWithOverrides[] {
  return chaptersFromStoredRecords((doc as any)?.novel?.chapters);
}

export function mergeReconciledAndStoredChapters(
  reconciled: NovelChapterWithOverrides[],
  existingChapters: NovelChapterWithOverrides[] = [],
): NovelChapterWithOverrides[] {
  const existingById = new Map(existingChapters.map((chapter) => [chapter.id, chapter]));
  return reconciled.map((item, index) => {
    const existing = existingById.get(item.id);
    const sections: SectionMeta[] =
      item.sections.length > 0
        ? item.sections.map((sec, sIdx) => {
            const prevSec = existing?.sections?.[sIdx];
            return {
              id: sec.id || prevSec?.id || `${item.id}_main`,
              title: sec.title ?? prevSec?.title,
              sortOrder: sec.sortOrder ?? prevSec?.sortOrder ?? sIdx,
              contentFile: sec.contentFile || prevSec?.contentFile || `chapters/${item.id}.md`,
              wordCount: sec.wordCount ?? prevSec?.wordCount,
            };
          })
        : (existing?.sections ?? []);
    const chapterKind = item.chapterKind ?? existing?.chapterKind;
    const displayNumber = item.displayNumber ?? existing?.displayNumber;
    const distributionMode = item.distributionMode ?? existing?.distributionMode;
    const unlockedRatingCeiling = item.unlockedRatingCeiling ?? existing?.unlockedRatingCeiling;
    const canonMemoryPolicy = item.canonMemoryPolicy ?? existing?.canonMemoryPolicy;
    const sourceMainlineChapterId =
      item.sourceMainlineChapterId ?? existing?.sourceMainlineChapterId;
    const candidateTitles = item.candidateTitles ?? existing?.candidateTitles;
    const sanitizedFactSummary = item.sanitizedFactSummary ?? existing?.sanitizedFactSummary;
    const episodeRefs = item.episodeRefs ?? existing?.episodeRefs;
    const ruleOverrides = existing?.ruleOverrides ?? item.ruleOverrides;

    return {
      id: item.id,
      title: item.title || existing?.title || item.id,
      sortOrder: index,
      status: normalizeStatus(item.status ?? existing?.status),
      summary: item.summary ?? existing?.summary,
      summarySource: item.summarySource ?? existing?.summarySource,
      sections,
      ...(chapterKind !== undefined ? { chapterKind } : {}),
      ...(displayNumber !== undefined ? { displayNumber } : {}),
      ...(distributionMode !== undefined ? { distributionMode } : {}),
      ...(unlockedRatingCeiling !== undefined ? { unlockedRatingCeiling } : {}),
      ...(canonMemoryPolicy !== undefined ? { canonMemoryPolicy } : {}),
      ...(sourceMainlineChapterId !== undefined ? { sourceMainlineChapterId } : {}),
      ...(candidateTitles !== undefined ? { candidateTitles } : {}),
      ...(sanitizedFactSummary !== undefined ? { sanitizedFactSummary } : {}),
      ...(episodeRefs !== undefined ? { episodeRefs } : {}),
      ...(ruleOverrides !== undefined ? { ruleOverrides } : {}),
    };
  });
}

export async function reconcileChaptersWithBridge(
  projectPath: string,
  existingChapters: NovelChapterWithOverrides[] = [],
  openEpoch?: number,
): Promise<{
  openEpoch?: number;
  chapters: NovelChapterWithOverrides[];
  totalWordCount?: number;
  changed: boolean;
  usedMainBridge: boolean;
} | null> {
  if (!projectPath) return null;
  const api = getAsyncShellBridge();
  if (typeof api?.project?.reconcileChaptersMeta === 'function') {
    try {
      const reconciled = await api.project.reconcileChaptersMeta(projectPath, openEpoch);
      if (!reconciled) return null;
      const parsed = chaptersFromStoredRecords(reconciled.chapters);
      const merged = mergeReconciledAndStoredChapters(parsed, existingChapters);
      return {
        openEpoch: reconciled.openEpoch,
        chapters: merged,
        totalWordCount: reconciled.totalWordCount,
        changed: reconciled.changed,
        usedMainBridge: true,
      };
    } catch {
      return null;
    }
  }
  const derived = await deriveChaptersFromDiskFallback(projectPath, existingChapters);
  return {
    openEpoch,
    chapters: derived,
    changed: JSON.stringify(derived) !== JSON.stringify(existingChapters),
    usedMainBridge: false,
  };
}

export async function deriveChaptersFromDisk(
  projectPath: string,
  existingChapters: NovelChapterMeta[] = [],
): Promise<NovelChapterMeta[]> {
  const api = getAsyncShellBridge();
  if (!projectPath) return existingChapters;
  if (typeof api?.project?.reconcileChaptersMeta === 'function') {
    const res = await reconcileChaptersWithBridge(
      projectPath,
      existingChapters as NovelChapterWithOverrides[],
    );
    if (res) return res.chapters;
  }
  return deriveChaptersFromDiskFallback(
    projectPath,
    existingChapters as NovelChapterWithOverrides[],
  );
}

async function deriveChaptersFromDiskFallback(
  projectPath: string,
  existingChapters: NovelChapterWithOverrides[] = [],
): Promise<NovelChapterWithOverrides[]> {
  const api = getDesktopBridge();
  if (!projectPath || !api?.fs?.readDirectory) return existingChapters;

  let entries: FileTreeEntry[];
  try {
    entries = await api.fs.readDirectory(projectPath, 2);
  } catch {
    return existingChapters;
  }

  const files = collectChapterFiles(entries);
  if (files.length === 0) return [];

  const base = normalizePath(projectPath).replace(/\/+$/, '');
  const diskChapters = await Promise.all(
    files.map(async (file) => {
      let content: string | null = null;
      try {
        content = (await api.fs.readFile?.(`${base}/${file.contentFile}`)) ?? null;
      } catch {
        content = null;
      }
      return chapterFromDiskFile(file.fileName, file.contentFile, content);
    }),
  );

  return mergeDiskAndStoredChapters(sortChapterOrderingEntries(diskChapters), existingChapters);
}

function collectChapterFiles(
  entries: FileTreeEntry[],
): Array<{ fileName: string; contentFile: string }> {
  const chaptersDir = entries.find(
    (entry) => entry.isDir && normalizeRelativePath(entry.path) === 'chapters',
  );
  const children = chaptersDir?.children ?? [];
  return children
    .filter((entry) => !entry.isDir && MARKDOWN_EXT.test(entry.name))
    .map((entry) => {
      const rel = normalizeRelativePath(entry.path);
      return {
        fileName: entry.name,
        contentFile: rel.startsWith('chapters/') ? rel : `chapters/${entry.name}`,
      };
    });
}

function chapterFromDiskFile(
  fileName: string,
  contentFile: string,
  content: string | null,
): DiskChapter {
  const id = fileName.replace(MARKDOWN_EXT, '');
  const text = content ?? '';
  const body = stripFrontmatter(text);
  const heading = body.match(HEADING_RE)?.[1]?.trim();
  const explicitOrder = parseChapterFrontmatterOrder(text);
  const fmMeta = parseOptionalFrontmatterMeta(text);
  return {
    id,
    fileName,
    title: heading || id,
    contentFile,
    explicitOrder,
    wordCount: content === null ? undefined : countManuscriptWords(text),
    ...fmMeta,
  };
}

// 磁盘派生排序规则的单源已提取至 shared-contracts `chapter-ordering.ts`（dogfood #107 / R1.1：
// agent/shell 侧自动建章的落位守卫须与 renderer 实际派生同一套规则，两份实现必漂移）。原私有
// sortDiskChapters 逐字迁移，行为零变化；排序语义（sort_order=排序后位置 / hasExplicitOrder
// 全局开关 / 缺序垫底 MAX_SAFE_INTEGER / 同分 collator 决胜）见该文件头契约。

function mergeDiskAndStoredChapters(
  diskChapters: DiskChapter[],
  existingChapters: NovelChapterWithOverrides[],
): NovelChapterWithOverrides[] {
  const existingById = new Map(existingChapters.map((chapter) => [chapter.id, chapter]));
  return diskChapters.map((disk, index) => {
    const existing = existingById.get(disk.id);
    const section = mergeSection(disk, existing?.sections?.[0]);
    const chapterKind = existing?.chapterKind ?? disk.chapterKind;
    const displayNumber = existing?.displayNumber ?? disk.displayNumber;
    const distributionMode = existing?.distributionMode ?? disk.distributionMode;
    const unlockedRatingCeiling = existing?.unlockedRatingCeiling;
    const canonMemoryPolicy = existing?.canonMemoryPolicy ?? disk.canonMemoryPolicy;
    const sourceMainlineChapterId =
      existing?.sourceMainlineChapterId ?? disk.sourceMainlineChapterId;
    const candidateTitles = existing?.candidateTitles ?? disk.candidateTitles;
    const sanitizedFactSummary = existing?.sanitizedFactSummary ?? disk.sanitizedFactSummary;
    const episodeRefs = existing?.episodeRefs ?? disk.episodeRefs;
    const ruleOverrides = existing?.ruleOverrides;
    return {
      id: disk.id,
      title: existing?.title || disk.title,
      sortOrder: index,
      status: normalizeStatus(existing?.status),
      summary: existing?.summary,
      summarySource: existing?.summarySource,
      sections: [section],
      ...(chapterKind !== undefined ? { chapterKind } : {}),
      ...(displayNumber !== undefined ? { displayNumber } : {}),
      ...(distributionMode !== undefined ? { distributionMode } : {}),
      ...(unlockedRatingCeiling !== undefined ? { unlockedRatingCeiling } : {}),
      ...(canonMemoryPolicy !== undefined ? { canonMemoryPolicy } : {}),
      ...(sourceMainlineChapterId !== undefined ? { sourceMainlineChapterId } : {}),
      ...(candidateTitles !== undefined ? { candidateTitles } : {}),
      ...(sanitizedFactSummary !== undefined ? { sanitizedFactSummary } : {}),
      ...(episodeRefs !== undefined ? { episodeRefs } : {}),
      ...(ruleOverrides !== undefined ? { ruleOverrides } : {}),
    };
  });
}

function mergeSection(disk: DiskChapter, existing?: SectionMeta): SectionMeta {
  return {
    id: existing?.id || `${disk.id}_main`,
    title: existing?.title,
    sortOrder: existing?.sortOrder ?? 0,
    contentFile: disk.contentFile,
    wordCount: disk.wordCount ?? existing?.wordCount,
  };
}

function normalizeStatus(status: ChapterStatus | undefined): ChapterStatus {
  return status ?? 'draft';
}

function normalizeRelativePath(path: string): string {
  return normalizePath(path).replace(/^\/+/, '');
}
