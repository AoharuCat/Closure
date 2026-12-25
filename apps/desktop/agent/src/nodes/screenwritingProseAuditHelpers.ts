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
  const quote =
    f.evidence.match(/[「“"『]([^」”"』]{2,120})[」”"』]/)?.[1]?.trim() || f.evidence.slice(0, 80);
  const para = f.evidence.match(/\[?(P\d+)\]?/i)?.[1]?.toUpperCase();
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
