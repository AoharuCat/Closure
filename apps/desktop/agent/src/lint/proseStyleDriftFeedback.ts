import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  shouldExcludeChapterFromTrack,
  writingRulesConfigSchema,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { loadDualTrackChapterRecordsSync } from '../writing-rules/dualTrackCanonIsolation';
import { loadChapterRuleOverridesMapSync } from '../writing-rules/projectRulesLoader';

export type StyleDriftBaselineSource =
  | 'style_card_section_2'
  | 'style_stats_object'
  | 'writing_rules_calibration'
  | 'rolling_first_3_chapters';

export interface StyleDriftBaseline {
  source: 'style_card_section_2' | 'style_stats_object';
  baselineSource?: StyleDriftBaselineSource;
  clauseMeanLength: number;
  clauseMedianLength: number;
  paragraphMeanLength: number;
  singleSentenceRatio: number;
  dialogueLineRatio: number;
  punctuationPerKilo: {
    exclamation: number;
    question: number;
    ellipsis: number;
    dash: number;
  };
}

export interface ChapterStyleDriftSample {
  chapterId: string;
  recordedAt: string;
  visibleChars: number;
  clauseMeanLength: number;
  clauseMedianLength: number;
  paragraphMeanLength: number;
  singleSentenceRatio: number;
  dialogueLineRatio: number;
  punctuationPerKilo: {
    exclamation: number;
    question: number;
    ellipsis: number;
    dash: number;
  };
  burstinessCv: number;
  mtld: number;
  purpleProseRiskScore: number;
  summaryTailRatio: number;
}

export interface StyleDriftDeltas {
  clauseMeanLengthDeltaRatio: number;
  paragraphMeanLengthDeltaRatio: number;
  dialogueLineRatioDelta: number;
  singleSentenceRatioDelta: number;
  exclamationPerKiloDelta: number;
  questionPerKiloDelta: number;
  ellipsisPerKiloDelta: number;
  dashPerKiloDelta: number;
}

export interface FiveChapterDriftReport {
  windowSize: number;
  chaptersEvaluated: string[];
  hasStyleCardBaseline: boolean;
  baselineSource?: StyleDriftBaselineSource;
  /** 0..100 composite style drift distance relative to resolved style baseline. */
  driftScore: number;
  status: 'aligned' | 'mild_drift' | 'significant_drift' | 'no_baseline';
  baseline: StyleDriftBaseline | null;
  windowAverages: {
    clauseMeanLength: number;
    paragraphMeanLength: number;
    dialogueLineRatio: number;
    singleSentenceRatio: number;
    burstinessCv: number;
    mtld: number;
    purpleProseRiskScore: number;
  };
  deltas: StyleDriftDeltas | null;
  warnings: string[];
}

function round3(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

const DIALOGUE_RATIO_BY_TIER: Record<string, number> = {
  sparse: 0.15,
  balanced: 0.3,
  dialogue_driven: 0.48,
  pure_dialogue_stage: 0.68,
};

/**
 * Derive a numeric drift baseline from `settings/writing-rules.json` (`proseScaleCalibration` +
 * `cameraDiscipline`) when `settings/style.md` §② is absent.
 */
export function deriveBaselineFromWritingRules(
  rules: Partial<WritingRulesConfig> | null | undefined,
): StyleDriftBaseline | null {
  if (!rules || typeof rules !== 'object') return null;
  const cal = rules.proseScaleCalibration;
  const cam = rules.cameraDiscipline;
  const hasCalibration = Boolean(
    cal &&
      (cal.expressionLight ||
        cal.targetProjection?.cadence ||
        cal.targetProjection?.distance ||
        cal.targetProjection?.thickness ||
        (cal.primaryRulers && cal.primaryRulers.length > 0) ||
        cal.guardrailRuler),
  );
  const hasCameraCustomization = Boolean(
    cam &&
      ((cam.dialogue?.dialogueRatioTier && cam.dialogue.dialogueRatioTier !== 'balanced') ||
        cam.dialogue?.banNarrativeEmDash === true ||
        (cam.pacing?.expansion && cam.pacing.expansion !== 'standard_unfold')),
  );
  if (!hasCalibration && !hasCameraCustomization) return null;

  let clauseMean = 15;
  let clauseMedian = 13;
  let paragraphMean = 85;
  let singleSentenceRatio = 0.22;

  switch (cal?.expressionLight) {
    case 'popular_clarity':
      clauseMean = 13;
      clauseMedian = 11;
      paragraphMean = 65;
      singleSentenceRatio = 0.3;
      break;
    case 'literary_resonance':
      clauseMean = 18;
      clauseMedian = 15;
      paragraphMean = 115;
      singleSentenceRatio = 0.14;
      break;
    case 'dramatic_immersion':
    default:
      break;
  }

  if (cal?.targetProjection?.thickness === 'single_direct') {
    clauseMean = Math.max(9, clauseMean - 1.5);
    paragraphMean = Math.max(45, paragraphMean - 10);
  } else if (cal?.targetProjection?.thickness === 'layered_subtext') {
    clauseMean += 2;
    paragraphMean += 15;
  }

  const dialogueTier = cam?.dialogue?.dialogueRatioTier ?? 'balanced';
  const dialogueLineRatio = DIALOGUE_RATIO_BY_TIER[dialogueTier] ?? 0.3;

  const cadence = cal?.targetProjection?.cadence;
  const punct =
    cadence === 'steady_cool'
      ? { exclamation: 1.5, question: 3.0, ellipsis: 1.5, dash: 1.5 }
      : cadence === 'dynamic_surge'
        ? { exclamation: 5.0, question: 4.5, ellipsis: 3.0, dash: 2.5 }
        : { exclamation: 3.0, question: 4.0, ellipsis: 2.5, dash: 2.0 };
  if (cam?.dialogue?.banNarrativeEmDash === true) {
    punct.dash = 0;
  }

  return {
    source: 'style_stats_object',
    baselineSource: 'writing_rules_calibration',
    clauseMeanLength: round3(clauseMean, 2),
    clauseMedianLength: round3(clauseMedian, 2),
    paragraphMeanLength: round3(paragraphMean, 2),
    singleSentenceRatio: round3(singleSentenceRatio, 4),
    dialogueLineRatio: round3(dialogueLineRatio, 4),
    punctuationPerKilo: punct,
  };
}

export function loadWritingRulesBaselineSync(
  projectPath?: string | null,
  rulesConfig?: Partial<WritingRulesConfig> | null,
): StyleDriftBaseline | null {
  if (rulesConfig) {
    const derived = deriveBaselineFromWritingRules(rulesConfig);
    if (derived) return derived;
  }
  if (!projectPath || !projectPath.trim()) return null;
  const rulesPath = path.join(projectPath, 'settings', 'writing-rules.json');
  if (!existsSync(rulesPath)) return null;
  try {
    const parsed = writingRulesConfigSchema.safeParse(JSON.parse(readFileSync(rulesPath, 'utf-8')));
    return parsed.success ? deriveBaselineFromWritingRules(parsed.data) : null;
  } catch {
    return null;
  }
}

/**
 * Lock a rolling baseline from the arithmetic mean of the first `minChapters` (default 3) written
 * chapters when neither `settings/style.md` §② nor `settings/writing-rules.json` provides one.
 */
export function deriveBaselineFromInitialChapters(
  samples: readonly ChapterStyleDriftSample[],
  minChapters = 3,
): StyleDriftBaseline | null {
  if (samples.length < minChapters) return null;
  const head = samples.slice(0, minChapters);
  const avg = (pick: (s: ChapterStyleDriftSample) => number, digits = 3): number =>
    round3(head.reduce((sum, s) => sum + pick(s), 0) / head.length, digits);
  return {
    source: 'style_stats_object',
    baselineSource: 'rolling_first_3_chapters',
    clauseMeanLength: avg((s) => s.clauseMeanLength, 2),
    clauseMedianLength: avg((s) => s.clauseMedianLength, 2),
    paragraphMeanLength: avg((s) => s.paragraphMeanLength, 2),
    singleSentenceRatio: avg((s) => s.singleSentenceRatio, 4),
    dialogueLineRatio: avg((s) => s.dialogueLineRatio, 4),
    punctuationPerKilo: {
      exclamation: avg((s) => s.punctuationPerKilo.exclamation, 2),
      question: avg((s) => s.punctuationPerKilo.question, 2),
      ellipsis: avg((s) => s.punctuationPerKilo.ellipsis, 2),
      dash: avg((s) => s.punctuationPerKilo.dash, 2),
    },
  };
}

export function normalizeDriftChapterId(chapterId: string): string {
  return chapterId.trim().replace(/\.md$/i, '');
}

/**
 * Collect normalized IDs of `adult_only` / `internal_unlocked` chapters so public-track
 * drift computation (`!allowAdult`) excludes them fail-closed before windowing or baseline lock.
 */
export function collectExcludedAdultChapterIdsSync(
  projectPath: string,
  artifacts?: Readonly<Record<string, unknown>>,
  extraExcluded?: ReadonlySet<string>,
): Set<string> {
  const excluded = new Set<string>();
  if (extraExcluded) {
    for (const id of extraExcluded) {
      const norm = normalizeDriftChapterId(id);
      if (norm) excluded.add(norm);
    }
  }
  try {
    const records = loadDualTrackChapterRecordsSync(projectPath, artifacts, {
      includeBodies: false,
    });
    for (const ch of records) {
      if (shouldExcludeChapterFromTrack(ch, 'dual_track_public')) {
        const norm = normalizeDriftChapterId(ch.id);
        if (norm) excluded.add(norm);
      }
    }
  } catch {
    // Keep any already-collected exclusions on unreadable project metadata
  }
  try {
    const overrides = loadChapterRuleOverridesMapSync(projectPath);
    for (const [key, ov] of Object.entries(overrides)) {
      if (
        ov?.distributionPolicy &&
        shouldExcludeChapterFromTrack(ov.distributionPolicy, 'dual_track_public')
      ) {
        const norm = normalizeDriftChapterId(key);
        if (norm) excluded.add(norm);
      }
    }
  } catch {
    // Ignore unreadable parsed chapter override map
  }
  const overridesPath = path.join(projectPath, 'settings', 'chapter-rule-overrides.json');
  if (existsSync(overridesPath)) {
    try {
      const raw = JSON.parse(readFileSync(overridesPath, 'utf-8')) as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
          if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
          const rec = val as Record<string, unknown>;
          const policy =
            rec.distributionPolicy && typeof rec.distributionPolicy === 'object'
              ? (rec.distributionPolicy as Record<string, unknown>)
              : rec;
          if (shouldExcludeChapterFromTrack(policy, 'dual_track_public')) {
            const norm = normalizeDriftChapterId(key);
            if (norm) excluded.add(norm);
          }
        }
      }
    } catch {
      // Ignore unreadable raw chapter override file
    }
  }
  return excluded;
}

/** Filter drift ledger entries for the active rating track (fail-closed: excludes adult chapters unless `allowAdult === true`). */
export function filterVisibleDriftEntriesSync(
  entries: readonly ChapterStyleDriftSample[],
  options: {
    projectPath: string;
    allowAdult?: boolean;
    artifacts?: Readonly<Record<string, unknown>>;
    excludedChapterIds?: ReadonlySet<string>;
  },
): ChapterStyleDriftSample[] {
  if (options.allowAdult === true) return [...entries];
  const excluded = collectExcludedAdultChapterIdsSync(
    options.projectPath,
    options.artifacts,
    options.excludedChapterIds,
  );
  if (excluded.size === 0) return [...entries];
  return entries.filter((e) => !excluded.has(normalizeDriftChapterId(e.chapterId)));
}

const BASELINE_SOURCE_LABELS: Record<StyleDriftBaselineSource, string> = {
  style_card_section_2: '风格卡§②基准',
  style_stats_object: '统计基准',
  writing_rules_calibration: '写作规则标尺基准',
  rolling_first_3_chapters: '前三章锁定基准',
};

/**
 * Format a concise corrective style-drift notice for writer or prose-auditor prompts.
 * Returns `''` when status is healthy (`aligned`) or `no_baseline`.
 */
export function formatStyleDriftCorrectionNotice(
  report: FiveChapterDriftReport,
  audience: 'writer' | 'auditor',
): string {
  if (report.status !== 'mild_drift' && report.status !== 'significant_drift') return '';
  const severity = report.status === 'significant_drift' ? '显著漂移' : '轻度漂移';
  const srcKey: StyleDriftBaselineSource =
    report.baselineSource ??
    report.baseline?.baselineSource ??
    report.baseline?.source ??
    'style_stats_object';
  const srcLabel = BASELINE_SOURCE_LABELS[srcKey];
  const bullets: string[] = [...report.warnings];

  if (bullets.length === 0 && report.deltas && report.baseline) {
    const d = report.deltas;
    if (Math.abs(d.clauseMeanLengthDeltaRatio) >= 0.15) {
      bullets.push(
        `平均分句长较基准${d.clauseMeanLengthDeltaRatio > 0 ? '拉长' : '缩短'} ${Math.round(Math.abs(d.clauseMeanLengthDeltaRatio) * 100)}%（${report.windowAverages.clauseMeanLength} vs ${report.baseline.clauseMeanLength} 字）`,
      );
    }
    if (Math.abs(d.paragraphMeanLengthDeltaRatio) >= 0.2) {
      bullets.push(
        `平均段长较基准${d.paragraphMeanLengthDeltaRatio > 0 ? '偏厚重' : '偏碎片化'} ${Math.round(Math.abs(d.paragraphMeanLengthDeltaRatio) * 100)}%（${report.windowAverages.paragraphMeanLength} vs ${report.baseline.paragraphMeanLength} 字）`,
      );
    }
    if (Math.abs(d.dialogueLineRatioDelta) >= 0.1) {
      bullets.push(
        `对话行占比${d.dialogueLineRatioDelta > 0 ? '偏高' : '偏低'}（${Math.round(report.windowAverages.dialogueLineRatio * 100)}% vs 基准 ${Math.round(report.baseline.dialogueLineRatio * 100)}%）`,
      );
    }
    if (Math.abs(d.exclamationPerKiloDelta) >= 3 || Math.abs(d.ellipsisPerKiloDelta) >= 3) {
      bullets.push(
        `标点节奏偏移（叹号差 ${d.exclamationPerKiloDelta}/千字，省略号差 ${d.ellipsisPerKiloDelta}/千字）`,
      );
    }
  }
  if (bullets.length === 0) {
    bullets.push(`综合文风偏离分 ${report.driftScore}/100，句段长度与标点密度已偏离${srcLabel}`);
  }

  const header =
    audience === 'writer'
      ? `【近 ${report.chaptersEvaluated.length} 章文风漂移纠偏（${severity} ${report.driftScore}/100 · 依据${srcLabel}）】`
      : `【近 ${report.chaptersEvaluated.length} 章文风漂移基线提示（${severity} ${report.driftScore}/100 · 依据${srcLabel}）】`;
  const action =
    audience === 'writer'
      ? '请在本章写作中主动回拉上述偏离维度，避免继续滑向失衡句段或过密/过疏对话。'
      : '请核查本章正文是否已主动纠偏上述近章漂移趋势，若继续放大偏离请指出具体段落。';

  return `${header}\n${bullets
    .slice(0, 4)
    .map((b) => `- ${b}`)
    .join('\n')}\n- ${action}`;
}
