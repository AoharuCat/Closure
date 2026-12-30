import type { SceneCraftAuditFinding } from '@closure/shared-contracts';
import type { LiteraryStylometricsReport } from '../lint/aiSlopSixDimDetector';
import { buildCanonicalProsePatternSignature } from '../prose/boundedProseRevision';
import type { ProseDefectKind, SelfRevisionLessonCandidate } from '../prose/types';
import type { ReviewArtifact } from './chapter-nodes';

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const VALID_LESSON_DEFECT_KINDS = new Set<ProseDefectKind>(
  'purple_prose,dead_metaphor,summary_ending,abstract_emotion_telling,flat_cadence,voice_convergence,dry_screenplay,ai_cliche,cross_chapter_repetition,pov_pullback,thickness_center_hijack,dialogue_description_tug,static_exposition_stall,flat_polite_exchange,unprimed_emotion_flood,pseudo_transition_formula'.split(
    ',',
  ) as ProseDefectKind[],
);

export function extractVerifiedLessonsFromAudit(input: {
  rawParsed: Record<string, unknown>;
  chapterId?: string;
  beforeStylometrics?: LiteraryStylometricsReport;
  afterStylometrics: LiteraryStylometricsReport;
}): SelfRevisionLessonCandidate[] {
  const { rawParsed, chapterId, beforeStylometrics, afterStylometrics } = input;
  if (!beforeStylometrics) return [];
  const l1PenaltyDelta = Number(
    (beforeStylometrics.aiSlopCompositePenalty - afterStylometrics.aiSlopCompositePenalty).toFixed(
      2,
    ),
  );
  const scoreDelta = Number(
    (
      l1PenaltyDelta +
      (beforeStylometrics.purpleProsePenalty - afterStylometrics.purpleProsePenalty) * 0.5
    ).toFixed(2),
  );
  if (scoreDelta <= 0) return [];
  const rawLessons = Array.isArray(rawParsed.verifiedLessons) ? rawParsed.verifiedLessons : [];
  const out: SelfRevisionLessonCandidate[] = [];
  const nowIso = new Date().toISOString();
  for (let i = 0; i < rawLessons.length && out.length < 4; i += 1) {
    const rec = asRecord(rawLessons[i]);
    if (!rec) continue;
    const rawKind =
      typeof rec.defectKind === 'string' ? (rec.defectKind.trim() as ProseDefectKind) : 'ai_cliche';
    const defectKind: ProseDefectKind = VALID_LESSON_DEFECT_KINDS.has(rawKind)
      ? rawKind
      : 'ai_cliche';
    const beforeExcerpt = typeof rec.beforeExcerpt === 'string' ? rec.beforeExcerpt.trim() : '';
    const afterExcerpt = typeof rec.afterExcerpt === 'string' ? rec.afterExcerpt.trim() : '';
    if (!beforeExcerpt || !afterExcerpt || beforeExcerpt === afterExcerpt) continue;
    const subkind = typeof rec.subkind === 'string' ? rec.subkind.trim() : undefined;
    out.push({
      lessonId: `spa_${Date.now()}_${i + 1}`,
      ...(chapterId ? { chapterId } : {}),
      defectKind,
      patternSignature: buildCanonicalProsePatternSignature(defectKind, subkind),
      beforeExcerpt: beforeExcerpt.slice(0, 240),
      afterExcerpt: afterExcerpt.slice(0, 240),
      counterfactualDelta: {
        l1PenaltyDelta,
        pairwiseOutcome: 'improved',
        scoreDelta,
        voicePreserved: true,
      },
      verifiedImproved: true,
      rationale:
        (typeof rec.rationale === 'string' && rec.rationale.trim()) ||
        `改稿后 L1 缺陷罚分净降 ${scoreDelta}`,
      createdAt: nowIso,
    });
  }
  return out;
}

export type AuditFindingItem = ReviewArtifact['dimensions'][number]['findings'][number];

export function findingPrecedenceRank(dimName: string, subClass: string | undefined): number {
  const d = dimName.toLowerCase();
  const s = (subClass ?? '').toLowerCase();
  if (
    d === 'contract' ||
    s.startsWith('contract.') ||
    s.includes('authorlock') ||
    s.includes('author_lock')
  )
    return 4;
  if (
    d === 'consistency' ||
    d === 'info-gap' ||
    d === 'promise-landing' ||
    d === 'decision' ||
    d === 'authenticity'
  )
    return 3;
  return d === 'scene-craft-fidelity' || s.startsWith('scenecraft.') ? 2 : 1;
}

export const normSnippetKey = (quote: string): string =>
  quote
    .replace(/[\s「」『』“”"'，。！？、；：,.!?]/g, '')
    .slice(0, 24)
    .toLowerCase();

const BRACKET_PARA_TAG_RE =
  /\[P([1-9]\d{0,3})\]\s*[-–—~到至]\s*\[P([1-9]\d{0,3})\]|\[P([1-9]\d{0,3})(?:\s*[-–—~到至]\s*P?([1-9]\d{0,3}))?\]/gi;
const CN_PARA_TAG_RE = /第\s*([1-9]\d{0,3})(?:\s*[-–—~到至]\s*([1-9]\d{0,3}))?\s*段/g;
const BARE_PARA_TAG_RE =
  /(?<![A-Za-z0-9/])P([1-9]\d{0,3})(?:\s*[-–—~到至]\s*P?([1-9]\d{0,3}))?(?![A-Za-z0-9])/gi;
const PARA_PRIORITY_SUFFIX_RE =
  /^(?:\s*(?:级|问题|阻塞|建议|缺陷|风险|类|项|优先|告警|警告|错误|blocker\b|issue\b|warn(?:ing)?\b|priority\b|level\b)|-level\b|\/P?[0-3](?![A-Za-z0-9]))/i;

function extractParagraphTag(text: string): string | undefined {
  for (const m of text.matchAll(BRACKET_PARA_TAG_RE)) {
    const a = m[1] ?? m[3];
    const b = m[2] ?? m[4];
    if (a) return b ? `P${a}-P${b}` : `P${a}`;
  }
  for (const m of text.matchAll(CN_PARA_TAG_RE)) {
    if (m[1]) return m[2] ? `P${m[1]}-P${m[2]}` : `P${m[1]}`;
  }
  for (const m of text.matchAll(BARE_PARA_TAG_RE)) {
    const idx = m.index ?? 0;
    const endIdx = idx + m[0].length;
    if (/(?<![A-Za-z0-9])P0\s*[-–—~到至/]\s*$/i.test(text.slice(0, idx))) continue;
    if (PARA_PRIORITY_SUFFIX_RE.test(text.slice(endIdx))) continue;
    if (m[1]) return m[2] ? `P${m[1]}-P${m[2]}` : `P${m[1]}`;
  }
  return undefined;
}

export function mapAuditorFinding(
  f: SceneCraftAuditFinding,
  options?: {
    protectedFromFalsePenalty?: boolean;
    authorLockedSceneIds?: ReadonlySet<string>;
    styleYieldRelaxed?: boolean;
  },
): { dimName: string; finding: AuditFindingItem; isAuthorLockClash: boolean } {
  const isProse = f.dimension === 'prose_scale' || f.dimension === 'novel_translation';
  const prefix = isProse ? 'ProseCraft' : 'SceneCraft';
  const dimName = 'scene-craft-fidelity';
  const quoted = f.evidence.match(/[「“"『]([^」”"』]{2,120})[」”"』]/)?.[1]?.trim();
  const para =
    extractParagraphTag(f.evidence) ??
    extractParagraphTag(f.recommendation) ??
    extractParagraphTag(f.sceneId);
  const quoteBase = quoted || f.evidence.split(/[｜|]/)[0]!.trim().slice(0, 80);
  const quote =
    para && !extractParagraphTag(quoteBase) && !quoted ? `[${para}] ${quoteBase}` : quoteBase;
  const location = para ? `${para} (${f.sceneId})` : f.sceneId;

  if (f.classification === 'organic_elevation') {
    return {
      dimName,
      isAuthorLockClash: false,
      finding: {
        subClass: `${prefix}.organic_elevation.${f.dimension}`,
        severity: 'info',
        quote,
        location,
        explanation: `[organic_elevation] ${f.evidence}｜建议保留并同步计划：${f.recommendation}`,
      },
    };
  }
  const yieldedByTavernStyle = Boolean(options?.styleYieldRelaxed && f.dimension === 'prose_scale');
  const suppressedProse =
    yieldedByTavernStyle ||
    Boolean(options?.protectedFromFalsePenalty && f.dimension === 'prose_scale');
  const isAuthorLockClash = Boolean(
    options?.authorLockedSceneIds?.has(f.sceneId) && f.severity === 'error' && !isProse,
  );
  const severity: 'block' | 'warn' | 'info' = suppressedProse
    ? 'info'
    : f.severity === 'error'
      ? 'block'
      : f.severity === 'warning'
        ? 'warn'
        : 'info';
  return {
    dimName,
    isAuthorLockClash,
    finding: {
      subClass: isAuthorLockClash
        ? `AuthorLock.${prefix}.${f.dimension}`
        : `${prefix}.${f.dimension}`,
      severity,
      quote,
      location,
      explanation: yieldedByTavernStyle
        ? `[酒馆文风礼让] ${f.evidence}`
        : suppressedProse
          ? `[光源防误罚保护] ${f.evidence}`
          : `${f.evidence}｜改法：${f.recommendation}`,
    },
  };
}
