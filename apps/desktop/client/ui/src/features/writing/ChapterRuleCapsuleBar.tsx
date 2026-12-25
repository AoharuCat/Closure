import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyEpisodeActions,
  type BookDistributionProfile,
  type CameraDistanceTier,
  type ChapterEndingDiscipline,
  type ChapterRuleOverrides,
  type EpisodeOutline,
  type PacingEventSpeed,
  type PacingExpansionMode,
  type PovDisciplineMode,
} from '@closure/shared-contracts';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import { buildInterludeChapterId } from '../../shared/store/novelChapterSlice';
import { useToastStore } from '../../shared/store/toastStore';
import { restoreFrontmatter, splitFrontmatter } from '../../shared/utils/frontmatter';
import { LocationRegular, OpenRegular } from '@fluentui/react-icons';
import {
  Button,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  PresenceBadge,
  Select,
} from '../../shared/components/fluent';
import type { SpatialContinuityIssue } from '../../shared/api/atlasEcosystem';
import { normalizePath } from '../../shared/utils/paths';
import { canonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { ChapterDualTrackOverrideFields } from './ChapterDualTrackOverrideFields';
import {
  isValidConsultationMode,
  normalizeConsultationModesMap,
  readDismissedSpatialIssueIds,
  readStoredCandidates,
  readStoredConsultationModes,
  writeDismissedSpatialIssueIds,
  writeStoredCandidates,
  writeStoredConsultationModes,
  type ChapterConsultationMode,
} from './chapterRuleCapsuleStorage';
import {
  computeChapterPositionMap,
  type ChapterAlignedReferenceResult,
  type ChapterPositionInfo,
  type ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';

const CONSULTATION_MODES_REL_PATH = 'settings/chapter-consultation-modes.json';

function formatYamlTitleScalar(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

function extractFrontmatterCandidateTitles(rawContent: string | undefined): string[] {
  if (!rawContent) return [];
  const { frontmatter } = splitFrontmatter(rawContent);
  if (!frontmatter) return [];
  const inlineMatch = frontmatter.match(
    /^(?:candidate_titles|candidateTitles)\s*:\s*\[([^\]]*)\]\s*$/m,
  );
  if (inlineMatch?.[1]) {
    return inlineMatch[1]
      .split(',')
      .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
      .filter((item) => item.length > 0);
  }
  const blockMatch = frontmatter.match(
    /^(?:candidate_titles|candidateTitles)\s*:\s*\r?\n((?:[ \t]+-[^\r\n]*(?:\r?\n|$))+)/m,
  );
  if (!blockMatch?.[1]) return [];
  return blockMatch[1]
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^[ \t]*-[ \t]*/, '')
        .trim()
        .replace(/^['"]|['"]$/g, ''),
    )
    .filter((item) => item.length > 0);
}

/**
 * 切换章节主标题时安全替换正文首行 `# 标题`：
 * - 若文件头部存在 `---\n...\n---` YAML frontmatter，100% 保留 frontmatter 在文件最顶部；
 * - 若 frontmatter 内已有 `title:` 字段则同步更新，不触碰 `order:` 等其余元数据；
 * - 仅替换 frontmatter 之后的正文首个 `# 标题` 行。
 */
export function swapFirstLineHeading(
  rawContent: string,
  newTitle: string,
  oldTitle?: string,
): string {
  const trimmedNew = newTitle.trim();
  if (!trimmedNew) return rawContent;

  const { frontmatter, body } = splitFrontmatter(rawContent);

  let nextFrontmatter = frontmatter;
  if (frontmatter) {
    const openMatch = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))$/.exec(
      frontmatter,
    );
    if (openMatch) {
      const [, openDelim, inner, closeDelim] = openMatch;
      const updatedInner = inner!.replace(
        /^([ \t]*title[ \t]*:[ \t]*)([^\r\n]+?)([ \t]*\r?)$/m,
        (_, p1: string, _p2: string, p3: string) =>
          `${p1}${formatYamlTitleScalar(trimmedNew)}${p3}`,
      );
      nextFrontmatter = `${openDelim}${updatedInner}${closeDelim}`;
    }
  }

  let nextBody = body;
  const headingMatch = /^((?:[ \t]*\r?\n)*)#[ \t]+([^\r\n]*)(\r?\n|$)/.exec(body);
  if (headingMatch) {
    const [fullMatch, leadingBlankLines, , lineEnding] = headingMatch;
    nextBody = `${leadingBlankLines}# ${trimmedNew}${lineEnding}${body.slice(fullMatch.length)}`;
  } else if (oldTitle && body.startsWith(`# ${oldTitle}`)) {
    nextBody = `# ${trimmedNew}${body.slice(`# ${oldTitle}`.length)}`;
  }

  return restoreFrontmatter(nextFrontmatter, nextBody);
}

function upsertFrontmatterCandidateTitles(
  rawContent: string,
  candidates: readonly string[],
  options?: { createIfMissing?: boolean },
): string {
  const { frontmatter, body } = splitFrontmatter(rawContent);
  if (!frontmatter) return rawContent;
  const openMatch = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))$/.exec(
    frontmatter,
  );
  if (!openMatch) return rawContent;
  const [, openDelim, inner, closeDelim] = openMatch;
  const inlineList = `[${candidates.map((c) => formatYamlTitleScalar(c)).join(', ')}]`;
  const inlineRe =
    /^([ \t]*(?:candidate_titles|candidateTitles)[ \t]*:[ \t]*)\[[^\]]*\]([ \t]*\r?)$/m;
  const blockRe =
    /^([ \t]*(?:candidate_titles|candidateTitles)[ \t]*:[ \t]*\r?\n)((?:[ \t]+-[^\r\n]*(?:\r?\n|$))+)/m;
  let updatedInner: string;
  if (inlineRe.test(inner!)) {
    updatedInner = inner!.replace(
      inlineRe,
      (_, prefix: string, suffix: string) => `${prefix}${inlineList}${suffix}`,
    );
  } else if (blockRe.test(inner!)) {
    updatedInner = inner!.replace(
      blockRe,
      (_, prefix: string) => `${prefix.replace(/\r?\n$/, '')} ${inlineList}\n`,
    );
  } else if (options?.createIfMissing && candidates.length > 0) {
    updatedInner = `${inner!.replace(/\r?\n$/, '')}\ncandidate_titles: ${inlineList}`;
  } else {
    return rawContent;
  }
  return restoreFrontmatter(`${openDelim}${updatedInner}${closeDelim}`, body);
}

export function shouldWarnOnInternalChapterCopy(
  chapterInfo: ChapterPositionInfo | null,
  bookProfile: BookDistributionProfile,
): boolean {
  if (!chapterInfo) return false;
  if (bookProfile === 'adult_native_r18') return false;
  return chapterInfo.distributionMode === 'internal_unlocked';
}

export function computeNextInterludeDisplayNumber(
  chapters: readonly ExtendedNovelChapterMeta[],
  anchorMainlineOrdinal: number,
  bookProfile: BookDistributionProfile,
): string {
  const posMap = computeChapterPositionMap(chapters, bookProfile);
  const usedDecimals = new Set<string>();
  for (const info of posMap.values()) {
    if (info.chapterKind !== 'mainline' && info.mainlineOrdinal === anchorMainlineOrdinal) {
      usedDecimals.add(info.displayNumber);
    }
  }
  const firstCandidate = `${anchorMainlineOrdinal}.5`;
  if (!usedDecimals.has(firstCandidate)) return firstCandidate;
  let sub = 6;
  while (usedDecimals.has(`${anchorMainlineOrdinal}.${sub}`)) {
    sub += 1;
  }
  return `${anchorMainlineOrdinal}.${sub}`;
}

export async function insertOrAppendInterludeBonusDraft(options: {
  sourceChapter: ExtendedNovelChapterMeta;
  sourceChapterInfo: ChapterPositionInfo;
  bookProfile: BookDistributionProfile;
  seedBodyText?: string;
  appendToExistingIfPresent?: boolean;
  activateChapter?: boolean;
}): Promise<{ chapter: ExtendedNovelChapterMeta; displayNumber: string; createdNew: boolean }> {
  const {
    sourceChapter,
    sourceChapterInfo,
    bookProfile,
    seedBodyText = '',
    appendToExistingIfPresent = false,
    activateChapter = true,
  } = options;

  const store = useAppStore.getState();
  const projectPath = store.currentProject?.path ?? '';
  const allChapters = [...(store.novelChapters as ExtendedNovelChapterMeta[])].sort(
    (a, b) => a.sortOrder - b.sortOrder,
  );
  const posMap = computeChapterPositionMap(allChapters, bookProfile);
  const baseOrdinal = sourceChapterInfo.mainlineOrdinal;
  const targetDefaultDisplay = `${baseOrdinal}.5`;

  if (appendToExistingIfPresent) {
    const existing = allChapters.find((ch) => {
      const info = posMap.get(ch.id);
      return info && info.chapterKind !== 'mainline' && info.displayNumber === targetDefaultDisplay;
    });
    if (existing) {
      const relFile =
        existing.sections?.find((s) => s.contentFile)?.contentFile ??
        `chapters/第${targetDefaultDisplay}章.md`;
      const fullPath = projectPath ? `${normalizePath(projectPath)}/${relFile}` : relFile;
      const openHit = store.openFiles.find((f) => f.path === fullPath);
      let currentBody = openHit?.content ?? '';
      if (!currentBody && projectPath && window.closureDesktop?.fs?.readFile) {
        currentBody = (await window.closureDesktop.fs.readFile(fullPath)) ?? '';
      }
      const nextBody = seedBodyText.trim()
        ? `${currentBody.trimEnd()}\n\n---\n\n${seedBodyText.trim()}\n`
        : currentBody;
      if (openHit) {
        store.updateFileContent(fullPath, nextBody);
      } else {
        const fileName = fullPath.slice(fullPath.lastIndexOf('/') + 1);
        store.openFile(fullPath, fileName, nextBody, { activate: false });
      }
      if (projectPath && window.closureDesktop?.fs?.writeFile) {
        try {
          await window.closureDesktop.fs.writeFile(fullPath, nextBody);
        } catch {
          // Keep in-memory tab content when mock writeFile is read-only
        }
      }
      if (activateChapter) {
        store.selectWritingChapter(existing.id);
      }
      return { chapter: existing, displayNumber: targetDefaultDisplay, createdNew: false };
    }
  }

  const displayNumber = computeNextInterludeDisplayNumber(allChapters, baseOrdinal, bookProfile);
  const newId = buildInterludeChapterId(
    displayNumber,
    allChapters.map((c) => c.id),
  );
  const cleanedSourceTitle = (sourceChapter.title || '')
    .replace(/^第\s*\d+(?:\.\d+)?\s*[章集回][\s：:·—-]*/, '')
    .trim();
  const bonusTitle = cleanedSourceTitle
    ? `第${displayNumber}章 ${cleanedSourceTitle}·解限番外`
    : `第${displayNumber}章 解限番外`;
  const relContentFile = `chapters/${newId}.md`;
  const anchorMainlineId =
    sourceChapterInfo.chapterKind === 'mainline'
      ? sourceChapter.id
      : (sourceChapter.sourceMainlineChapterId ?? sourceChapter.id);
  const canonPolicy =
    bookProfile === 'adult_native_r18' ? 'full_canon_merge' : 'facts_only_sanitized';

  const newChapter: ExtendedNovelChapterMeta = {
    id: newId,
    title: bonusTitle,
    sortOrder: sourceChapter.sortOrder + 1,
    status: 'draft',
    chapterKind: 'interlude_bonus',
    displayNumber,
    distributionMode: 'internal_unlocked',
    canonMemoryPolicy: canonPolicy,
    unlockedRatingCeiling: { sex: 'S4', violence: 'V2' },
    sourceMainlineChapterId: anchorMainlineId,
    sections: [
      {
        id: `${newId}-sec-1`,
        title: bonusTitle,
        sortOrder: 0,
        contentFile: relContentFile,
      },
    ],
  };

  // Insert right after sourceChapter and any existing interludes sharing the same mainline ordinal
  let insertIdx = allChapters.findIndex((c) => c.id === sourceChapter.id);
  if (insertIdx < 0) insertIdx = allChapters.length - 1;
  while (insertIdx + 1 < allChapters.length) {
    const nextInfo = posMap.get(allChapters[insertIdx + 1]!.id);
    if (
      nextInfo &&
      nextInfo.chapterKind !== 'mainline' &&
      nextInfo.mainlineOrdinal === baseOrdinal
    ) {
      insertIdx += 1;
    } else {
      break;
    }
  }

  const merged = [
    ...allChapters.slice(0, insertIdx + 1),
    newChapter,
    ...allChapters.slice(insertIdx + 1),
  ].map((ch, idx) => ({
    ...ch,
    sortOrder: idx,
  }));

  const insertedChapter = merged[insertIdx + 1] ?? newChapter;
  const frontmatterHeader = [
    '---',
    `order: ${insertedChapter.sortOrder}`,
    'chapter_kind: interlude_bonus',
    `display_number: '${displayNumber}'`,
    'distribution_mode: internal_unlocked',
    `canon_memory_policy: ${canonPolicy}`,
    `source_mainline_chapter_id: '${anchorMainlineId.replace(/'/g, "''")}'`,
    '---',
    '',
  ].join('\n');
  const initialMarkdown = seedBodyText.trim()
    ? `${frontmatterHeader}# ${bonusTitle}\n\n${seedBodyText.trim()}\n`
    : `${frontmatterHeader}# ${bonusTitle}\n\n`;

  const fullPath = projectPath ? `${normalizePath(projectPath)}/${relContentFile}` : relContentFile;
  if (projectPath && window.closureDesktop?.fs?.writeFile) {
    try {
      if (typeof window.closureDesktop.fs.createEntry === 'function') {
        await window.closureDesktop.fs.createEntry(`${normalizePath(projectPath)}/chapters`, true);
      }
      await window.closureDesktop.fs.writeFile(fullPath, initialMarkdown);
    } catch {
      // Keep in-memory state if mock desktop is read-only
    }
  }

  const fileName = fullPath.slice(fullPath.lastIndexOf('/') + 1);
  store.openFile(fullPath, fileName, initialMarkdown, { activate: false });
  store.setNovelChapters(merged, { persist: true });
  await store.flushChaptersMeta();
  if (activateChapter) {
    store.selectWritingChapter(newChapter.id);
  }

  return { chapter: newChapter, displayNumber, createdNew: true };
}

export interface ChapterRuleCapsuleBarProps {
  chapter: ExtendedNovelChapterMeta;
  manuscriptPath: string | null;
  reference: ChapterAlignedReferenceResult;
  externalCopyGuardNotice?: string | null;
  onDismissExternalCopyGuard?: () => void;
}

export function ChapterRuleCapsuleBar({
  chapter,
  manuscriptPath,
  reference,
  externalCopyGuardNotice,
  onDismissExternalCopyGuard,
}: ChapterRuleCapsuleBarProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const activeProjectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const novelChapters = useAppStore((s) => s.novelChapters) as ExtendedNovelChapterMeta[];
  const pausedReviewBySession = useChapterReviewStore((s) => s.pausedReviewBySession);
  const atlasContinuityIssues = useAtlasEcosystemStore((s) => s.atlasContinuityIssues);
  const refreshAtlasContinuityIssues = useAtlasEcosystemStore(
    (s) => s.refreshAtlasContinuityIssues,
  );
  const sceneGraph = useAppStore((s) => s.creativeFields.scene_graph);
  const episodeOutlines = useAppStore((s) => s.creativeFields.episode_outlines);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);

  const [titleMenuOpen, setTitleMenuOpen] = useState(false);
  const [overridesOpen, setOverridesOpen] = useState(false);
  const [spatialPopoverOpen, setSpatialPopoverOpen] = useState(false);
  const [moreToolsOpen, setMoreToolsOpen] = useState(false);
  const [dismissedSpatialIds, setDismissedSpatialIds] = useState<string[]>(() =>
    readDismissedSpatialIssueIds(activeProjectPath, chapter.id),
  );
  const [newCandidateInput, setNewCandidateInput] = useState('');
  const [storedCandidatesMap, setStoredCandidatesMap] = useState<Record<string, string[]>>(() =>
    readStoredCandidates(activeProjectPath),
  );
  const [consultationModesMap, setConsultationModesMap] = useState<
    Record<string, ChapterConsultationMode>
  >(() => readStoredConsultationModes(activeProjectPath));
  const [warningBanner, setWarningBanner] = useState<string | null>(null);
  const hydratedProjectRef = useRef<string | null>(null);
  const dirtyModeKeysRef = useRef<Set<string>>(new Set());
  const modeWriteQueueRef = useRef<Map<string, Promise<void>>>(new Map());

  // Primitive selector for frontmatter candidate titles so 200ms typing flushes
  // inside manuscript body never trigger re-renders of ChapterRuleCapsuleBar.
  const frontmatterCandidateKey = useAppStore((s) => {
    if (!manuscriptPath) return '';
    const normTarget = canonicalProjectPath(manuscriptPath);
    const open = s.openFiles.find((f) => canonicalProjectPath(f.path) === normTarget);
    if (!open?.content) return '';
    return extractFrontmatterCandidateTitles(open.content).join('\u0001');
  });

  useEffect(() => {
    hydratedProjectRef.current = null;
    dirtyModeKeysRef.current.clear();
    setStoredCandidatesMap(readStoredCandidates(activeProjectPath));
    setConsultationModesMap(readStoredConsultationModes(activeProjectPath));
  }, [activeProjectPath]);

  useEffect(() => {
    setStoredCandidatesMap(readStoredCandidates(activeProjectPath));
    setDismissedSpatialIds(readDismissedSpatialIssueIds(activeProjectPath, chapter.id));
    setTitleMenuOpen(false);
    setOverridesOpen(false);
    setSpatialPopoverOpen(false);
    setMoreToolsOpen(false);
    setWarningBanner(null);
  }, [activeProjectPath, chapter.id]);

  useEffect(() => {
    if (!activeProjectPath) return;
    if (typeof window === 'undefined' || !window.closureDesktop?.atlas) return;
    void refreshAtlasContinuityIssues(activeProjectPath);
  }, [activeProjectPath, chapter.id, refreshAtlasContinuityIssues]);

  useEffect(() => {
    let cancelled = false;
    if (
      !activeProjectPath ||
      typeof window === 'undefined' ||
      !window.closureDesktop?.fs?.readFile
    ) {
      return;
    }
    if (hydratedProjectRef.current === activeProjectPath) {
      return;
    }
    const targetProject = activeProjectPath;
    void (async () => {
      try {
        const raw = await window.closureDesktop!.fs.readFile!(
          `${normalizePath(targetProject)}/${CONSULTATION_MODES_REL_PATH}`,
        );
        if (cancelled) return;
        hydratedProjectRef.current = targetProject;
        if (!raw) return;
        const diskMap = normalizeConsultationModesMap(JSON.parse(raw));
        setConsultationModesMap((prev) => {
          const next = { ...diskMap };
          for (const key of dirtyModeKeysRef.current) {
            if (key in prev) next[key] = prev[key]!;
            else delete next[key];
          }
          writeStoredConsultationModes(targetProject, next);
          return next;
        });
      } catch {
        // Optional settings file; fallback cleanly to localStorage / default 'auto'
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeProjectPath]);

  const activeConsultationMode: ChapterConsultationMode = useMemo(() => {
    const byChapter = consultationModesMap[chapter.id];
    if (isValidConsultationMode(byChapter)) return byChapter;
    if (chapter.episodeId && isValidConsultationMode(consultationModesMap[chapter.episodeId])) {
      return consultationModesMap[chapter.episodeId]!;
    }
    return 'auto';
  }, [consultationModesMap, chapter.id, chapter.episodeId]);

  const handleChangeConsultationMode = useCallback(
    async (nextMode: ChapterConsultationMode) => {
      const targetProject = activeProjectPath;
      const targetChapterId = chapter.id;
      const targetEpisodeId = chapter.episodeId;
      dirtyModeKeysRef.current.add(targetChapterId);
      if (targetEpisodeId) dirtyModeKeysRef.current.add(targetEpisodeId);

      setConsultationModesMap((prev) => {
        const next = { ...prev };
        if (nextMode === 'auto') {
          delete next[targetChapterId];
          if (targetEpisodeId) delete next[targetEpisodeId];
        } else {
          next[targetChapterId] = nextMode;
          if (targetEpisodeId) next[targetEpisodeId] = nextMode;
        }
        writeStoredConsultationModes(targetProject, next);
        return next;
      });

      const queueKey = targetProject || '__default__';
      const prevTask = modeWriteQueueRef.current.get(queueKey) ?? Promise.resolve();
      const nextTask = prevTask
        .catch(() => undefined)
        .then(async () => {
          let mergedMap = readStoredConsultationModes(targetProject);
          if (
            targetProject &&
            typeof window !== 'undefined' &&
            window.closureDesktop?.fs?.readFile
          ) {
            try {
              const raw = await window.closureDesktop.fs.readFile(
                `${normalizePath(targetProject)}/${CONSULTATION_MODES_REL_PATH}`,
              );
              if (raw) {
                mergedMap = { ...normalizeConsultationModesMap(JSON.parse(raw)), ...mergedMap };
              }
            } catch {
              // Keep localStorage map if disk file is absent
            }
          }
          if (nextMode === 'auto') {
            delete mergedMap[targetChapterId];
            if (targetEpisodeId) delete mergedMap[targetEpisodeId];
          } else {
            mergedMap[targetChapterId] = nextMode;
            if (targetEpisodeId) mergedMap[targetEpisodeId] = nextMode;
          }
          writeStoredConsultationModes(targetProject, mergedMap);
          if (
            targetProject &&
            typeof window !== 'undefined' &&
            window.closureDesktop?.fs?.writeFile
          ) {
            try {
              const settingsDir = `${normalizePath(targetProject)}/settings`;
              if (typeof window.closureDesktop.fs.createEntry === 'function') {
                await window.closureDesktop.fs.createEntry(settingsDir, true);
              }
              await window.closureDesktop.fs.writeFile(
                `${normalizePath(targetProject)}/${CONSULTATION_MODES_REL_PATH}`,
                JSON.stringify(mergedMap, null, 2),
              );
            } catch {
              // Keep in-memory + localStorage state even if read-only in tests
            }
          }
        });
      modeWriteQueueRef.current.set(queueKey, nextTask);
      await nextTask;
    },
    [activeProjectPath, chapter.id, chapter.episodeId],
  );

  const {
    chapterInfo,
    writingRules,
    chapterOverrides,
    effectiveRulesSummary,
    updateChapterOverrides,
  } = reference;

  useEffect(() => {
    if (!shouldWarnOnInternalChapterCopy(chapterInfo, writingRules.bookDistributionProfile)) {
      setWarningBanner(null);
    }
  }, [chapterInfo, writingRules.bookDistributionProfile]);

  const liveReviewCandidates = useMemo<string[]>(() => {
    const out: string[] = [];
    for (const review of Object.values(pausedReviewBySession ?? {})) {
      if (!review || typeof review !== 'object') continue;
      const rec = review as unknown as Record<string, unknown>;
      const reviewChapterId = typeof rec.chapterId === 'string' ? rec.chapterId : undefined;
      if (reviewChapterId && reviewChapterId !== chapter.id) continue;
      if (Array.isArray(rec.candidateTitles)) {
        for (const item of rec.candidateTitles) {
          if (typeof item === 'string' && item.trim()) out.push(item.trim());
        }
      }
    }
    return out;
  }, [pausedReviewBySession, chapter.id]);

  const frontmatterCandidateTitles = useMemo<string[]>(() => {
    if (!frontmatterCandidateKey) return [];
    return frontmatterCandidateKey.split('\u0001').filter(Boolean);
  }, [frontmatterCandidateKey]);

  const candidateHooks = useMemo<string[]>(() => {
    const fromChapter = [
      ...(chapter.candidateTitles ?? []),
      ...(chapter.alternativeTitles ?? []),
      ...frontmatterCandidateTitles,
      ...liveReviewCandidates,
      ...(storedCandidatesMap[chapter.id] ?? []),
    ]
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== chapter.title);

    return Array.from(new Set(fromChapter));
  }, [
    chapter.candidateTitles,
    chapter.alternativeTitles,
    chapter.id,
    chapter.title,
    frontmatterCandidateTitles,
    liveReviewCandidates,
    storedCandidatesMap,
  ]);

  const nextInterludeDisplay = useMemo(
    () =>
      computeNextInterludeDisplayNumber(
        novelChapters,
        chapterInfo?.mainlineOrdinal ?? chapter.sortOrder + 1,
        writingRules.bookDistributionProfile,
      ),
    [
      novelChapters,
      chapterInfo?.mainlineOrdinal,
      chapter.sortOrder,
      writingRules.bookDistributionProfile,
    ],
  );

  const handleSwapTitle = useCallback(
    async (selectedHook: string) => {
      // Flush any debounced keystrokes from the mounted TiptapEditor first so
      // swapping the heading never drops recent typing or races a 200ms flush.
      flushPendingEditorContent();

      const oldTitle = chapter.title;
      const remaining = candidateHooks.filter((c) => c !== selectedHook);
      const nextCandidates =
        oldTitle && oldTitle !== selectedHook ? [oldTitle, ...remaining] : remaining;

      const nextMap = {
        ...storedCandidatesMap,
        [chapter.id]: nextCandidates,
      };
      setStoredCandidatesMap(nextMap);
      writeStoredCandidates(activeProjectPath, nextMap);

      const store = useAppStore.getState();
      const updatedChapters = (store.novelChapters as ExtendedNovelChapterMeta[]).map((ch) =>
        ch.id === chapter.id
          ? {
              ...ch,
              title: selectedHook,
              candidateTitles: nextCandidates,
            }
          : ch,
      );
      store.setNovelChapters(updatedChapters, { persist: true });
      await store.flushChaptersMeta();

      // P1-9 & M:N：双向同步回全部关联 EpisodeOutline.title（优先 chapter.episodeRefs，兼容 episodeId/sortOrder，不越过锁保护）
      const rawEpisodes = store.creativeFields.episode_outlines;
      if (Array.isArray(rawEpisodes) && !store.fieldMetadata.episode_outlines?.locked) {
        const episodes = rawEpisodes as EpisodeOutline[];
        const normOldTitle = oldTitle.trim().toLowerCase();
        const chapterEpisodeRefs = (
          chapter as ExtendedNovelChapterMeta & { episodeRefs?: string[] }
        ).episodeRefs;
        const linkedEpIds = Array.from(
          new Set(
            [
              ...(Array.isArray(chapterEpisodeRefs) ? chapterEpisodeRefs : []),
              ...(chapter.episodeId ? [chapter.episodeId] : []),
            ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
          ),
        );
        let matchedEpisodes =
          linkedEpIds.length > 0 ? episodes.filter((ep) => linkedEpIds.includes(ep.id)) : [];
        if (matchedEpisodes.length === 0) {
          const fallbackEp =
            (chapter.chapterKind !== 'interlude_bonus' && chapter.chapterKind !== 'side_story'
              ? episodes.find((ep) => ep.index === chapter.sortOrder)
              : undefined) ??
            (normOldTitle
              ? episodes.find((ep) => ep.title.trim().toLowerCase() === normOldTitle)
              : undefined);
          if (fallbackEp) matchedEpisodes = [fallbackEp];
        }
        const episodeActions = matchedEpisodes
          .filter((ep) => ep.title !== selectedHook)
          .map((ep) => ({
            op: 'update_episode' as const,
            episodeId: ep.id,
            patch: { title: selectedHook },
          }));
        if (episodeActions.length > 0) {
          const nextEpisodes = applyEpisodeActions(episodes, episodeActions);
          store.updateField('episode_outlines', nextEpisodes);
          showToast(
            t('chapterRuleCapsule.titleSyncedToOutlineToast', { title: selectedHook }),
            'info',
            2200,
          );
        }
      }

      // Sync `# Title` heading (preserving YAML frontmatter & candidate_titles if present) in open manuscript and disk
      if (manuscriptPath) {
        const normManuscript = canonicalProjectPath(manuscriptPath);
        const currentTab = store.openFiles.find(
          (f) => f.path === manuscriptPath || canonicalProjectPath(f.path) === normManuscript,
        );
        if (currentTab) {
          const wasClean = currentTab.content === currentTab.savedContent;
          const headingSwapped = swapFirstLineHeading(currentTab.content, selectedHook, oldTitle);
          const updatedContent = upsertFrontmatterCandidateTitles(headingSwapped, nextCandidates);
          if (updatedContent !== currentTab.content) {
            store.updateFileContent(currentTab.path, updatedContent);
            if (
              wasClean &&
              activeProjectPath &&
              typeof window.closureDesktop?.fs?.writeFile === 'function'
            ) {
              void store.saveFile(currentTab.path);
            }
          }
        } else if (
          activeProjectPath &&
          typeof window.closureDesktop?.fs?.readFile === 'function' &&
          typeof window.closureDesktop?.fs?.writeFile === 'function'
        ) {
          void (async () => {
            try {
              const diskRaw = await window.closureDesktop.fs.readFile(manuscriptPath);
              if (typeof diskRaw !== 'string') return;
              const headingSwapped = swapFirstLineHeading(diskRaw, selectedHook, oldTitle);
              const updatedDisk = upsertFrontmatterCandidateTitles(headingSwapped, nextCandidates);
              if (updatedDisk === diskRaw) return;
              const stillClosed = !useAppStore
                .getState()
                .openFiles.some(
                  (f) =>
                    f.path === manuscriptPath || canonicalProjectPath(f.path) === normManuscript,
                );
              if (stillClosed) {
                await window.closureDesktop.fs.writeFile(manuscriptPath, updatedDisk, diskRaw);
              }
            } catch {
              // Ignore optional disk heading sync errors when tab is closed
            }
          })();
        }
      }

      setTitleMenuOpen(false);
    },
    [
      chapter.id,
      chapter.title,
      chapter.episodeId,
      (chapter as ExtendedNovelChapterMeta & { episodeRefs?: string[] }).episodeRefs,
      chapter.sortOrder,
      chapter.chapterKind,
      candidateHooks,
      storedCandidatesMap,
      activeProjectPath,
      manuscriptPath,
      showToast,
      t,
    ],
  );

  const handleAddCandidate = useCallback(() => {
    const trimmed = newCandidateInput.trim();
    if (!trimmed || trimmed === chapter.title) return;
    flushPendingEditorContent();
    const nextCandidates = Array.from(new Set([...candidateHooks, trimmed]));
    const nextMap = {
      ...storedCandidatesMap,
      [chapter.id]: nextCandidates,
    };
    setStoredCandidatesMap(nextMap);
    writeStoredCandidates(activeProjectPath, nextMap);

    const store = useAppStore.getState();
    const updatedChapters = (store.novelChapters as ExtendedNovelChapterMeta[]).map((ch) =>
      ch.id === chapter.id
        ? {
            ...ch,
            candidateTitles: nextCandidates,
          }
        : ch,
    );
    store.setNovelChapters(updatedChapters, { persist: true });
    void store.flushChaptersMeta();

    if (manuscriptPath) {
      const normManuscript = canonicalProjectPath(manuscriptPath);
      const currentTab = store.openFiles.find(
        (f) => f.path === manuscriptPath || canonicalProjectPath(f.path) === normManuscript,
      );
      if (currentTab) {
        const wasClean = currentTab.content === currentTab.savedContent;
        const updatedContent = upsertFrontmatterCandidateTitles(
          currentTab.content,
          nextCandidates,
          { createIfMissing: true },
        );
        if (updatedContent !== currentTab.content) {
          store.updateFileContent(currentTab.path, updatedContent);
          if (
            wasClean &&
            activeProjectPath &&
            typeof window.closureDesktop?.fs?.writeFile === 'function'
          ) {
            void store.saveFile(currentTab.path);
          }
        }
      } else if (
        activeProjectPath &&
        typeof window.closureDesktop?.fs?.readFile === 'function' &&
        typeof window.closureDesktop?.fs?.writeFile === 'function'
      ) {
        void (async () => {
          try {
            const diskRaw = await window.closureDesktop.fs.readFile(manuscriptPath);
            if (typeof diskRaw !== 'string') return;
            const updatedDisk = upsertFrontmatterCandidateTitles(diskRaw, nextCandidates, {
              createIfMissing: true,
            });
            if (updatedDisk === diskRaw) return;
            const stillClosed = !useAppStore
              .getState()
              .openFiles.some(
                (f) => f.path === manuscriptPath || canonicalProjectPath(f.path) === normManuscript,
              );
            if (stillClosed) {
              await window.closureDesktop.fs.writeFile(manuscriptPath, updatedDisk, diskRaw);
            }
          } catch {
            // Ignore optional disk frontmatter sync errors
          }
        })();
      }
    }

    setNewCandidateInput('');
  }, [
    newCandidateInput,
    chapter.id,
    chapter.title,
    candidateHooks,
    storedCandidatesMap,
    activeProjectPath,
    manuscriptPath,
  ]);

  const handleInsertInterlude = useCallback(async () => {
    if (!chapterInfo) return;
    const res = await insertOrAppendInterludeBonusDraft({
      sourceChapter: chapter,
      sourceChapterInfo: chapterInfo,
      bookProfile: writingRules.bookDistributionProfile,
      activateChapter: true,
    });
    const msg = t('chapterRuleCapsule.interludeCreatedNotice', {
      displayNumber: res.displayNumber,
    });
    useToastStore.getState().showToast(msg, 'success');
  }, [chapter, chapterInfo, writingRules.bookDistributionProfile, t]);

  const handleForkSelectionToInterlude = useCallback(async () => {
    if (!chapterInfo) return;
    let selectedSnippet = '';
    if (typeof window !== 'undefined') {
      const domSel = window.getSelection?.()?.toString().trim() ?? '';
      if (domSel) {
        selectedSnippet = domSel;
      } else if (typeof document !== 'undefined') {
        const activeEl = document.activeElement;
        if (
          activeEl instanceof HTMLTextAreaElement &&
          activeEl.selectionEnd > activeEl.selectionStart
        ) {
          selectedSnippet = activeEl.value
            .slice(activeEl.selectionStart, activeEl.selectionEnd)
            .trim();
        }
      }
    }
    if (!selectedSnippet && manuscriptPath) {
      const norm = canonicalProjectPath(manuscriptPath);
      const liveText =
        useAppStore.getState().openFiles.find((f) => canonicalProjectPath(f.path) === norm)
          ?.content ?? '';
      if (liveText.trim()) {
        const paragraphs = liveText
          .split(/\n{2,}/)
          .map((p) => p.trim())
          .filter((p) => p && !p.startsWith('#'));
        selectedSnippet = paragraphs[paragraphs.length - 1] ?? '';
      }
    }

    const res = await insertOrAppendInterludeBonusDraft({
      sourceChapter: chapter,
      sourceChapterInfo: chapterInfo,
      bookProfile: writingRules.bookDistributionProfile,
      seedBodyText: selectedSnippet,
      activateChapter: true,
    });
    const msg = t('chapterRuleCapsule.interludeCreatedNotice', {
      displayNumber: res.displayNumber,
    });
    useToastStore.getState().showToast(msg, 'success');
  }, [chapter, chapterInfo, writingRules.bookDistributionProfile, manuscriptPath, t]);

  const handleCopyManuscript = useCallback(async () => {
    if (shouldWarnOnInternalChapterCopy(chapterInfo, writingRules.bookDistributionProfile)) {
      const warnMsg = t('chapterRuleCapsule.copyInternalGuardNotice', {
        displayNumber: chapterInfo?.displayNumber ?? (chapter.title || chapter.id),
      });
      setWarningBanner(warnMsg);
      return;
    }

    flushPendingEditorContent();
    let textToCopy = '';
    if (manuscriptPath) {
      const norm = canonicalProjectPath(manuscriptPath);
      const openTab = useAppStore
        .getState()
        .openFiles.find((f) => f.path === manuscriptPath || canonicalProjectPath(f.path) === norm);
      if (openTab) {
        textToCopy = openTab.content;
      } else if (activeProjectPath && typeof window.closureDesktop?.fs?.readFile === 'function') {
        try {
          const diskRaw = await window.closureDesktop.fs.readFile(manuscriptPath);
          if (typeof diskRaw === 'string') {
            textToCopy = diskRaw;
          }
        } catch {
          // Ignore disk read error; checked below via textToCopy.trim()
        }
      }
    }

    if (!textToCopy.trim()) {
      return;
    }

    try {
      await navigator.clipboard?.writeText?.(textToCopy);
    } catch {
      // Ignore clipboard permission limitations in headless environments
    }

    setWarningBanner(null);
    onDismissExternalCopyGuard?.();
    const okMsg = t('chapterRuleCapsule.copySuccessNotice', {
      title: chapter.title || `#${chapterInfo?.displayNumber ?? '1'}`,
    });
    useToastStore.getState().showToast(okMsg, 'success');
  }, [
    manuscriptPath,
    activeProjectPath,
    chapterInfo,
    writingRules.bookDistributionProfile,
    chapter.title,
    chapter.id,
    onDismissExternalCopyGuard,
    t,
  ]);

  const trackBadgeLabel = useMemo(() => {
    if (!chapterInfo) return '';
    if (writingRules.bookDistributionProfile === 'adult_native_r18') {
      return t('chapterRuleCapsule.trackNativeUnlocked', {
        displayNumber: chapterInfo.displayNumber,
      });
    }
    if (chapterInfo.distributionMode === 'internal_unlocked') {
      if (chapterInfo.canonMemoryPolicy === 'isolated_if_branch') {
        return t('chapterRuleCapsule.trackInterludeIsolated', {
          displayNumber: chapterInfo.displayNumber,
        });
      }
      return t('chapterRuleCapsule.trackInterludeSanitized', {
        displayNumber: chapterInfo.displayNumber,
      });
    }
    return '';
  }, [chapterInfo, writingRules.bookDistributionProfile, t]);

  const activeWarningText = externalCopyGuardNotice || warningBanner || null;

  const currentChapterOrdinal =
    reference.chapterInfo?.mainlineOrdinal ??
    (Number.isFinite(chapter.sortOrder) ? chapter.sortOrder + 1 : undefined);

  const chapterSceneIds = useMemo<Set<string>>(() => {
    const ids = new Set<string>();
    if (!sceneGraph || typeof sceneGraph !== 'object' || Array.isArray(sceneGraph)) return ids;
    const nodes = (sceneGraph as { nodes?: unknown }).nodes;
    if (!Array.isArray(nodes)) return ids;

    let episodeIndex: number | undefined;
    if (chapter.episodeId && Array.isArray(episodeOutlines)) {
      const matchedEp = episodeOutlines.find((ep): ep is { id?: string; index?: number } =>
        Boolean(ep && typeof ep === 'object' && (ep as { id?: unknown }).id === chapter.episodeId),
      );
      if (typeof matchedEp?.index === 'number' && Number.isFinite(matchedEp.index)) {
        episodeIndex = matchedEp.index;
      }
    }
    const targetZeroIndex =
      episodeIndex ??
      (typeof currentChapterOrdinal === 'number' ? currentChapterOrdinal - 1 : undefined);

    for (const rawNode of nodes) {
      if (!rawNode || typeof rawNode !== 'object') continue;
      const node = rawNode as {
        id?: unknown;
        episodeId?: unknown;
        presentationOrder?: { chapter?: unknown };
        presentationSpans?: unknown;
      };
      if (typeof node.id !== 'string' || !node.id) continue;
      if (chapter.episodeId && node.episodeId === chapter.episodeId) {
        ids.add(node.id);
        continue;
      }
      if (typeof targetZeroIndex === 'number') {
        if (node.presentationOrder?.chapter === targetZeroIndex) {
          ids.add(node.id);
          continue;
        }
        if (Array.isArray(node.presentationSpans)) {
          const hitsSpan = node.presentationSpans.some((span) => {
            if (Array.isArray(span) && span.length >= 2) {
              const s = Number(span[0]);
              const e = Number(span[1]);
              return (
                Number.isFinite(s) &&
                Number.isFinite(e) &&
                targetZeroIndex >= s &&
                targetZeroIndex <= e
              );
            }
            if (span && typeof span === 'object') {
              const obj = span as { start?: unknown; end?: unknown; chapter?: unknown };
              if (typeof obj.chapter === 'number') return obj.chapter === targetZeroIndex;
              if (typeof obj.start === 'number' && typeof obj.end === 'number') {
                return targetZeroIndex >= obj.start && targetZeroIndex <= obj.end;
              }
            }
            return false;
          });
          if (hitsSpan) ids.add(node.id);
        }
      }
    }
    return ids;
  }, [sceneGraph, episodeOutlines, chapter.episodeId, currentChapterOrdinal]);

  const activeSpatialIssues = useMemo<SpatialContinuityIssue[]>(() => {
    const dismissedSet = new Set(dismissedSpatialIds);
    return (atlasContinuityIssues ?? []).filter((issue) => {
      if (issue.exempted || dismissedSet.has(issue.id)) return false;
      const matchesScene = Boolean(issue.sceneId && chapterSceneIds.has(issue.sceneId));
      const matchesEpisode = Boolean(chapter.episodeId && issue.episodeId === chapter.episodeId);
      const matchesOrdinal =
        typeof currentChapterOrdinal === 'number' &&
        typeof issue.chapterOrdinal === 'number' &&
        issue.chapterOrdinal === currentChapterOrdinal;
      return matchesScene || matchesEpisode || matchesOrdinal;
    });
  }, [
    atlasContinuityIssues,
    dismissedSpatialIds,
    chapterSceneIds,
    chapter.episodeId,
    currentChapterOrdinal,
  ]);

  const handleDismissSpatialIssue = useCallback(
    (issue: SpatialContinuityIssue) => {
      const nextDismissed = Array.from(new Set([...dismissedSpatialIds, issue.id]));
      setDismissedSpatialIds(nextDismissed);
      writeDismissedSpatialIssueIds(activeProjectPath, chapter.id, nextDismissed);

      // Persist literary intentional-cut override into scene_graph.art_overrides if scene_graph is present & unlocked
      const store = useAppStore.getState();
      const rawGraph = store.creativeFields.scene_graph;
      if (
        rawGraph &&
        typeof rawGraph === 'object' &&
        !Array.isArray(rawGraph) &&
        !store.fieldMetadata.scene_graph?.locked
      ) {
        const graphObj = rawGraph as Record<string, unknown>;
        const existingOverrides = Array.isArray(graphObj.art_overrides)
          ? (graphObj.art_overrides as Array<{ check?: string; scope?: string; reason?: string }>)
          : [];
        const alreadyExists = existingOverrides.some(
          (ov) => ov.check === issue.overrideCheckKey && ov.scope === issue.overrideScope,
        );
        if (!alreadyExists) {
          store.updateField('scene_graph', {
            ...graphObj,
            art_overrides: [
              ...existingOverrides,
              {
                check: issue.overrideCheckKey,
                scope: issue.overrideScope,
                reason: t('chapterRuleCapsule.spatialConflictDismissBtn'),
              },
            ],
          });
        }
      }

      if (activeSpatialIssues.length <= 1) {
        setSpatialPopoverOpen(false);
      }
      showToast(t('chapterRuleCapsule.spatialConflictDismissedToast'), 'info', 2400);
    },
    [dismissedSpatialIds, activeProjectPath, chapter.id, activeSpatialIssues.length, showToast, t],
  );

  const handleJumpSpatialIssueAtlas = useCallback(
    (issue: SpatialContinuityIssue) => {
      if (!activeProjectPath) return;
      setSpatialPopoverOpen(false);
      const returnOrigin = {
        page: 'writing' as const,
        label: chapter.title || chapter.id,
        contextId: chapter.id,
      };
      const openOpts = {
        ...(typeof currentChapterOrdinal === 'number'
          ? { asOfChapterOrdinal: currentChapterOrdinal }
          : {}),
        returnOrigin,
      };
      if (issue.objectId) {
        focusWorldMap(activeProjectPath, { kind: 'object', objectId: issue.objectId }, openOpts);
      } else if (issue.locationId) {
        focusWorldMap(
          activeProjectPath,
          { kind: 'location-card', assetCardId: issue.locationId },
          openOpts,
        );
      } else {
        focusWorldMap(
          activeProjectPath,
          {
            kind: 'chapter-sandbox',
            chapterId: chapter.id,
            ...(typeof currentChapterOrdinal === 'number'
              ? { chapterOrdinal: currentChapterOrdinal }
              : {}),
          },
          openOpts,
        );
      }
    },
    [activeProjectPath, chapter.id, chapter.title, currentChapterOrdinal, focusWorldMap],
  );

  return (
    <div
      className="writing-capsule-wrap"
      role="region"
      aria-label={t('chapterRuleCapsule.barAriaLabel')}
      data-testid="chapter-rule-capsule-bar"
    >
      <div className="writing-capsule-row">
        {/* Track Badge (silent on regular mainline chapters; lit on unlocked interludes / native R18) */}
        {trackBadgeLabel ? (
          <span
            className={`writing-capsule-track${
              chapterInfo?.distributionMode === 'internal_unlocked' ? ' is-unlocked' : ''
            }`}
            data-testid="chapter-track-badge"
          >
            <FluentIcon
              name={writingRules.bookDistributionProfile === 'adult_native_r18' ? 'flash' : 'key'}
              width={12}
              height={12}
            />{' '}
            {trackBadgeLabel}
          </span>
        ) : null}

        {/* 1 Primary Title + 2 Candidate Hook Titles Quick-Swap Fluent Popover */}
        <Popover
          open={titleMenuOpen}
          positioning={{
            position: 'below',
            align: 'center',
            fallbackPositions: ['below-end', 'below-start', 'above'],
          }}
          onOpenChange={(_, data) => {
            setTitleMenuOpen(data.open);
            if (data.open) {
              setOverridesOpen(false);
              setMoreToolsOpen(false);
            }
          }}
        >
          <PopoverTrigger disableButtonEnhancement>
            <Button appearance="subtle" size="small" data-testid="candidate-titles-trigger">
              <FluentIcon name="edit" width={12} height={12} />
              <span>
                {t('chapterRuleCapsule.titleCandidatesBtn', { count: candidateHooks.length })}
              </span>
              <FluentIcon name="chevronDown" width={11} height={11} />
            </Button>
          </PopoverTrigger>
          <PopoverSurface
            className="writing-capsule-popover-surface is-wide"
            aria-label={t('chapterRuleCapsule.titleCandidatesMenuAria')}
            data-testid="candidate-titles-menu"
          >
            <div className="writing-capsule-title-current">
              <span className="writing-ref-tag is-accent">
                {t('chapterRuleCapsule.primaryTitleTag')}
              </span>
              <strong>{chapter.title}</strong>
            </div>
            <ul className="writing-capsule-title-list">
              {candidateHooks.length === 0 ? (
                <li className="writing-capsule-title-empty">
                  {t('chapterRuleCapsule.noAiCandidatesHint')}
                </li>
              ) : (
                candidateHooks.map((cand, idx) => (
                  <li key={`${cand}-${idx}`} className="writing-capsule-title-item">
                    <span className="writing-ref-tag">
                      {t('chapterRuleCapsule.candidateHookTag', { index: idx + 1 })}
                    </span>
                    <span className="writing-capsule-title-text">{cand}</span>
                    <Button
                      appearance="subtle"
                      size="small"
                      data-testid={`swap-hook-title-${idx}`}
                      onClick={() => handleSwapTitle(cand)}
                    >
                      {t('chapterRuleCapsule.swapTitleAction')}
                    </Button>
                  </li>
                ))
              )}
            </ul>
            <div className="writing-capsule-title-add">
              <Input
                size="small"
                className="writing-capsule-fluent-input"
                value={newCandidateInput}
                placeholder={t('chapterRuleCapsule.editCandidatesPlaceholder')}
                aria-label={t('chapterRuleCapsule.editCandidatesPlaceholder')}
                onChange={(_, data) => setNewCandidateInput(data.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddCandidate();
                  }
                }}
              />
              <Button appearance="subtle" size="small" onClick={handleAddCandidate}>
                {t('chapterRuleCapsule.addCandidateBtn')}
              </Button>
            </div>
          </PopoverSurface>
        </Popover>

        {/* Per-Chapter Rule Overrides Fluent Popover */}
        <Popover
          open={overridesOpen}
          positioning={{
            position: 'below',
            align: 'end',
            fallbackPositions: ['below', 'below-start', 'above'],
          }}
          onOpenChange={(_, data) => {
            setOverridesOpen(data.open);
            if (data.open) {
              setTitleMenuOpen(false);
              setMoreToolsOpen(false);
            }
          }}
        >
          <PopoverTrigger disableButtonEnhancement>
            <Button appearance="subtle" size="small" data-testid="chapter-overrides-trigger">
              <span>
                {effectiveRulesSummary.hasChapterOverrides
                  ? t('chapterRuleCapsule.overridesActiveBtn', {
                      count: effectiveRulesSummary.overrideCount,
                    })
                  : t('chapterRuleCapsule.overridesBtn')}
              </span>
              <FluentIcon name="chevronDown" width={11} height={11} />
            </Button>
          </PopoverTrigger>
          <PopoverSurface
            className="writing-capsule-popover-surface is-wide"
            aria-label={t('chapterRuleCapsule.overridesPopoverTitle')}
            data-testid="chapter-overrides-popover"
          >
            <div className="writing-capsule-pop-header">
              <strong>{t('chapterRuleCapsule.overridesPopoverTitle')}</strong>
              {effectiveRulesSummary.hasChapterOverrides && (
                <Button
                  appearance="subtle"
                  size="small"
                  onClick={() => {
                    void updateChapterOverrides(null);
                  }}
                >
                  {t('chapterRuleCapsule.resetOverridesBtn')}
                </Button>
              )}
            </div>

            <div className="writing-capsule-override-grid">
              <label className="writing-capsule-field">
                <span>{t('chapterRuleCapsule.fieldPov')}</span>
                <Select
                  size="small"
                  aria-label={t('chapterRuleCapsule.fieldPov')}
                  value={chapterOverrides.povMode ?? ''}
                  onChange={(e) => {
                    const val = e.target.value as PovDisciplineMode | '';
                    void updateChapterOverrides({ povMode: val || undefined });
                  }}
                >
                  <option value="">{t('chapterRuleCapsule.overrideInherit')}</option>
                  <option value="first_person_limited">{t('chapterRuleCapsule.povFirst')}</option>
                  <option value="second_person_immersive">
                    {t('writingRulesStudio.camera.d1Modes.second_person_immersive')}
                  </option>
                  <option value="third_person_single">
                    {t('chapterRuleCapsule.povThirdLimited')}
                  </option>
                  <option value="third_person_rotating">{t('chapterRuleCapsule.povMulti')}</option>
                  <option value="omniscient_observer">
                    {t('chapterRuleCapsule.povOmniscient')}
                  </option>
                </Select>
              </label>

              <label className="writing-capsule-field">
                <span>{t('chapterRuleCapsule.fieldCamera')}</span>
                <Select
                  size="small"
                  aria-label={t('chapterRuleCapsule.fieldCamera')}
                  value={chapterOverrides.cameraDistance ?? ''}
                  onChange={(e) => {
                    const val = e.target.value as CameraDistanceTier | '';
                    void updateChapterOverrides({ cameraDistance: val || undefined });
                  }}
                >
                  <option value="">{t('chapterRuleCapsule.overrideInherit')}</option>
                  <option value="close_somatic">{t('chapterRuleCapsule.cameraClose')}</option>
                  <option value="medium_natural">{t('chapterRuleCapsule.cameraMedium')}</option>
                  <option value="wide_dispatch">{t('chapterRuleCapsule.cameraWide')}</option>
                </Select>
              </label>

              <label className="writing-capsule-field">
                <span>{t('chapterRuleCapsule.fieldSpeed')}</span>
                <Select
                  size="small"
                  aria-label={t('chapterRuleCapsule.fieldSpeed')}
                  value={chapterOverrides.eventSpeed ?? ''}
                  onChange={(e) => {
                    const val = e.target.value as PacingEventSpeed | '';
                    void updateChapterOverrides({ eventSpeed: val || undefined });
                  }}
                >
                  <option value="">{t('chapterRuleCapsule.overrideInherit')}</option>
                  <option value="rapid_dense">{t('chapterRuleCapsule.speedFast')}</option>
                  <option value="steady_advance">{t('chapterRuleCapsule.speedBalanced')}</option>
                  <option value="slow_linger">{t('chapterRuleCapsule.speedSlow')}</option>
                </Select>
              </label>

              <label className="writing-capsule-field">
                <span>{t('chapterRuleCapsule.fieldExpansion')}</span>
                <Select
                  size="small"
                  aria-label={t('chapterRuleCapsule.fieldExpansion')}
                  value={chapterOverrides.expansion ?? ''}
                  onChange={(e) => {
                    const val = e.target.value as PacingExpansionMode | '';
                    void updateChapterOverrides({ expansion: val || undefined });
                  }}
                >
                  <option value="">{t('chapterRuleCapsule.overrideInherit')}</option>
                  <option value="lean_whitespace">
                    {t('chapterRuleCapsule.expansionRestrained')}
                  </option>
                  <option value="standard_unfold">
                    {t('chapterRuleCapsule.expansionBalanced')}
                  </option>
                  <option value="rich_elaboration">
                    {t('chapterRuleCapsule.expansionLavish')}
                  </option>
                </Select>
              </label>

              <label className="writing-capsule-field">
                <span>{t('chapterRuleCapsule.fieldEnding')}</span>
                <Select
                  size="small"
                  aria-label={t('chapterRuleCapsule.fieldEnding')}
                  value={chapterOverrides.endingDiscipline ?? ''}
                  onChange={(e) => {
                    const val = e.target.value as ChapterEndingDiscipline | '';
                    void updateChapterOverrides({ endingDiscipline: val || undefined });
                  }}
                >
                  <option value="">{t('chapterRuleCapsule.overrideInherit')}</option>
                  <option value="cliffhanger_cut">{t('chapterRuleCapsule.endingHook')}</option>
                  <option value="concrete_image_freeze">
                    {t('chapterRuleCapsule.endingLanding')}
                  </option>
                  <option value="natural_cadence">{t('chapterRuleCapsule.endingAfterglow')}</option>
                </Select>
              </label>

              <ChapterDualTrackOverrideFields
                visible={
                  writingRules.bookDistributionProfile === 'dual_track_hybrid' &&
                  !isSandboxShowcaseMeta(useAppStore.getState().currentProject)
                }
                chapterKind={
                  chapterOverrides.distributionPolicy?.chapterKind ??
                  chapterInfo?.chapterKind ??
                  chapter.chapterKind ??
                  'mainline'
                }
                distributionMode={
                  chapterOverrides.distributionPolicy?.distributionMode ??
                  chapterInfo?.distributionMode ??
                  chapter.distributionMode ??
                  'public_platform'
                }
                canonMemoryPolicy={
                  chapterOverrides.distributionPolicy?.canonMemoryPolicy ??
                  chapterInfo?.canonMemoryPolicy ??
                  chapter.canonMemoryPolicy ??
                  'full_canon_merge'
                }
                onChange={(nextPolicy) => {
                  void updateChapterOverrides({ distributionPolicy: nextPolicy });
                  const store = useAppStore.getState();
                  const updated = (store.novelChapters as ExtendedNovelChapterMeta[]).map((ch) =>
                    ch.id === chapter.id
                      ? {
                          ...ch,
                          distributionMode: nextPolicy.distributionMode,
                          canonMemoryPolicy: nextPolicy.canonMemoryPolicy,
                        }
                      : ch,
                  );
                  store.setNovelChapters(updated, { persist: true });
                  void store.flushChaptersMeta();
                }}
                t={t}
              />
            </div>
          </PopoverSurface>
        </Popover>

        {/* Wave 8B: On-demand gentle Spatial Continuity Anomaly Pill (rendered ONLY when an active anomaly exists) */}
        {activeSpatialIssues.length > 0 && (
          <Popover
            open={spatialPopoverOpen}
            positioning={{
              position: 'below',
              align: 'end',
              fallbackPositions: ['below-start', 'above'],
            }}
            onOpenChange={(_, data) => {
              setSpatialPopoverOpen(data.open);
              if (data.open) {
                setTitleMenuOpen(false);
                setOverridesOpen(false);
                setMoreToolsOpen(false);
              }
            }}
          >
            <PopoverTrigger disableButtonEnhancement>
              <Button
                appearance="subtle"
                size="small"
                className="writing-capsule-spatial-pill"
                data-testid="spatial-conflict-capsule-trigger"
              >
                <LocationRegular aria-hidden="true" width={13} height={13} />
                <span>
                  {activeSpatialIssues.length > 1
                    ? t('chapterRuleCapsule.spatialConflictPillCount', {
                        count: activeSpatialIssues.length,
                      })
                    : t('chapterRuleCapsule.spatialConflictPill')}
                </span>
              </Button>
            </PopoverTrigger>
            <PopoverSurface
              className="closure-acrylic writing-capsule-popover-surface writing-spatial-popover"
              aria-label={t('chapterRuleCapsule.spatialConflictPopoverTitle')}
              data-testid="spatial-conflict-popover"
            >
              <div className="writing-capsule-pop-header">
                <strong>{t('chapterRuleCapsule.spatialConflictPopoverTitle')}</strong>
              </div>
              <ul className="writing-spatial-issue-list">
                {activeSpatialIssues.map((issue) => (
                  <li
                    key={issue.id}
                    className="writing-spatial-issue-item"
                    data-spatial-issue-id={issue.id}
                  >
                    <p className="writing-spatial-issue-title">
                      <span className="writing-ref-tag">
                        {issue.issueCode === 'spatial-secret-leak'
                          ? t('chapterRuleCapsule.spatialConflictKindSecret')
                          : t('chapterRuleCapsule.spatialConflictKindTravel')}
                      </span>
                      <span>{issue.title}</span>
                    </p>
                    <p className="writing-spatial-issue-desc">
                      {issue.message}
                      {issue.routeSummary ? ` · ${issue.routeSummary}` : ''}
                    </p>
                    <div className="writing-spatial-issue-actions">
                      <Button
                        size="small"
                        appearance="secondary"
                        data-testid={`spatial-conflict-dismiss-${issue.id}`}
                        onClick={() => handleDismissSpatialIssue(issue)}
                      >
                        {t('chapterRuleCapsule.spatialConflictDismissBtn')}
                      </Button>
                      {activeProjectPath && (
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<OpenRegular />}
                          iconPosition="after"
                          data-testid={`spatial-conflict-atlas-${issue.id}`}
                          onClick={() => handleJumpSpatialIssueAtlas(issue)}
                        >
                          {t('chapterRuleCapsule.spatialConflictViewAtlasBtn')}
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </PopoverSurface>
          </Popover>
        )}

        <div className="writing-capsule-spacer" />
        <Button
          appearance="subtle"
          size="small"
          data-testid="copy-manuscript-btn"
          onClick={() => {
            void handleCopyManuscript();
          }}
        >
          <FluentIcon name="copy" width={12} height={12} />
          <span>{t('chapterRuleCapsule.copySafeBtn')}</span>
        </Button>
        {/* Overflow menu for low-frequency specialist chapter tools (reclaims 2 rows of vertical headroom) */}
        <Popover
          open={moreToolsOpen}
          positioning={{
            position: 'below',
            align: 'end',
            fallbackPositions: ['below-start', 'above'],
          }}
          onOpenChange={(_, data) => {
            setMoreToolsOpen(data.open);
            if (data.open) {
              setTitleMenuOpen(false);
              setOverridesOpen(false);
              setSpatialPopoverOpen(false);
            }
          }}
        >
          <PopoverTrigger disableButtonEnhancement>
            <Button
              appearance="subtle"
              size="small"
              className="writing-capsule-more-btn"
              aria-label={t('chapterRuleCapsule.moreChapterTools')}
              title={t('chapterRuleCapsule.moreChapterTools')}
              data-testid="chapter-more-tools-trigger"
            >
              <FluentIcon name="more" width={14} height={14} />
              {activeConsultationMode !== 'auto' && (
                <PresenceBadge
                  size="extra-small"
                  status="available"
                  className="writing-capsule-more-dot"
                  aria-hidden="true"
                />
              )}
            </Button>
          </PopoverTrigger>
          <PopoverSurface
            className="writing-capsule-popover-surface writing-capsule-more-menu"
            aria-label={t('chapterRuleCapsule.moreChapterTools')}
            data-testid="chapter-more-tools-menu"
          >
            {writingRules.bookDistributionProfile !== 'adult_native_r18' && (
              <div className="writing-capsule-more-group">
                <Button
                  appearance="subtle"
                  size="small"
                  className="writing-capsule-more-item"
                  data-testid="insert-interlude-btn"
                  onClick={() => {
                    setMoreToolsOpen(false);
                    void handleInsertInterlude();
                  }}
                >
                  <FluentIcon name="add" width={12} height={12} />
                  <span>
                    {t('chapterRuleCapsule.insertInterludeBtn', {
                      nextNumber: nextInterludeDisplay,
                    })}
                  </span>
                </Button>
                <Button
                  appearance="subtle"
                  size="small"
                  className="writing-capsule-more-item"
                  data-testid="fork-selection-interlude-btn"
                  onClick={() => {
                    setMoreToolsOpen(false);
                    void handleForkSelectionToInterlude();
                  }}
                >
                  <FluentIcon name="branch" width={12} height={12} />
                  <span>
                    {t('chapterRuleCapsule.forkSelectionBtn', {
                      nextNumber: nextInterludeDisplay,
                    })}
                  </span>
                </Button>
              </div>
            )}
            <label
              className="writing-capsule-field writing-capsule-more-select"
              title={
                activeConsultationMode === 'force_on'
                  ? t('writing.consultationMode.tooltipForceOn')
                  : activeConsultationMode === 'off'
                    ? t('writing.consultationMode.tooltipOff')
                    : t('writing.consultationMode.tooltipAuto')
              }
            >
              <span>{t('writing.consultationMode.label')}</span>
              <Select
                size="small"
                aria-label={t('writing.consultationMode.ariaLabel')}
                data-testid="chapter-consultation-mode-select"
                value={activeConsultationMode}
                onChange={(e) => {
                  const val = e.target.value;
                  if (isValidConsultationMode(val)) {
                    void handleChangeConsultationMode(val);
                  }
                }}
              >
                <option value="auto">{t('writing.consultationMode.auto')}</option>
                <option value="force_on">{t('writing.consultationMode.forceOn')}</option>
                <option value="off">{t('writing.consultationMode.off')}</option>
              </Select>
            </label>
          </PopoverSurface>
        </Popover>
      </div>
      {activeWarningText && (
        <MessageBar
          intent="warning"
          layout="multiline"
          className="writing-capsule-guard-bar"
          data-testid="internal-copy-guard-banner"
        >
          <MessageBarBody>{activeWarningText}</MessageBarBody>
          <MessageBarActions
            containerAction={
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="close" width={12} height={12} />}
                aria-label={t('chapterRuleCapsule.dismissNotice')}
                onClick={() => {
                  setWarningBanner(null);
                  onDismissExternalCopyGuard?.();
                }}
              />
            }
          />
        </MessageBar>
      )}
    </div>
  );
}
