/**
 * Wave 19A: 5-Chapter Sliding-Window Style Drift Computation & Atomic Ledger
 * (`proseStyleDriftLedger.ts`)
 *
 * Computes 5-chapter sliding-window style drift against `settings/style.md` §② `StyleStats`,
 * persisted atomically to `.closure/lint/drift-ledger.json`.
 *
 * Security & Permission Boundaries:
 * - Short-circuits `00000` showcase sandbox BEFORE any disk reads or writes.
 * - Gates all disk writes strictly via `isAuthorizedExecutionMode(permissionMode)`
 *   (`execution` ≡ `auto` only; `readonly` / `discussion` / `suggest` never write disk).
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  normalizeSettingMdContent,
  WORKSPACE_DIRECTORY_NAME,
  type StyleStats,
} from '@closure/shared-contracts';
import { computeStyleStats } from '@closure/shared-contracts/agent-tools';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';
import { isAuthorizedExecutionMode, type SessionPermissionMode } from '../runtime/toolPolicy';
import { parseStyleSections } from '../tool/style-card';
import { computeLiteraryStylometrics } from './literaryStylometrics';

export const DRIFT_LEDGER_VERSION = 1 as const;
export const DEFAULT_DRIFT_WINDOW_SIZE = 5;
const MAX_LEDGER_ENTRIES = 60;

export interface StyleDriftBaseline {
  source: 'style_card_section_2' | 'style_stats_object';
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

export interface StyleDriftLedger {
  version: typeof DRIFT_LEDGER_VERSION;
  updatedAt: string;
  entries: ChapterStyleDriftSample[];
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
  /** 0..100 composite style drift distance relative to settings/style.md §② baseline. */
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

export interface EvaluateFiveChapterDriftInput {
  chapterId: string;
  text: string;
  projectPath?: string | null;
  styleCardBody?: string;
  styleStatsBaseline?: StyleStats;
  historySamples?: readonly ChapterStyleDriftSample[];
  windowSize?: number;
  recordedAt?: string;
  isShowcaseSandbox?: boolean;
}

export interface RecordChapterDriftLedgerInput extends EvaluateFiveChapterDriftInput {
  projectPath: string;
  permissionMode?: SessionPermissionMode;
}

export interface RecordChapterDriftLedgerResult {
  written: boolean;
  skippedReason?:
    | 'showcase_sandbox'
    | 'readonly_mode'
    | 'unauthorized_mode'
    | 'empty_text'
    | 'invalid_path'
    | 'project_dir_missing';
  ledgerPath: string;
  ledger: StyleDriftLedger;
  sample: ChapterStyleDriftSample;
  report: FiveChapterDriftReport;
}

function roundNum(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function driftLedgerPath(projectPath: string): string {
  return path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'lint', 'drift-ledger.json');
}

export function baselineFromStyleStats(stats: StyleStats): StyleDriftBaseline {
  return {
    source: 'style_stats_object',
    clauseMeanLength: stats.clause.meanLength,
    clauseMedianLength: stats.clause.medianLength,
    paragraphMeanLength: stats.paragraph.meanLength,
    singleSentenceRatio: stats.paragraph.singleSentenceRatio,
    dialogueLineRatio: stats.dialogueLineRatio,
    punctuationPerKilo: { ...stats.punctuationPerKilo },
  };
}

/**
 * Parse `settings/style.md` §② (`stats` rendered by `renderStyleStatsBlock`) into a numeric baseline.
 */
export function parseStyleStatsBaselineFromStyleCard(
  styleCardBody: string | undefined,
): StyleDriftBaseline | null {
  if (!styleCardBody || !styleCardBody.trim()) return null;
  const normalized = (normalizeSettingMdContent(styleCardBody) ?? styleCardBody).replace(
    /^---\n[\s\S]*?\n---\n?/,
    '',
  );
  const sections = parseStyleSections(normalized);
  const statsSec = sections.find((s) => s.key === 'stats');
  if (!statsSec || !statsSec.content.trim()) return null;
  const text = statsSec.content;

  const numMatch = (re: RegExp): number | null => {
    const m = re.exec(text);
    if (!m || !m[1]) return null;
    const v = Number.parseFloat(m[1]);
    return Number.isFinite(v) ? v : null;
  };

  const clauseMedianLength = numMatch(/中位\s*([0-9]+(?:\.[0-9]+)?)\s*字/);
  const clauseMeanLength = numMatch(/平均\s*([0-9]+(?:\.[0-9]+)?)\s*字/);
  const paragraphMeanLength = numMatch(/平均段长\s*([0-9]+(?:\.[0-9]+)?)\s*字/);
  const singlePct = numMatch(/单句成段\s*([0-9]+(?:\.[0-9]+)?)%/);
  const dialoguePct = numMatch(/对话行占比[^：:\n]*[：:]\s*([0-9]+(?:\.[0-9]+)?)%/);
  const exclamation = numMatch(/叹号\s*([0-9]+(?:\.[0-9]+)?)/);
  const question = numMatch(/问号\s*([0-9]+(?:\.[0-9]+)?)/);
  const ellipsis = numMatch(/省略号\s*([0-9]+(?:\.[0-9]+)?)/);
  const dash = numMatch(/破折号\s*([0-9]+(?:\.[0-9]+)?)/);

  if (clauseMeanLength === null && paragraphMeanLength === null && dialoguePct === null) {
    return null;
  }

  return {
    source: 'style_card_section_2',
    clauseMeanLength: clauseMeanLength ?? clauseMedianLength ?? 14,
    clauseMedianLength: clauseMedianLength ?? clauseMeanLength ?? 12,
    paragraphMeanLength: paragraphMeanLength ?? 80,
    singleSentenceRatio: singlePct !== null ? roundNum(singlePct / 100, 4) : 0.25,
    dialogueLineRatio: dialoguePct !== null ? roundNum(dialoguePct / 100, 4) : 0.3,
    punctuationPerKilo: {
      exclamation: exclamation ?? 0,
      question: question ?? 0,
      ellipsis: ellipsis ?? 0,
      dash: dash ?? 0,
    },
  };
}

export function loadStyleCardBaselineSync(
  projectPath?: string | null,
  styleCardBody?: string,
  styleStatsBaseline?: StyleStats,
): StyleDriftBaseline | null {
  if (styleStatsBaseline) return baselineFromStyleStats(styleStatsBaseline);
  if (styleCardBody) return parseStyleStatsBaselineFromStyleCard(styleCardBody);
  if (!projectPath || !projectPath.trim()) return null;
  const stylePath = path.join(projectPath, 'settings', 'style.md');
  if (!existsSync(stylePath)) return null;
  try {
    return parseStyleStatsBaselineFromStyleCard(readFileSync(stylePath, 'utf-8'));
  } catch {
    return null;
  }
}

export function buildChapterStyleDriftSample(
  chapterId: string,
  text: string,
  recordedAt = new Date().toISOString(),
): ChapterStyleDriftSample {
  const stats = computeStyleStats(text);
  const stylo = computeLiteraryStylometrics(text);
  return {
    chapterId,
    recordedAt,
    visibleChars: stats.totalChars,
    clauseMeanLength: stats.clause.meanLength,
    clauseMedianLength: stats.clause.medianLength,
    paragraphMeanLength: stats.paragraph.meanLength,
    singleSentenceRatio: stats.paragraph.singleSentenceRatio,
    dialogueLineRatio: stats.dialogueLineRatio,
    punctuationPerKilo: { ...stats.punctuationPerKilo },
    burstinessCv: stylo.burstiness.cv,
    mtld: stylo.lexicalDiversity.mtld,
    purpleProseRiskScore: stylo.modifierLoad.purpleProseRiskScore,
    summaryTailRatio: stylo.paragraphTailSummary.summaryTailRatio,
  };
}

export function readDriftLedgerSync(projectPath: string): StyleDriftLedger {
  const empty: StyleDriftLedger = {
    version: DRIFT_LEDGER_VERSION,
    updatedAt: '',
    entries: [],
  };
  if (!projectPath || !projectPath.trim()) return empty;
  const filePath = driftLedgerPath(projectPath);
  if (!existsSync(filePath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const obj = parsed as Record<string, unknown>;
    const rawEntries = Array.isArray(obj.entries) ? obj.entries : [];
    const entries: ChapterStyleDriftSample[] = [];
    for (const item of rawEntries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      if (typeof row.chapterId !== 'string' || !row.chapterId.trim()) continue;
      const punct = (row.punctuationPerKilo ?? {}) as Record<string, unknown>;
      entries.push({
        chapterId: row.chapterId,
        recordedAt: typeof row.recordedAt === 'string' ? row.recordedAt : '',
        visibleChars: typeof row.visibleChars === 'number' ? row.visibleChars : 0,
        clauseMeanLength: typeof row.clauseMeanLength === 'number' ? row.clauseMeanLength : 0,
        clauseMedianLength: typeof row.clauseMedianLength === 'number' ? row.clauseMedianLength : 0,
        paragraphMeanLength:
          typeof row.paragraphMeanLength === 'number' ? row.paragraphMeanLength : 0,
        singleSentenceRatio:
          typeof row.singleSentenceRatio === 'number' ? row.singleSentenceRatio : 0,
        dialogueLineRatio: typeof row.dialogueLineRatio === 'number' ? row.dialogueLineRatio : 0,
        punctuationPerKilo: {
          exclamation: typeof punct.exclamation === 'number' ? punct.exclamation : 0,
          question: typeof punct.question === 'number' ? punct.question : 0,
          ellipsis: typeof punct.ellipsis === 'number' ? punct.ellipsis : 0,
          dash: typeof punct.dash === 'number' ? punct.dash : 0,
        },
        burstinessCv: typeof row.burstinessCv === 'number' ? row.burstinessCv : 0,
        mtld: typeof row.mtld === 'number' ? row.mtld : 0,
        purpleProseRiskScore:
          typeof row.purpleProseRiskScore === 'number' ? row.purpleProseRiskScore : 0,
        summaryTailRatio: typeof row.summaryTailRatio === 'number' ? row.summaryTailRatio : 0,
      });
    }
    return {
      version: DRIFT_LEDGER_VERSION,
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
      entries,
    };
  } catch {
    return empty;
  }
}

function mergeChapterIntoWindow(
  history: readonly ChapterStyleDriftSample[],
  current: ChapterStyleDriftSample,
  windowSize: number,
): ChapterStyleDriftSample[] {
  const filtered = history.filter((e) => e.chapterId !== current.chapterId);
  return [...filtered, current].slice(-Math.max(1, windowSize));
}

export function computeDriftReportFromWindow(
  windowSamples: readonly ChapterStyleDriftSample[],
  baseline: StyleDriftBaseline | null,
  windowSize: number,
): FiveChapterDriftReport {
  const n = Math.max(1, windowSamples.length);
  const avg = (pick: (s: ChapterStyleDriftSample) => number): number =>
    roundNum(windowSamples.reduce((sum, s) => sum + pick(s), 0) / n, 3);

  const windowAverages = {
    clauseMeanLength: avg((s) => s.clauseMeanLength),
    paragraphMeanLength: avg((s) => s.paragraphMeanLength),
    dialogueLineRatio: avg((s) => s.dialogueLineRatio),
    singleSentenceRatio: avg((s) => s.singleSentenceRatio),
    burstinessCv: avg((s) => s.burstinessCv),
    mtld: avg((s) => s.mtld),
    purpleProseRiskScore: avg((s) => s.purpleProseRiskScore),
  };

  if (!baseline) {
    return {
      windowSize,
      chaptersEvaluated: windowSamples.map((s) => s.chapterId),
      hasStyleCardBaseline: false,
      driftScore: 0,
      status: 'no_baseline',
      baseline: null,
      windowAverages,
      deltas: null,
      warnings: [],
    };
  }

  const avgExcl = avg((s) => s.punctuationPerKilo.exclamation);
  const avgQuest = avg((s) => s.punctuationPerKilo.question);
  const avgEllip = avg((s) => s.punctuationPerKilo.ellipsis);
  const avgDash = avg((s) => s.punctuationPerKilo.dash);
  const clauseDenom = Math.max(4, baseline.clauseMeanLength);
  const paraDenom = Math.max(20, baseline.paragraphMeanLength);

  const deltas: StyleDriftDeltas = {
    clauseMeanLengthDeltaRatio: roundNum(
      (windowAverages.clauseMeanLength - baseline.clauseMeanLength) / clauseDenom,
      3,
    ),
    paragraphMeanLengthDeltaRatio: roundNum(
      (windowAverages.paragraphMeanLength - baseline.paragraphMeanLength) / paraDenom,
      3,
    ),
    dialogueLineRatioDelta: roundNum(
      windowAverages.dialogueLineRatio - baseline.dialogueLineRatio,
      3,
    ),
    singleSentenceRatioDelta: roundNum(
      windowAverages.singleSentenceRatio - baseline.singleSentenceRatio,
      3,
    ),
    exclamationPerKiloDelta: roundNum(avgExcl - baseline.punctuationPerKilo.exclamation, 2),
    questionPerKiloDelta: roundNum(avgQuest - baseline.punctuationPerKilo.question, 2),
    ellipsisPerKiloDelta: roundNum(avgEllip - baseline.punctuationPerKilo.ellipsis, 2),
    dashPerKiloDelta: roundNum(avgDash - baseline.punctuationPerKilo.dash, 2),
  };

  const clauseDrift = Math.min(30, Math.abs(deltas.clauseMeanLengthDeltaRatio) * 55);
  const paraDrift = Math.min(25, Math.abs(deltas.paragraphMeanLengthDeltaRatio) * 40);
  const dialogueDrift = Math.min(20, Math.abs(deltas.dialogueLineRatioDelta) * 55);
  const singleDrift = Math.min(10, Math.abs(deltas.singleSentenceRatioDelta) * 35);
  const punctDeltaMag =
    Math.abs(deltas.exclamationPerKiloDelta) +
    Math.abs(deltas.ellipsisPerKiloDelta) +
    Math.abs(deltas.dashPerKiloDelta);
  const punctDrift = Math.min(15, punctDeltaMag * 1.1);

  const driftScore = Math.max(
    0,
    Math.min(100, Math.round(clauseDrift + paraDrift + dialogueDrift + singleDrift + punctDrift)),
  );

  const warnings: string[] = [];
  if (Math.abs(deltas.clauseMeanLengthDeltaRatio) >= 0.28) {
    const dir = deltas.clauseMeanLengthDeltaRatio > 0 ? '拉长' : '缩短';
    warnings.push(
      `近 ${windowSamples.length} 章平均分句长较风格卡基准${dir} ${Math.round(Math.abs(deltas.clauseMeanLengthDeltaRatio) * 100)}%（${windowAverages.clauseMeanLength} vs ${baseline.clauseMeanLength} 字）`,
    );
  }
  if (Math.abs(deltas.paragraphMeanLengthDeltaRatio) >= 0.35) {
    const dir = deltas.paragraphMeanLengthDeltaRatio > 0 ? '变厚重' : '碎片化';
    warnings.push(
      `近 ${windowSamples.length} 章平均段长较风格卡基准${dir} ${Math.round(Math.abs(deltas.paragraphMeanLengthDeltaRatio) * 100)}%（${windowAverages.paragraphMeanLength} vs ${baseline.paragraphMeanLength} 字）`,
    );
  }
  if (Math.abs(deltas.dialogueLineRatioDelta) >= 0.18) {
    const dir = deltas.dialogueLineRatioDelta > 0 ? '偏高' : '偏低';
    warnings.push(
      `近 ${windowSamples.length} 章对话行占比${dir}（${Math.round(windowAverages.dialogueLineRatio * 100)}% vs 基准 ${Math.round(baseline.dialogueLineRatio * 100)}%）`,
    );
  }
  if (Math.abs(deltas.exclamationPerKiloDelta) >= 6 || Math.abs(deltas.ellipsisPerKiloDelta) >= 6) {
    warnings.push(
      `近 ${windowSamples.length} 章标点节奏相对风格卡明显漂移（叹号差 ${deltas.exclamationPerKiloDelta}/千字，省略号差 ${deltas.ellipsisPerKiloDelta}/千字）`,
    );
  }

  const status: FiveChapterDriftReport['status'] =
    driftScore >= 42 ? 'significant_drift' : driftScore >= 22 ? 'mild_drift' : 'aligned';

  return {
    windowSize,
    chaptersEvaluated: windowSamples.map((s) => s.chapterId),
    hasStyleCardBaseline: true,
    driftScore,
    status,
    baseline,
    windowAverages,
    deltas,
    warnings,
  };
}

/**
 * Pure read-only 5-chapter sliding-window style drift evaluation (never writes disk).
 */
export function evaluateFiveChapterStyleDrift(input: EvaluateFiveChapterDriftInput): {
  sample: ChapterStyleDriftSample;
  report: FiveChapterDriftReport;
} {
  const windowSize = Math.max(
    1,
    Math.min(20, Math.trunc(input.windowSize ?? DEFAULT_DRIFT_WINDOW_SIZE)),
  );
  const sample = buildChapterStyleDriftSample(input.chapterId, input.text, input.recordedAt ?? '');
  const sandboxed =
    Boolean(input.projectPath) &&
    isShowcaseSandboxPath(input.projectPath!, input.isShowcaseSandbox);
  const history =
    input.historySamples ??
    (input.projectPath && !sandboxed ? readDriftLedgerSync(input.projectPath).entries : []);
  const baseline = loadStyleCardBaselineSync(
    sandboxed ? undefined : input.projectPath,
    input.styleCardBody,
    input.styleStatsBaseline,
  );
  const windowSamples = mergeChapterIntoWindow(history, sample, windowSize);
  const report = computeDriftReportFromWindow(windowSamples, baseline, windowSize);
  return { sample, report };
}

/**
 * Update `.closure/lint/drift-ledger.json` atomically with strict `00000` sandbox
 * (short-circuited BEFORE disk reads) and `isAuthorizedExecutionMode` write gate.
 */
export function recordChapterDriftLedger(
  input: RecordChapterDriftLedgerInput,
): RecordChapterDriftLedgerResult {
  const windowSize = Math.max(
    1,
    Math.min(20, Math.trunc(input.windowSize ?? DEFAULT_DRIFT_WINDOW_SIZE)),
  );
  const recordedAt = input.recordedAt ?? new Date().toISOString();
  const emptyLedger: StyleDriftLedger = {
    version: DRIFT_LEDGER_VERSION,
    updatedAt: '',
    entries: [],
  };
  const sample = buildChapterStyleDriftSample(input.chapterId, input.text, recordedAt);
  const loadBaseline = (dir?: string) =>
    loadStyleCardBaselineSync(dir, input.styleCardBody, input.styleStatsBaseline);
  const makeSkipped = (
    skippedReason: NonNullable<RecordChapterDriftLedgerResult['skippedReason']>,
    ledgerPath: string,
    ledger: StyleDriftLedger,
    report: FiveChapterDriftReport,
  ): RecordChapterDriftLedgerResult => ({
    written: false,
    skippedReason,
    ledgerPath,
    ledger,
    sample,
    report,
  });

  if (!input.projectPath || !input.projectPath.trim()) {
    return makeSkipped(
      'invalid_path',
      '',
      emptyLedger,
      computeDriftReportFromWindow([sample], loadBaseline(), windowSize),
    );
  }

  const filePath = driftLedgerPath(input.projectPath);

  // Short-circuit `00000` showcase sandbox BEFORE any disk reads or writes
  if (isShowcaseSandboxPath(input.projectPath, input.isShowcaseSandbox)) {
    const windowSamples = mergeChapterIntoWindow(input.historySamples ?? [], sample, windowSize);
    return makeSkipped(
      'showcase_sandbox',
      filePath,
      emptyLedger,
      computeDriftReportFromWindow(windowSamples, loadBaseline(), windowSize),
    );
  }

  const existing = readDriftLedgerSync(input.projectPath);
  const baseline = loadBaseline(input.projectPath);

  if (!input.text || !input.text.trim()) {
    return makeSkipped(
      'empty_text',
      filePath,
      existing,
      computeDriftReportFromWindow(existing.entries.slice(-windowSize), baseline, windowSize),
    );
  }

  const nextEntries = [
    ...existing.entries.filter((e) => e.chapterId !== sample.chapterId),
    sample,
  ].slice(-MAX_LEDGER_ENTRIES);
  const nextLedger: StyleDriftLedger = {
    version: DRIFT_LEDGER_VERSION,
    updatedAt: recordedAt,
    entries: nextEntries,
  };
  const report = computeDriftReportFromWindow(nextEntries.slice(-windowSize), baseline, windowSize);

  // Strict 5-state permission gate: only `execution` / `auto` may write disk
  if (input.permissionMode && !isAuthorizedExecutionMode(input.permissionMode)) {
    const reason = input.permissionMode === 'readonly' ? 'readonly_mode' : 'unauthorized_mode';
    return makeSkipped(reason, filePath, existing, report);
  }

  // Never fabricate a missing project root on disk (e.g. virtual/nonexistent test paths -> POSIX EACCES
  // or stray root-drive directories on Windows); only create `.closure/lint/` under an existing project dir.
  if (!existsSync(input.projectPath)) {
    return makeSkipped('project_dir_missing', filePath, existing, report);
  }

  const dir = path.dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(filePath, JSON.stringify(nextLedger, null, 2), 'utf-8');

  return { written: true, ledgerPath: filePath, ledger: nextLedger, sample, report };
}

export interface RemoveChapterFromDriftLedgerResult {
  removed: boolean;
  removedCount: number;
  skippedReason?:
    | 'invalid_path'
    | 'invalid_chapter_id'
    | 'showcase_sandbox'
    | 'missing_ledger'
    | 'chapter_not_present';
  ledgerPath: string;
  ledger?: StyleDriftLedger;
}

/**
 * Hazard #8: Atomically remove a deleted/rolled-back chapter's entry from `.closure/lint/drift-ledger.json`.
 * - Short-circuits `00000` showcase sandbox BEFORE any disk reads or writes.
 * - Never lazily creates `drift-ledger.json` if it does not already exist on disk.
 */
export function removeChapterFromDriftLedger(
  projectPath: string,
  chapterId: string,
  options?: { readonly isShowcaseSandbox?: boolean; readonly updatedAt?: string },
): RemoveChapterFromDriftLedgerResult {
  if (!projectPath || !projectPath.trim()) {
    return { removed: false, removedCount: 0, skippedReason: 'invalid_path', ledgerPath: '' };
  }
  const rawChapterId = typeof chapterId === 'string' ? chapterId.trim() : '';
  const normalizedChapterId = rawChapterId.replace(/\.md$/i, '');
  if (!normalizedChapterId) {
    return {
      removed: false,
      removedCount: 0,
      skippedReason: 'invalid_chapter_id',
      ledgerPath: driftLedgerPath(projectPath),
    };
  }
  const filePath = driftLedgerPath(projectPath);
  if (isShowcaseSandboxPath(projectPath, options?.isShowcaseSandbox)) {
    return {
      removed: false,
      removedCount: 0,
      skippedReason: 'showcase_sandbox',
      ledgerPath: filePath,
    };
  }
  if (!existsSync(filePath)) {
    return {
      removed: false,
      removedCount: 0,
      skippedReason: 'missing_ledger',
      ledgerPath: filePath,
    };
  }
  const existing = readDriftLedgerSync(projectPath);
  const nextEntries = existing.entries.filter((entry) => {
    const entryNorm = entry.chapterId.trim().replace(/\.md$/i, '');
    return entry.chapterId !== rawChapterId && entryNorm !== normalizedChapterId;
  });
  const removedCount = existing.entries.length - nextEntries.length;
  if (removedCount === 0) {
    return {
      removed: false,
      removedCount: 0,
      skippedReason: 'chapter_not_present',
      ledgerPath: filePath,
      ledger: existing,
    };
  }
  const nextLedger: StyleDriftLedger = {
    version: DRIFT_LEDGER_VERSION,
    updatedAt: options?.updatedAt ?? new Date().toISOString(),
    entries: nextEntries,
  };
  atomicWriteFileSync(filePath, JSON.stringify(nextLedger, null, 2), 'utf-8');
  return {
    removed: true,
    removedCount,
    ledgerPath: filePath,
    ledger: nextLedger,
  };
}
