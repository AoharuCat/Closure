/**
 * C1.2 + Wave 3D Lint tab 面板：
 * 1. 「静态去八股」视图（默认）：全稿扫描触发 + 按词族/规则组可折叠列表 + 无放回洗牌候选词点击一键轮换 +
 *    LLM 语境判断 + 机械修复勾选/单条候选词显式确认弹层（严格遵守 ADR-3 不静默改稿纪律）。
 * 2. 「跨章复读词雷达」视图：基于 Intl.Segmenter 与三层叙述层遮罩（剥离对白引号/心理括号 + 设定卡专名 + 虚词），
 *    可视化近 N 章窗口内的「单章突刺词（Spike Words）」与「跨章粘滞词（Sticky Words）」，支持一键定位首处。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useLintStore } from '../../shared/store/lintStore';
import { useToastStore } from '../../shared/store/toastStore';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import { canonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { readFile } from '../../shared/api/filesystem';
import { formatTime } from './utils';
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  ToggleButton,
  Tooltip,
} from '../../shared/components/fluent';
import { PanelEmpty, PanelLoading } from '../../shared/components/panel';
import { CollapseMotion } from '../../shared/components/motion';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import type { LintFixPatch, LintIssue } from '@closure/shared-contracts';
import { getCachedWritingRules } from '../writing-rules/writingRulesApi';
import './LintPanel.css';

type Props = { t: (key: string, vars?: Record<string, string | number>) => string };

type LintViewMode = 'static' | 'radar';

/** CR-021：渲染上限（行级 DOM 节点——千级命中直渲染会卡）。 */
const MAX_RENDERED_ISSUES = 300;

/** 删除类补丁判定（replacements=[''] = 确定性删除命中文字；上游 fix.ts 空 replacement 语义）。 */
function isDeletionPatch(patch: LintFixPatch): boolean {
  return patch.replacements[0] === '';
}

/** 常见 AI 八股词族候选替换池（供静态去八股无放回洗牌轮换）。 */
const SLOP_FAMILY_CANDIDATES: Record<string, readonly string[]> = {
  不由得: ['暗自', '一时', '指尖微顿', '未及多想便'],
  下意识地: ['顺手', '本能地', '条件反射般', '几乎在同一瞬'],
  深吸一口气: ['缓缓吐出一口浊气', '压住翻涌的呼吸', '胸口微伏', '敛息半秒'],
  嘴角勾起一抹弧度: ['唇角微挑', '似笑非笑地抬眼', '眉梢轻扬', '神色微松'],
  瞳孔微缩: ['目光骤然一凛', '视线定在原地', '眼底微沉', '睫毛轻颤'],
  闪过一丝: ['掠过一抹', '浮起几分', '暗藏一分', '透出半点'],
  仿佛: ['恰似', '恍若', '倒像', '直如'],
  宛如: ['好似', '如同', '活像', '俨然'],
  与此同时: ['同一瞬', '话音未落', '另一侧', '紧接着'],
  霎时间: ['转眼间', '须臾', '呼吸之间', '眨眼工夫'],
};

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleDeterministic(items: readonly string[], seedKey: string): string[] {
  const arr = [...items];
  const rand = mulberry32(fnv1a32(seedKey));
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Deterministic without-replacement candidate selector:
 * Cycles through all N candidates in shuffled order before starting a new shuffled round,
 * ensuring the boundary across rounds never repeats the immediate previous word.
 */
export function selectShuffledCandidateAtStep(
  pool: readonly string[],
  baseSeed: string,
  step: number,
): { word: string; indexInRound: number; total: number } {
  const unique = Array.from(new Set(pool.filter((w) => w.length > 0)));
  if (unique.length === 0) return { word: '', indexInRound: 0, total: 0 };
  if (unique.length === 1) return { word: unique[0]!, indexInRound: 1, total: 1 };

  const n = unique.length;
  const round = Math.floor(step / n);
  const idx = step % n;
  const order = shuffleDeterministic(unique, `${baseSeed}:r${round}`);
  if (round > 0) {
    const prevOrder = shuffleDeterministic(unique, `${baseSeed}:r${round - 1}`);
    const prevLast = prevOrder[prevOrder.length - 1];
    if (order[0] === prevLast && order.length > 1) {
      const tmp = order[0]!;
      order[0] = order[1]!;
      order[1] = tmp;
    }
  }
  return {
    word: order[idx]!,
    indexInRound: idx + 1,
    total: n,
  };
}

function resolveCandidatePool(issue: LintIssue): readonly string[] {
  const fromFix = issue.fix?.replacements?.filter((r) => r.length > 0) ?? [];
  if (fromFix.length >= 2) return fromFix;
  const fromDict = SLOP_FAMILY_CANDIDATES[issue.match];
  if (fromDict && fromDict.length >= 2) {
    return fromFix.length === 1 && !fromDict.includes(fromFix[0]!)
      ? [fromFix[0]!, ...fromDict]
      : fromDict;
  }
  return [];
}

const RADAR_STOPWORDS = new Set([
  '的',
  '了',
  '在',
  '是',
  '我',
  '他',
  '她',
  '它',
  '们',
  '这',
  '那',
  '着',
  '过',
  '和',
  '与',
  '也',
  '都',
  '就',
  '而',
  '但',
  '却',
  '又',
  '把',
  '被',
  '让',
  '向',
  '从',
  '到',
  '里',
  '上',
  '下',
  '不',
  '没',
  '很',
  '更',
  '最',
  '一个',
  '没有',
  '可以',
  '自己',
  '什么',
  '怎么',
  '已经',
  '因为',
  '所以',
  '如果',
  '虽然',
  '但是',
  '这个',
  '那个',
  '他们',
  '她们',
  '我们',
  '你们',
  '知道',
  '觉得',
  '看着',
  '看到',
  '出来',
  '起来',
  '进去',
  '过来',
  '过去',
  '一下',
  '一点',
]);

export interface RadarSpikeItem {
  word: string;
  count: number;
  perKilo: number;
  chapterId: string;
  chapterTitle: string;
  filePath: string;
  rawContent: string;
  line: number;
  column: number;
}

export interface RadarStickyItem {
  word: string;
  totalCount: number;
  chapterSpread: number;
  perKiloAvg: number;
  chapterId: string;
  chapterTitle: string;
  filePath: string;
  rawContent: string;
  line: number;
  column: number;
}

function maskNarratorLayer(text: string, ignoreTerms: readonly string[]): string {
  // Strip YAML frontmatter and markdown headings
  let masked = text
    .replace(/^---\s*\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, (m) => ' '.repeat(m.length))
    .replace(/^#{1,6}\s+.*$/gm, (m) => ' '.repeat(m.length));

  // Layer 1: Mask quoted dialogue and bracketed inner monologues
  masked = masked
    .replace(/“[^”]*”/g, (m) => ' '.repeat(m.length))
    .replace(/「[^」]*」/g, (m) => ' '.repeat(m.length))
    .replace(/『[^』]*』/g, (m) => ' '.repeat(m.length))
    .replace(/"[^"\n]*"/g, (m) => ' '.repeat(m.length))
    .replace(/（[^）]*）/g, (m) => ' '.repeat(m.length));

  // Layer 2: Mask character / location / asset proper nouns
  for (const term of ignoreTerms) {
    if (term.length < 2) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    masked = masked.replace(new RegExp(escaped, 'g'), ' '.repeat(term.length));
  }
  return masked;
}

function locateFirstOccurrence(rawText: string, word: string): { line: number; column: number } {
  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const idx = lines[i]!.indexOf(word);
    if (idx >= 0) {
      const prefix = Array.from(lines[i]!.slice(0, idx));
      return { line: i + 1, column: prefix.length + 1 };
    }
  }
  return { line: 1, column: 1 };
}

function segmentNarratorWords(maskedText: string): {
  counts: Map<string, number>;
  visibleChars: number;
} {
  const counts = new Map<string, number>();
  const cjkChars = maskedText.match(/[\u4e00-\u9fff]/g);
  const visibleChars = Math.max(1, cjkChars ? cjkChars.length : maskedText.trim().length);

  const SegCtor = (
    Intl as unknown as {
      Segmenter?: new (
        locale: string,
        opts: { granularity: 'word' },
      ) => {
        segment: (s: string) => Iterable<{ segment: string; isWordLike?: boolean }>;
      };
    }
  ).Segmenter;

  if (SegCtor) {
    const seg = new SegCtor('zh', { granularity: 'word' });
    for (const part of seg.segment(maskedText)) {
      const token = part.segment.trim();
      if (token.length < 2) continue;
      if (!/^[\u4e00-\u9fff]{2,8}$/.test(token)) continue;
      if (RADAR_STOPWORDS.has(token)) continue;
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  } else {
    const matches = maskedText.match(/[\u4e00-\u9fff]{2,4}/g) ?? [];
    for (const token of matches) {
      if (RADAR_STOPWORDS.has(token)) continue;
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }

  return { counts, visibleChars };
}

export function computeRepetitionRadar(
  chapters: ReadonlyArray<{
    chapterId: string;
    title: string;
    filePath: string;
    content: string;
  }>,
  ignoreTerms: readonly string[],
): { spikes: RadarSpikeItem[]; stickies: RadarStickyItem[] } {
  if (chapters.length === 0) return { spikes: [], stickies: [] };

  const analyzed = chapters.map((ch) => {
    const masked = maskNarratorLayer(ch.content, ignoreTerms);
    const { counts, visibleChars } = segmentNarratorWords(masked);
    return { ...ch, counts, visibleChars };
  });

  // Target active/latest chapter for single-chapter spike words
  const target = analyzed[analyzed.length - 1]!;
  const spikes: RadarSpikeItem[] = [];
  for (const [word, count] of target.counts.entries()) {
    if (count < 3) continue;
    const perKilo = (count / target.visibleChars) * 1000;
    if (count >= 4 || perKilo >= 4.0) {
      const loc = locateFirstOccurrence(target.content, word);
      spikes.push({
        word,
        count,
        perKilo,
        chapterId: target.chapterId,
        chapterTitle: target.title,
        filePath: target.filePath,
        rawContent: target.content,
        line: loc.line,
        column: loc.column,
      });
    }
  }
  spikes.sort((a, b) => b.perKilo - a.perKilo || b.count - a.count);

  // Cross-chapter sticky words across >= 2 chapters
  const wordAcross = new Map<
    string,
    { total: number; spread: number; latestCh: (typeof analyzed)[number]; totalChars: number }
  >();
  const totalWindowChars = analyzed.reduce((acc, c) => acc + c.visibleChars, 0);

  for (const ch of analyzed) {
    for (const [word, count] of ch.counts.entries()) {
      if (count < 2) continue;
      const prev = wordAcross.get(word);
      if (prev) {
        prev.total += count;
        prev.spread += 1;
        prev.latestCh = ch;
      } else {
        wordAcross.set(word, {
          total: count,
          spread: 1,
          latestCh: ch,
          totalChars: totalWindowChars,
        });
      }
    }
  }

  const stickies: RadarStickyItem[] = [];
  for (const [word, stat] of wordAcross.entries()) {
    if (stat.spread >= 2 && stat.total >= 4) {
      const loc = locateFirstOccurrence(stat.latestCh.content, word);
      stickies.push({
        word,
        totalCount: stat.total,
        chapterSpread: stat.spread,
        perKiloAvg: (stat.total / Math.max(1, stat.totalChars)) * 1000,
        chapterId: stat.latestCh.chapterId,
        chapterTitle: stat.latestCh.title,
        filePath: stat.latestCh.filePath,
        rawContent: stat.latestCh.content,
        line: loc.line,
        column: loc.column,
      });
    }
  }
  stickies.sort((a, b) => b.chapterSpread - a.chapterSpread || b.totalCount - a.totalCount);

  return {
    spikes: spikes.slice(0, 12),
    stickies: stickies.slice(0, 12),
  };
}

type PendingCandidateFix = {
  issue: LintIssue;
  chapterTitle: string;
  filePath: string;
  replacement: string;
};

export function LintPanel({ t }: Props) {
  const familyBaseId = useId();
  const {
    lintReport,
    lintChapterFiles,
    lintSkipped,
    lintFixPatches,
    lintClassifyResult,
    lintModelAvailable,
    lintScanning,
    lintClassifying,
    lintApplying,
    lintSeverityFilter,
    lintSelectedChapterIds,
    lintConfirmOpen,
    runLintScan,
    runLintClassify,
    runLintApplyFix,
    probeLintModel,
    setLintSeverityFilter,
    toggleLintChapterSelected,
    setLintConfirmOpen,
  } = useLintStore(
    useShallow((s) => ({
      lintReport: s.lintReport,
      lintChapterFiles: s.lintChapterFiles,
      lintSkipped: s.lintSkipped,
      lintFixPatches: s.lintFixPatches,
      lintClassifyResult: s.lintClassifyResult,
      lintModelAvailable: s.lintModelAvailable,
      lintScanning: s.lintScanning,
      lintClassifying: s.lintClassifying,
      lintApplying: s.lintApplying,
      lintSeverityFilter: s.lintSeverityFilter,
      lintSelectedChapterIds: s.lintSelectedChapterIds,
      lintConfirmOpen: s.lintConfirmOpen,
      runLintScan: s.runLintScan,
      runLintClassify: s.runLintClassify,
      runLintApplyFix: s.runLintApplyFix,
      probeLintModel: s.probeLintModel,
      setLintSeverityFilter: s.setLintSeverityFilter,
      toggleLintChapterSelected: s.toggleLintChapterSelected,
      setLintConfirmOpen: s.setLintConfirmOpen,
    })),
  );
  const { openFile, currentProject, resolvedLocale, novelChapters, creativeFields } = useAppStore(
    useShallow((s) => ({
      openFile: s.openFile,
      currentProject: s.currentProject,
      resolvedLocale: s.resolvedLocale,
      novelChapters: s.novelChapters,
      creativeFields: s.creativeFields,
    })),
  );

  const [viewMode, setViewMode] = useState<LintViewMode>('static');
  const [collapsedFamilies, setCollapsedFamilies] = useState<Record<string, boolean>>({});
  const [candidateSteps, setCandidateSteps] = useState<Record<string, number>>({});
  const [pendingCandidate, setPendingCandidate] = useState<PendingCandidateFix | null>(null);
  const [applyingCandidate, setApplyingCandidate] = useState(false);

  const [radarLoading, setRadarLoading] = useState(false);
  const [radarData, setRadarData] = useState<{
    spikes: RadarSpikeItem[];
    stickies: RadarStickyItem[];
    windowCount: number;
    hasChapters: boolean;
  }>({ spikes: [], stickies: [], windowCount: 3, hasChapters: false });

  useEffect(() => {
    void probeLintModel();
  }, [probeLintModel]);

  useEffect(() => {
    const onFocus = () => {
      void probeLintModel();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [probeLintModel]);

  const cancelConfirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!lintConfirmOpen) return;
    const frame = requestAnimationFrame(() => cancelConfirmRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [lintConfirmOpen]);

  const lintConfirmMotion = useDialogMotion(lintConfirmOpen);
  const candidateConfirmMotion = useDialogMotion(pendingCandidate !== null);
  useModalStackRegistration('lint-confirm-dialog', lintConfirmOpen, 'confirm', () =>
    setLintConfirmOpen(false),
  );
  useModalStackRegistration(
    'lint-candidate-confirm-dialog',
    pendingCandidate !== null,
    'confirm',
    () => setPendingCandidate(null),
  );

  const chapterById = useMemo(
    () => new Map(lintChapterFiles.map((cf) => [cf.chapterId, cf])),
    [lintChapterFiles],
  );
  const verdictByRuleId = useMemo(
    () =>
      new Map(
        (lintClassifyResult && !lintClassifyResult.degraded ? lintClassifyResult.verdicts : []).map(
          (v) => [v.ruleId, v],
        ),
      ),
    [lintClassifyResult],
  );

  const allIssues = useMemo(
    () => (lintReport ? lintReport.chapters.flatMap((c) => c.issues) : []),
    [lintReport],
  );
  const densityIssues = useMemo(
    () => (lintReport ? lintReport.chapters.flatMap((c) => c.densityIssues) : []),
    [lintReport],
  );
  const filteredIssues = useMemo(
    () =>
      lintSeverityFilter === 'all'
        ? allIssues
        : allIssues.filter((issue) => issue.level === lintSeverityFilter),
    [allIssues, lintSeverityFilter],
  );

  const cappedIssues = useMemo(
    () => filteredIssues.slice(0, MAX_RENDERED_ISSUES),
    [filteredIssues],
  );
  const issueGroups = useMemo(() => {
    const groups: Array<{ ruleId: string; title: string; issues: LintIssue[] }> = [];
    const byRule = new Map<string, (typeof groups)[number]>();
    for (const issue of cappedIssues) {
      let group = byRule.get(issue.ruleId);
      if (!group) {
        group = { ruleId: issue.ruleId, title: issue.title, issues: [] };
        byRule.set(issue.ruleId, group);
        groups.push(group);
      }
      group.issues.push(issue);
    }
    return groups;
  }, [cappedIssues]);

  const levelCounts = useMemo(() => {
    const counts: Record<'high' | 'medium' | 'low', number> = { high: 0, medium: 0, low: 0 };
    for (const issue of allIssues) counts[issue.level] += 1;
    return counts;
  }, [allIssues]);

  const skippedReasonSummary = useMemo(() => {
    const byReason = new Map<string, number>();
    for (const s of lintSkipped) byReason.set(s.reason, (byReason.get(s.reason) ?? 0) + 1);
    return [...byReason.entries()]
      .map(([reason, n]) => (n > 1 ? `${reason} ×${n}` : reason))
      .join(', ');
  }, [lintSkipped]);

  const degradedChapterTitles = useMemo(
    () =>
      lintReport
        ? lintReport.chapters
            .filter((c) => c.degraded)
            .map((c) => chapterById.get(c.chapterId)?.title ?? c.chapterId)
        : [],
    [lintReport, chapterById],
  );

  const patchesByChapter = useMemo(() => {
    const groups = new Map<string, LintFixPatch[]>();
    for (const patch of lintFixPatches) {
      const bucket = groups.get(patch.chapterId);
      if (bucket) bucket.push(patch);
      else groups.set(patch.chapterId, [patch]);
    }
    return [...groups.entries()];
  }, [lintFixPatches]);

  const selectedChapters = useMemo(
    () => patchesByChapter.filter(([chapterId]) => lintSelectedChapterIds.includes(chapterId)),
    [patchesByChapter, lintSelectedChapterIds],
  );

  const classifyDisabledReason = !lintReport
    ? t('lint.classifyDisabledNoReport')
    : lintModelAvailable === false
      ? t('lint.classifyDisabledNoModel')
      : null;

  const ignoreProperNouns = useMemo(() => {
    const rawCards = creativeFields?.asset_cards;
    if (!Array.isArray(rawCards)) return [] as string[];
    const terms = new Set<string>();
    for (const card of rawCards) {
      if (!card || typeof card !== 'object') continue;
      const rec = card as Record<string, unknown>;
      if (typeof rec.name === 'string' && rec.name.trim()) terms.add(rec.name.trim());
      if (Array.isArray(rec.aliases)) {
        for (const alias of rec.aliases) {
          if (typeof alias === 'string' && alias.trim()) terms.add(alias.trim());
        }
      }
    }
    return [...terms];
  }, [creativeFields?.asset_cards]);

  const runRadarScan = useCallback(async () => {
    const cachedRules = getCachedWritingRules(currentProject?.path);
    const windowSize = cachedRules?.cameraDiscipline.rhetoric.crossChapterRepetitionWindow ?? 3;

    // Resolve candidate chapter files from lintChapterFiles or novelChapters
    let fileEntries = lintChapterFiles.map((cf) => ({
      chapterId: cf.chapterId,
      title: cf.title,
      filePath: cf.filePath,
    }));

    if (fileEntries.length === 0 && currentProject?.path && Array.isArray(novelChapters)) {
      const cleanRoot = currentProject.path.replace(/\\/g, '/').replace(/\/+$/, '');
      fileEntries = novelChapters
        .filter((ch) => ch.sections && ch.sections.length > 0)
        .map((ch) => ({
          chapterId: ch.id,
          title: ch.title,
          filePath: `${cleanRoot}/${ch.sections[0]!.contentFile.replace(/^\/+/, '')}`,
        }));
    }

    if (fileEntries.length === 0) {
      setRadarData({ spikes: [], stickies: [], windowCount: windowSize, hasChapters: false });
      return;
    }

    const slice = windowSize <= 0 ? [] : fileEntries.slice(-windowSize);
    setRadarLoading(true);
    try {
      const loaded: Array<{ chapterId: string; title: string; filePath: string; content: string }> =
        [];
      for (const item of slice) {
        try {
          const content = await readFile(item.filePath);
          if (content && content.trim()) {
            loaded.push({ ...item, content });
          }
        } catch {
          // Skip unreadable chapter gracefully
        }
      }
      const computed = computeRepetitionRadar(loaded, ignoreProperNouns);
      setRadarData({
        spikes: computed.spikes,
        stickies: computed.stickies,
        windowCount: windowSize,
        hasChapters: loaded.length > 0,
      });
    } finally {
      setRadarLoading(false);
    }
  }, [currentProject?.path, lintChapterFiles, novelChapters, ignoreProperNouns]);

  useEffect(() => {
    if (viewMode === 'radar') {
      void runRadarScan();
    }
  }, [viewMode, runRadarScan]);

  const handleIssueClick = async (issue: LintIssue) => {
    const chapter = chapterById.get(issue.chapterId);
    if (!chapter) return;
    try {
      const content = await readFile(chapter.filePath);
      if (content == null) {
        useToastStore.getState().showToast(t('lint.openFailed'), 'error');
        return;
      }
      const name = chapter.filePath.split(/[/\\]/).pop() || chapter.filePath;
      openFile(chapter.filePath, name, content, {
        reveal: { line: issue.line, column: issue.column, text: issue.match },
      });
    } catch {
      useToastStore.getState().showToast(t('lint.openFailed'), 'error');
    }
  };

  const handleConfirmSingleCandidate = async () => {
    if (!pendingCandidate || applyingCandidate) return;
    const projectPath = currentProject?.path;
    const bridge = (
      window as unknown as {
        closureDesktop?: {
          lint?: {
            lintApplyFix?: (input: {
              projectPath: string;
              patches: LintFixPatch[];
            }) => Promise<unknown>;
          };
        };
      }
    ).closureDesktop;

    const patch: LintFixPatch = {
      chapterId: pendingCandidate.issue.chapterId,
      filePath: pendingCandidate.filePath,
      ruleId: pendingCandidate.issue.ruleId,
      span: {
        line: pendingCandidate.issue.line,
        column: pendingCandidate.issue.column,
        endLine: pendingCandidate.issue.endLine,
        endColumn: pendingCandidate.issue.endColumn,
      },
      replacements: [pendingCandidate.replacement],
    };

    setApplyingCandidate(true);
    try {
      const store = useAppStore.getState() as unknown as {
        runLintSinglePatchFix?: (p: LintFixPatch) => Promise<boolean>;
        openFiles?: Array<{
          id: string;
          path: string;
          content: string;
          savedContent: string;
          kind: string;
          unloaded?: boolean;
        }>;
        flushDirty?: () => Promise<{ failed: string[]; error?: string }>;
        saveFile?: (p: string) => Promise<boolean>;
        reconcileExternalFile?: (p: string, disk: string, saved: string) => void;
        reloadFile?: (p: string) => Promise<void>;
      };

      if (typeof store.runLintSinglePatchFix === 'function') {
        const appliedOk = await store.runLintSinglePatchFix(patch);
        if (!appliedOk) return;
      } else if (projectPath && bridge?.lint?.lintApplyFix) {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('closure:flush-pending-edits'));
        }
        flushPendingEditorContent();
        if (typeof store.flushDirty === 'function') {
          const flushed = await store.flushDirty();
          if (flushed.failed.length > 0 || flushed.error) {
            useToastStore
              .getState()
              .showToast(
                t('lint.flushFailed', { reason: flushed.error ?? flushed.failed.join(', ') }),
                'error',
              );
            return;
          }
        } else {
          const targetNorm = canonicalProjectPath(pendingCandidate.filePath);
          const openTab = store.openFiles?.find(
            (f) =>
              f.path === pendingCandidate.filePath || canonicalProjectPath(f.path) === targetNorm,
          );
          if (
            openTab &&
            openTab.kind !== 'image' &&
            openTab.kind !== 'docx' &&
            !openTab.unloaded &&
            openTab.content !== openTab.savedContent &&
            store.saveFile
          ) {
            const savedOk = await store.saveFile(openTab.path);
            if (!savedOk) {
              useToastStore
                .getState()
                .showToast(t('lint.flushFailed', { reason: openTab.path }), 'error');
              return;
            }
          }
        }
        const rawRes = (await bridge.lint.lintApplyFix({ projectPath, patches: [patch] })) as
          | {
              ok?: boolean;
              results?: Array<{ filePath: string; written: boolean }>;
              applied?: number;
              error?: string;
              message?: string;
            }
          | null
          | undefined;
        if (rawRes && rawRes.ok === false) {
          useToastStore
            .getState()
            .showToast(
              t('lint.errorOperation', { reason: rawRes.message || rawRes.error || 'unknown' }),
              'error',
            );
          return;
        }
        const wroteDisk =
          (rawRes?.ok === true && Boolean(rawRes.results?.some((r) => r.written))) ||
          (typeof rawRes?.applied === 'number' && rawRes.applied > 0);
        if (wroteDisk) {
          flushPendingEditorContent();
          const fresh = useAppStore.getState();
          const targetNorm = canonicalProjectPath(pendingCandidate.filePath);
          const refreshedTab = fresh.openFiles.find(
            (f) =>
              f.path === pendingCandidate.filePath || canonicalProjectPath(f.path) === targetNorm,
          );
          if (
            refreshedTab &&
            refreshedTab.kind !== 'image' &&
            refreshedTab.kind !== 'docx' &&
            !refreshedTab.unloaded
          ) {
            if (refreshedTab.content !== refreshedTab.savedContent) {
              if (typeof window.closureDesktop?.fs?.readFile === 'function') {
                try {
                  const disk = await window.closureDesktop.fs.readFile(refreshedTab.path);
                  if (typeof disk === 'string') {
                    fresh.reconcileExternalFile(refreshedTab.path, disk, refreshedTab.savedContent);
                  }
                } catch {
                  // Keep dirty in-memory buffer intact on read failure
                }
              }
            } else {
              await fresh.reloadFile(refreshedTab.path);
            }
          }
          void runLintScan();
        }
      }
      setPendingCandidate(null);
    } catch (err) {
      useToastStore
        .getState()
        .showToast(
          t('lint.errorOperation', { reason: err instanceof Error ? err.message : String(err) }),
          'error',
        );
    } finally {
      setApplyingCandidate(false);
    }
  };

  const toggleFamilyFold = (ruleId: string) => {
    setCollapsedFamilies((prev) => ({ ...prev, [ruleId]: !prev[ruleId] }));
  };

  const severityButton = (key: 'all' | 'high' | 'medium' | 'low', labelKey: string) => {
    const empty = key !== 'all' && levelCounts[key] === 0;
    return (
      <ToggleButton
        key={key}
        size="small"
        data-severity={key}
        checked={lintSeverityFilter === key}
        aria-disabled={empty || undefined}
        title={empty ? t('lint.severityEmpty') : undefined}
        onClick={() => {
          if (!empty) setLintSeverityFilter(key);
        }}
      >
        {t(labelKey)}
      </ToggleButton>
    );
  };

  return (
    <div className="lint-panel" role="region" aria-label={t('bottomPanel.lint')}>
      <div className="lint-toolbar">
        <div className="lint-view-switcher" role="group" aria-label={t('bottomPanel.lint')}>
          <ToggleButton
            size="small"
            data-lint-view="static"
            checked={viewMode === 'static'}
            onClick={() => setViewMode('static')}
          >
            {t('writingRulesStudio.lint.viewStatic')}
          </ToggleButton>
          <ToggleButton
            size="small"
            data-lint-view="radar"
            checked={viewMode === 'radar'}
            onClick={() => setViewMode('radar')}
          >
            {t('writingRulesStudio.lint.viewRadar')}
          </ToggleButton>
        </div>

        {viewMode === 'static' ? (
          <>
            <Button
              size="small"
              appearance="primary"
              onClick={() => void runLintScan()}
              disabled={lintScanning || !currentProject}
            >
              {lintScanning ? t('lint.scanning') : t('lint.scan')}
            </Button>
            <Button
              size="small"
              onClick={() => void runLintClassify()}
              disabled={lintClassifying || classifyDisabledReason !== null}
              title={classifyDisabledReason ?? undefined}
            >
              {lintClassifying ? t('lint.classifying') : t('lint.classify')}
            </Button>
            <div className="lint-severity-group" role="group" aria-label={t('lint.severityAll')}>
              {severityButton('all', 'lint.severityAll')}
              {severityButton('high', 'lint.severityHigh')}
              {severityButton('medium', 'lint.severityMedium')}
              {severityButton('low', 'lint.severityLow')}
            </div>
            {lintReport ? (
              <span className="lint-report-time">
                {t('lint.reportAt', { time: formatTime(lintReport.generatedAt, resolvedLocale) })}
              </span>
            ) : null}
            {lintClassifyResult?.degraded ? (
              <span data-lint-degraded className="lint-warning-note">
                {t('lint.degraded')}
              </span>
            ) : null}
            {lintClassifyResult?.partial ? (
              <span data-lint-partial className="lint-warning-note">
                {t('lint.classifyPartial')}
              </span>
            ) : null}
          </>
        ) : (
          <>
            <span className="lint-radar-window-label">
              {t('writingRulesStudio.lint.radarWindowLabel', { n: radarData.windowCount })}
            </span>
            <Button
              size="small"
              appearance="secondary"
              disabled={radarLoading || !currentProject}
              data-lint-radar-rescan
              onClick={() => void runRadarScan()}
            >
              {t('writingRulesStudio.lint.radarRescanBtn')}
            </Button>
          </>
        )}
      </div>

      {viewMode === 'radar' ? (
        <div className="lint-radar-container" data-testid="lint-radar-view">
          {!currentProject ? (
            <PanelEmpty iconName="dataUsage" decorated={false} title={t('lint.noProject')} />
          ) : radarLoading ? (
            <PanelLoading rows={3} label={t('writingRulesStudio.lint.radarScanning')} />
          ) : !radarData.hasChapters ? (
            <PanelEmpty
              iconName="dataUsage"
              decorated={false}
              title={t('writingRulesStudio.lint.radarNoChapters')}
            />
          ) : radarData.spikes.length === 0 && radarData.stickies.length === 0 ? (
            <PanelEmpty
              iconName="dataUsage"
              decorated={false}
              title={t('writingRulesStudio.lint.radarEmpty')}
            />
          ) : (
            <div className="lint-radar-grid">
              <div className="lint-radar-card" data-testid="radar-spike-card">
                <h4 className="lint-radar-card-title">{t('writingRulesStudio.lint.spikeTitle')}</h4>
                <p className="lint-radar-card-desc">{t('writingRulesStudio.lint.spikeDesc')}</p>
                {radarData.spikes.length === 0 ? (
                  <span className="lint-radar-card-empty">
                    {t('writingRulesStudio.lint.radarEmpty')}
                  </span>
                ) : (
                  <div className="lint-radar-rows">
                    {radarData.spikes.map((sp) => {
                      const pct = Math.min(100, Math.round(sp.perKilo * 12));
                      return (
                        <div key={sp.word} className="lint-radar-row" data-radar-spike={sp.word}>
                          <span className="lint-radar-word">{sp.word}</span>
                          <div className="lint-radar-meter" aria-hidden="true">
                            <div
                              className="lint-radar-meter-fill is-spike"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <span className="lint-radar-stat">
                            {t('writingRulesStudio.lint.perKiloBadge', {
                              rate: sp.perKilo.toFixed(1),
                              count: sp.count,
                            })}
                          </span>
                          <Button
                            size="small"
                            appearance="subtle"
                            data-radar-locate={sp.word}
                            onClick={() => {
                              const name = sp.filePath.split(/[/\\]/).pop() || sp.filePath;
                              openFile(sp.filePath, name, sp.rawContent, {
                                reveal: { line: sp.line, column: sp.column, text: sp.word },
                              });
                            }}
                          >
                            {t('writingRulesStudio.lint.jumpToFirstHit')}
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="lint-radar-card" data-testid="radar-sticky-card">
                <h4 className="lint-radar-card-title">
                  {t('writingRulesStudio.lint.stickyTitle')}
                </h4>
                <p className="lint-radar-card-desc">
                  {t('writingRulesStudio.lint.stickyDesc', { n: radarData.windowCount })}
                </p>
                {radarData.stickies.length === 0 ? (
                  <span className="lint-radar-card-empty">
                    {t('writingRulesStudio.lint.radarEmpty')}
                  </span>
                ) : (
                  <div className="lint-radar-rows">
                    {radarData.stickies.map((st) => {
                      const pct = Math.min(
                        100,
                        Math.round((st.chapterSpread / Math.max(2, radarData.windowCount)) * 100),
                      );
                      return (
                        <div key={st.word} className="lint-radar-row" data-radar-sticky={st.word}>
                          <span className="lint-radar-word">{st.word}</span>
                          <div className="lint-radar-meter" aria-hidden="true">
                            <div className="lint-radar-meter-fill" style={{ width: `${pct}%` }} />
                          </div>
                          <span className="lint-radar-stat">
                            {t('writingRulesStudio.lint.chapterSpreadBadge', {
                              spread: st.chapterSpread,
                              total: st.totalCount,
                            })}
                          </span>
                          <Button
                            size="small"
                            appearance="subtle"
                            data-radar-locate={`sticky:${st.word}`}
                            onClick={() => {
                              const name = st.filePath.split(/[/\\]/).pop() || st.filePath;
                              openFile(st.filePath, name, st.rawContent, {
                                reveal: { line: st.line, column: st.column, text: st.word },
                              });
                            }}
                          >
                            {t('writingRulesStudio.lint.jumpToFirstHit')}
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      ) : !lintReport ? (
        <PanelEmpty
          iconName="dataUsage"
          decorated={false}
          title={currentProject ? t('lint.emptyReport') : t('lint.noProject')}
        />
      ) : (
        <div className="lint-static-scroll">
          {lintSkipped.length > 0 ? (
            <div data-lint-skipped className="lint-warning-banner">
              {t('lint.skippedSummary', { n: lintSkipped.length, reasons: skippedReasonSummary })}
            </div>
          ) : null}
          {degradedChapterTitles.length > 0 ? (
            <div data-lint-degraded-chapters className="lint-warning-banner">
              {t('lint.degradedChapters', {
                n: degradedChapterTitles.length,
                chapters: degradedChapterTitles.join('、'),
              })}
            </div>
          ) : null}

          <div className="lint-section-title">
            {t('lint.issuesTitle', { n: filteredIssues.length })}
          </div>
          {issueGroups.map((group) => {
            const verdict = verdictByRuleId.get(group.ruleId);
            const isCollapsed = Boolean(collapsedFamilies[group.ruleId]);
            const groupBodyId = `${familyBaseId}-${group.ruleId}`;
            return (
              <div key={group.ruleId}>
                <div data-lint-rule-group={group.ruleId} className="lint-rule-group-header">
                  <Tooltip label={t('writingRulesStudio.lint.familyFoldTip')}>
                    <Button
                      size="small"
                      appearance="subtle"
                      className="lint-family-toggle"
                      data-lint-family-toggle={group.ruleId}
                      aria-expanded={!isCollapsed}
                      aria-controls={!isCollapsed ? groupBodyId : undefined}
                      aria-label={t('writingRulesStudio.lint.familyFoldTip')}
                      icon={
                        <FluentIcon
                          name="chevronRight"
                          className={`lint-family-chevron${!isCollapsed ? ' is-open' : ''}`}
                        />
                      }
                      onClick={() => toggleFamilyFold(group.ruleId)}
                    />
                  </Tooltip>
                  <span className="lint-rule-group-title">{group.title}</span>
                  <span className="lint-rule-group-count">
                    {t('lint.groupCount', { n: group.issues.length })}
                  </span>
                  {verdict ? (
                    <Tooltip
                      label={
                        verdict.note ||
                        t('lint.verdictBadge', {
                          ratio: Math.round(verdict.truePositiveRatio * 100),
                        })
                      }
                    >
                      <span
                        data-lint-verdict
                        className={`lint-verdict-badge${verdict.truePositiveRatio >= 0.5 ? ' lint-verdict-badge--high' : ''}`}
                      >
                        {t('lint.verdictBadge', {
                          ratio: Math.round(verdict.truePositiveRatio * 100),
                        })}
                      </span>
                    </Tooltip>
                  ) : null}
                </div>
                <CollapseMotion visible={!isCollapsed}>
                  <div id={groupBodyId} className="lint-collapse-motion">
                    {group.issues.map((issue, index) => {
                      const chapter = chapterById.get(issue.chapterId);
                      const issueKey = `${issue.chapterId}:${issue.ruleId}:${issue.line}:${issue.column}:${index}`;
                      const pool = resolveCandidatePool(issue);
                      const step = candidateSteps[issueKey] ?? 0;
                      const shuffled =
                        pool.length >= 2
                          ? selectShuffledCandidateAtStep(
                              pool,
                              `${currentProject?.projectId ?? ''}:${issueKey}`,
                              step,
                            )
                          : null;

                      return (
                        <div
                          key={issueKey}
                          role="button"
                          tabIndex={0}
                          aria-disabled={!chapter || undefined}
                          data-lint-issue={issue.level}
                          className={`lint-issue-row${chapter ? ' is-interactive' : ''}`}
                          onClick={(e) => {
                            if ((e.target as HTMLElement).closest('button')) return;
                            void handleIssueClick(issue);
                          }}
                          onKeyDown={(e) => {
                            if ((e.target as HTMLElement).closest('button')) return;
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              void handleIssueClick(issue);
                            }
                          }}
                        >
                          <span
                            aria-hidden="true"
                            className={`lint-level-dot lint-level-dot--${issue.level}`}
                          />
                          <span className="lint-issue-locate">
                            {t('lint.locate', {
                              chapter: chapter?.title ?? issue.chapterId,
                              line: issue.line,
                            })}
                            :{issue.column}
                          </span>
                          {issue.fix && issue.fix.replacements.length > 0 ? (
                            <span
                              data-lint-suggest={
                                issue.fix.replacements[0] === '' ? 'delete' : 'replace'
                              }
                              className="lint-issue-suggest"
                            >
                              {issue.fix.replacements[0] === ''
                                ? t('lint.suggestDelete')
                                : t('lint.suggestReplace', { text: issue.fix.replacements[0] })}
                            </span>
                          ) : null}
                          {shuffled ? (
                            <span
                              className="lint-candidate-bar"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <Tooltip label={t('writingRulesStudio.lint.candidateCycleTip')}>
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  className="lint-candidate-chip"
                                  data-lint-shuffle-cycle={issueKey}
                                  onClick={() =>
                                    setCandidateSteps((prev) => ({
                                      ...prev,
                                      [issueKey]: (prev[issueKey] ?? 0) + 1,
                                    }))
                                  }
                                >
                                  {t('writingRulesStudio.lint.candidateCycleLabel', {
                                    index: shuffled.indexInRound,
                                    total: shuffled.total,
                                    word: shuffled.word,
                                  })}
                                </Button>
                              </Tooltip>
                              {chapter ? (
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  className="lint-candidate-apply-btn"
                                  data-lint-apply-candidate={issueKey}
                                  onClick={() =>
                                    setPendingCandidate({
                                      issue,
                                      chapterTitle: chapter.title,
                                      filePath: chapter.filePath,
                                      replacement: shuffled.word,
                                    })
                                  }
                                >
                                  {t('writingRulesStudio.lint.applyCandidateBtn', {
                                    word: shuffled.word,
                                  })}
                                </Button>
                              ) : null}
                            </span>
                          ) : null}
                          <span className="lint-issue-context">
                            {issue.context.before}
                            <mark className="lint-issue-mark">{issue.context.current}</mark>
                            {issue.context.after}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </CollapseMotion>
              </div>
            );
          })}
          {filteredIssues.length > MAX_RENDERED_ISSUES ? (
            <div data-lint-truncated className="lint-truncated-note">
              {t('lint.truncated', { n: filteredIssues.length })}
            </div>
          ) : null}

          {densityIssues.length > 0 ? (
            <>
              <div className="lint-section-title">
                {t('lint.densityTitle', { n: densityIssues.length })}
              </div>
              {densityIssues.map((density, index) => (
                <div
                  key={`${density.chapterId}:${density.ruleId}:${index}`}
                  className="lint-density-row"
                >
                  <span className="lint-density-rule">{density.ruleId}</span>
                  <span>
                    {t('lint.densityRow', {
                      hits: density.hits,
                      perKilo: density.perKilo.toFixed(1),
                    })}
                  </span>
                  <span className="lint-density-sample">{density.samples[0] ?? ''}</span>
                </div>
              ))}
            </>
          ) : null}

          {/* ── 机械修复区（fixability:auto；确认流 = R4「不静默改稿」）── */}
          <div className="lint-section-title lint-section-title--spaced">
            {t('lint.fixesTitle')}
          </div>
          {patchesByChapter.length === 0 ? (
            <div className="lint-fix-empty">{t('lint.noFixes')}</div>
          ) : (
            <>
              {patchesByChapter.map(([chapterId, patches]) => {
                const chapter = chapterById.get(chapterId);
                const deletions = patches.filter(isDeletionPatch).length;
                const checked = lintSelectedChapterIds.includes(chapterId);
                return (
                  <div key={chapterId} className="lint-fix-group">
                    <Checkbox
                      checked={checked}
                      onChange={() => toggleLintChapterSelected(chapterId)}
                      data-lint-chapter-check={chapterId}
                      label={
                        <span className="lint-fix-label">
                          <span className="lint-fix-label-title">
                            {chapter?.title ?? chapterId}
                          </span>
                          <span className="lint-fix-label-count">
                            {t('lint.fixPatchCount', { n: patches.length, del: deletions })}
                          </span>
                        </span>
                      }
                    />
                    {patches.map((patch, index) => (
                      <div
                        key={`${patch.ruleId}:${patch.span.line}:${patch.span.column}:${index}`}
                        className="lint-fix-patch-row"
                      >
                        <span
                          data-lint-fix-kind={isDeletionPatch(patch) ? 'delete' : 'replace'}
                          className={`lint-fix-kind${isDeletionPatch(patch) ? ' lint-fix-kind--delete' : ''}`}
                        >
                          {isDeletionPatch(patch) ? t('lint.fixDelete') : t('lint.fixReplace')}
                        </span>
                        <span>{patch.ruleId}</span>
                        <span className="lint-fix-span">
                          L{patch.span.line}:C{patch.span.column}
                        </span>
                      </div>
                    ))}
                  </div>
                );
              })}
              <div className="lint-fix-actions">
                <Button
                  size="small"
                  appearance="primary"
                  onClick={() => setLintConfirmOpen(true)}
                  disabled={lintApplying || selectedChapters.length === 0}
                >
                  {t('lint.applyFix')}
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {/* ── 批量机械修复应用确认弹层 ── */}
      <Dialog
        open={lintConfirmOpen}
        modalType="alert"
        {...lintConfirmMotion.dialog}
        onOpenChange={(_, data) => {
          if (!data.open) setLintConfirmOpen(false);
        }}
      >
        <DialogSurface
          layer="confirm"
          data-lint-confirm
          aria-label={t('lint.confirmTitle')}
          {...lintConfirmMotion.surface}
        >
          <DialogBody>
            <DialogTitle>{t('lint.confirmTitle')}</DialogTitle>
            <DialogContent>
              <div className="lint-confirm-lead">{t('lint.confirmBody')}</div>
              {selectedChapters.map(([chapterId, patches]) => {
                const chapter = chapterById.get(chapterId);
                const deletions = patches.filter(isDeletionPatch).length;
                return (
                  <div
                    key={chapterId}
                    data-lint-confirm-chapter={chapterId}
                    className="lint-confirm-chapter"
                  >
                    <span>
                      {t('lint.confirmChapter', {
                        chapter: chapter?.title ?? chapterId,
                        n: patches.length,
                      })}
                    </span>
                    {deletions > 0 ? (
                      <span className="lint-confirm-deletions">
                        {t('lint.confirmDeletions', { n: deletions })}
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </DialogContent>
            <DialogActions>
              <Button ref={cancelConfirmRef} onClick={() => setLintConfirmOpen(false)}>
                {t('lint.cancel')}
              </Button>
              <Button
                appearance="primary"
                data-lint-confirm-apply
                disabled={lintApplying}
                onClick={() => void runLintApplyFix()}
              >
                {lintApplying ? t('lint.applying') : t('lint.confirm')}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      {/* ── 单条洗牌候选词显式确认弹层（ADR-3：显式确认前绝不静默改稿）── */}
      <Dialog
        open={pendingCandidate !== null}
        modalType="alert"
        {...candidateConfirmMotion.dialog}
        onOpenChange={(_, data) => {
          if (!data.open) setPendingCandidate(null);
        }}
      >
        <DialogSurface
          layer="confirm"
          data-lint-candidate-confirm
          aria-label={t('lint.confirmTitle')}
          {...candidateConfirmMotion.surface}
        >
          <DialogBody>
            <DialogTitle>{t('lint.confirmTitle')}</DialogTitle>
            <DialogContent>
              {pendingCandidate ? (
                <div className="lint-candidate-dialog-body">
                  <div>
                    {pendingCandidate.chapterTitle} · L{pendingCandidate.issue.line}:C
                    {pendingCandidate.issue.column}
                  </div>
                  <div>
                    <span>「{pendingCandidate.issue.match}」</span>
                    <span> → </span>
                    <strong>「{pendingCandidate.replacement}」</strong>
                  </div>
                </div>
              ) : null}
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setPendingCandidate(null)}>{t('lint.cancel')}</Button>
              <Button
                appearance="primary"
                data-lint-candidate-confirm-apply
                disabled={applyingCandidate}
                onClick={() => void handleConfirmSingleCandidate()}
              >
                {applyingCandidate ? t('lint.applying') : t('lint.confirm')}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </div>
  );
}
