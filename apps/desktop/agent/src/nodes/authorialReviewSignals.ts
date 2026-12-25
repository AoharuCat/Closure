import {
  DEFAULT_TABOO_HARD_BLOCK_MAX_RETRIES,
  type AuthorObsessionItem,
  type ChapterAuthorialGovernance,
  type EmotionCurve,
  type ResolvedAuthorTaboo,
} from '@closure/shared-contracts';
import type { ReviewArtifact } from './chapter-nodes';
import { computeRecentIndulgenceMetrics } from './depictionDeltaView';
import type { DepictionExposureEntry } from './depictionExposurePort';

type ReviewFinding = ReviewArtifact['dimensions'][number]['findings'][number];
const FRESHNESS_SUBCLASSES = new Set([
  'ProseCraft.trait_checklist_recitation',
  'SceneCraft.contrived_trait_trigger',
  'ProseCraft.empty_lyricism',
  'redundancy',
  'imagery-staleness',
]);

export interface AuthorialAdjudicatorCandidate {
  dimName: string;
  findingIndex: number;
  subClass: string;
  quote: string;
  location: string;
  explanation: string;
  matchedObsessionIds: string[];
  matchedObsessionTitles: string[];
  priorExcerpts: string[];
}

export interface AdjudicatorHardProofOverrideDecision {
  subClass: string;
  quote: string;
  overrideGranted: boolean;
  proofKind: 'state_change' | 'obsession_new_progression' | 'none';
  evidence: string;
}

export interface BlindFreshnessPartitionResult {
  hasCandidates: boolean;
  autoExemptedByFadingCount: number;
  adjudicatorOverrideCandidates: AuthorialAdjudicatorCandidate[];
  remainingUnexemptedCount: number;
}

export interface AntiTasteEvaluationResult {
  hardEndorsementCount: number;
  advisoryDiegeticCount: number;
  forceEscalateToAuthor: boolean;
  trippedTabooIds: string[];
  updatedCounts: Record<string, number>;
}

/** Extract authorPulse exemption refs from emotion_curve without altering reservoir decay math. */
export function resolveAuthorPulseEmotionExemptions(
  emotionCurve: EmotionCurve | undefined,
  scopeRefIds?: ReadonlySet<string>,
) {
  const points = (emotionCurve?.points ?? []).filter(
    (pt) => !scopeRefIds || scopeRefIds.size === 0 || scopeRefIds.has(pt.refId),
  );
  const exemptRefIds: string[] = [];
  let hasObsessed = false;
  for (const pt of points) {
    if (pt.authorPulse === 'skip' || pt.authorPulse === 'fond' || pt.authorPulse === 'obsessed') {
      exemptRefIds.push(pt.refId);
      if (pt.authorPulse === 'obsessed') hasObsessed = true;
    }
  }
  return {
    exemptRefIds,
    allPointsExempt: points.length > 0 && exemptRefIds.length === points.length,
    hasObsessed,
    ...(exemptRefIds.length > 0
      ? { reason: `authorPulse 偏爱/跳过点豁免（${exemptRefIds.join(',')}）` }
      : {}),
  };
}

/** Build blind review context (physically strips `obsessions` exemption whitelist). */
export function buildBlindReviewAuthorialContextBlock(input: {
  governance: ChapterAuthorialGovernance;
  taboos: readonly ResolvedAuthorTaboo[];
  exemptEmotionRefIds?: readonly string[];
}): string {
  const lines = [
    '【审稿盲判与活人感边界（物理不含作者偏爱豁免白名单）】',
    '- 重力隐喻反向豁免：对熟面孔不写外貌或常驻装备 ≠ 漏设定，严禁倒逼每章打卡；仍严格检出 `ProseCraft.trait_checklist_recitation` 与 `SceneCraft.contrived_trait_trigger`。',
    `- 本章工作态：${input.governance.workMode}（plotSignificance=${input.governance.plotSignificance}, authorPulse=${input.governance.authorPulse}）。`,
  ];
  if (input.governance.workMode === 'compressed_bridge')
    lines.push(
      '- 省墨过门态：事实与时空衔接清楚即完整，goalAndObstacleHonor 与 polarityTurnDelivered 恒标 na。',
    );
  if (input.governance.checkInkAllocationInverted)
    lines.push(
      '- 反笔墨倒挂：核查背景设定体量是否挤压了核心高光/执念焦点，失衡必报 `ProseCraft.ink_allocation_inverted`。',
    );
  if (input.exemptEmotionRefIds?.length)
    lines.push(
      `- Emotion.unlanded 豁免点（authorPulse=skip/fond/obsessed）：${input.exemptEmotionRefIds.join(', ')}。`,
    );
  if (input.taboos.length > 0) {
    lines.push(
      '- 作者毒点红线（严分 `authorial_endorsement` 叙事背书[必附引文+立场举证→block] vs `diegetic_speech_or_setup` 角色言行/铺垫[恒标 info 仅 advisory]）：',
      ...input.taboos.slice(0, 12).map((t) => `  * [${t.id}] ${t.title}：${t.description}`),
    );
  }
  return lines.join('\n');
}

export const isFreshnessOrIndulgenceFinding = (
  f: Pick<ReviewFinding, 'subClass' | 'explanation'>,
): boolean =>
  FRESHNESS_SUBCLASSES.has(f.subClass?.trim() ?? '') ||
  /(trait_checklist_recitation|contrived_trait_trigger|复读设定|廉价衣着|空转抒情)/i.test(
    `${f.subClass ?? ''} ${f.explanation}`,
  );

/** Zero-extra-round blind review triage: fading auto-exempt first, then route confirmed-obsession hits to adjudicator. */
export function partitionBlindFreshnessFindings(input: {
  review: ReviewArtifact;
  obsessions: readonly AuthorObsessionItem[];
  exposureEntries: readonly DepictionExposureEntry[];
  allowAdult: boolean;
}): BlindFreshnessPartitionResult {
  const confirmed = input.obsessions.filter(
    (o) =>
      o.confidence === 'author_confirmed' && (input.allowAdult || o.ratingScope !== 'adult_only'),
  );
  const fading = input.exposureEntries.filter((e) => e.state === 'fading');
  const adjudicatorOverrideCandidates: AuthorialAdjudicatorCandidate[] = [];
  let autoExemptedByFadingCount = 0;
  let remainingUnexemptedCount = 0;
  for (const dim of input.review.dimensions) {
    for (let idx = 0; idx < dim.findings.length; idx += 1) {
      const f = dim.findings[idx]!;
      if (f.severity === 'info' || !isFreshnessOrIndulgenceFinding(f)) continue;
      const hay = `${f.quote} ${f.explanation} ${f.subClass ?? ''}`.toLowerCase();
      const fadingHit = fading.find(
        (e) =>
          (e.entityId && hay.includes(e.entityId.toLowerCase())) ||
          (e.lastExcerpt &&
            e.lastExcerpt.length >= 4 &&
            hay.includes(e.lastExcerpt.slice(0, 8).toLowerCase())),
      );
      if (fadingHit) {
        f.severity = 'info';
        f.explanation = `[遗忘阈值自动豁免·fading(距上次 ${fadingHit.narrativeDistance} 章)] ${f.explanation}`;
        autoExemptedByFadingCount += 1;
        continue;
      }
      const matched = confirmed.filter((obs) =>
        [obs.title, ...(obs.anchorKeywords ?? []), ...(obs.targetEntityIds ?? [])]
          .map((t) => t.trim().toLowerCase())
          .filter((t) => t.length >= 2)
          .some((tok) => hay.includes(tok)),
      );
      if (matched.length > 0) {
        const entSet = new Set(matched.flatMap((o) => o.targetEntityIds ?? []));
        const priorExcerpts = input.exposureEntries
          .filter((e) => e.lastExcerpt && (entSet.size === 0 || entSet.has(e.entityId)))
          .map((e) => `${e.lastChapterId ?? '前章'}：「${e.lastExcerpt}」`)
          .slice(0, 4);
        adjudicatorOverrideCandidates.push({
          dimName: dim.name,
          findingIndex: idx,
          subClass: f.subClass ?? 'ProseCraft.trait_checklist_recitation',
          quote: f.quote,
          location: f.location,
          explanation: f.explanation,
          matchedObsessionIds: matched.map((o) => o.id),
          matchedObsessionTitles: matched.map((o) => o.title),
          priorExcerpts,
        });
      } else {
        remainingUnexemptedCount += 1;
      }
    }
  }
  return {
    hasCandidates:
      autoExemptedByFadingCount > 0 ||
      adjudicatorOverrideCandidates.length > 0 ||
      remainingUnexemptedCount > 0,
    autoExemptedByFadingCount,
    adjudicatorOverrideCandidates,
    remainingUnexemptedCount,
  };
}

/** Apply chain-tail zero-tool adjudicator hard-proof overrides (state_change or obsession_new_progression). */
export function applyAdjudicatorHardProofOverrides(
  review: ReviewArtifact,
  decisions: readonly AdjudicatorHardProofOverrideDecision[],
): { overriddenCount: number; upheldCount: number } {
  let overriddenCount = 0;
  let upheldCount = 0;
  for (const dec of decisions) {
    const valid =
      dec.overrideGranted &&
      (dec.proofKind === 'state_change' || dec.proofKind === 'obsession_new_progression') &&
      dec.evidence.trim().length > 0;
    for (const dim of review.dimensions) {
      for (const f of dim.findings) {
        if (f.severity === 'info' || f.quote !== dec.quote) continue;
        if (dec.subClass && (f.subClass ?? '') !== dec.subClass) continue;
        if (valid) {
          f.severity = 'info';
          f.explanation = `[裁决器硬举证覆写·${dec.proofKind}] ${dec.evidence}（原检出：${f.explanation}）`;
          overriddenCount += 1;
        } else {
          upheldCount += 1;
        }
      }
    }
  }
  return { overriddenCount, upheldCount };
}

/** Anti-Taste judge: endorsement -> hard block + 2-strike author pause; diegetic/setup -> advisory info. */
export function evaluateAntiTasteFindings(input: {
  review: ReviewArtifact;
  chapterId: string;
  taboos: readonly ResolvedAuthorTaboo[];
  priorCounts?: Record<string, number>;
}): AntiTasteEvaluationResult {
  const updatedCounts: Record<string, number> = { ...(input.priorCounts ?? {}) };
  const trippedTabooIds: string[] = [];
  let hardEndorsementCount = 0;
  let advisoryDiegeticCount = 0;
  for (const dim of input.review.dimensions) {
    for (const f of dim.findings) {
      const sub = (f.subClass ?? '').trim();
      const lower = `${sub} ${f.explanation}`.toLowerCase();
      const isDiegetic =
        sub === 'Contract.taboo-advisory' || lower.includes('diegetic_speech_or_setup');
      const isEndorse =
        sub === 'Contract.taboo-endorsement' || lower.includes('authorial_endorsement');
      if (!isDiegetic && !isEndorse) continue;
      if (isDiegetic && !isEndorse) {
        f.severity = 'info';
        if (!f.explanation.includes('advisory'))
          f.explanation = `[毒点提示·advisory/角色言行或铺垫] ${f.explanation}`;
        advisoryDiegeticCount += 1;
        continue;
      }
      if (!f.quote.trim() || f.explanation.trim().length < 8) {
        f.severity = 'warn';
        f.explanation = `[毒点叙事背书举证不足，需补全正文引文与立场证明] ${f.explanation}`;
        continue;
      }
      f.severity = 'block';
      hardEndorsementCount += 1;
      const hit = input.taboos.find(
        (t) => lower.includes(t.id.toLowerCase()) || lower.includes(t.title.toLowerCase()),
      );
      const tabooId = hit?.id ?? (sub || 'taboo:unspecified');
      const key = `${input.chapterId}::${tabooId}`;
      updatedCounts[key] = (updatedCounts[key] ?? 0) + 1;
      if (updatedCounts[key]! >= DEFAULT_TABOO_HARD_BLOCK_MAX_RETRIES)
        trippedTabooIds.push(tabooId);
    }
  }
  const forceEscalateToAuthor = trippedTabooIds.length > 0;
  if (forceEscalateToAuthor) {
    input.review.verdict = 'escalate';
    input.review.reasons.push(
      `[毒点熔断] 同章同一毒点（${trippedTabooIds.join('、')}）已连续硬拦截 ${DEFAULT_TABOO_HARD_BLOCK_MAX_RETRIES} 次，暂停自动重写并交由作者裁决。`,
    );
  }
  return {
    hardEndorsementCount,
    advisoryDiegeticCount,
    forceEscalateToAuthor,
    trippedTabooIds,
    updatedCounts,
  };
}

/** Gentle concentration reminder when `opportunistic_treat` obsessions fire 2-3 consecutive recent chapters. */
export function evaluateIndulgenceConcentrationNotice(input: {
  obsessions: readonly AuthorObsessionItem[];
  indulgenceRecentHits: Record<string, number[]>;
  allowAdult: boolean;
  currentChapterOrdinal?: number;
}): string[] {
  const notices: string[] = [];
  for (const obs of input.obsessions) {
    if (
      obs.cadence !== 'opportunistic_treat' ||
      (!input.allowAdult && obs.ratingScope === 'adult_only')
    )
      continue;
    const hits =
      input.indulgenceRecentHits[obs.id] ?? input.indulgenceRecentHits[`indulgence:${obs.id}`];
    const { maxStreak } = computeRecentIndulgenceMetrics(hits, input.currentChapterOrdinal);
    if (maxStreak >= 2)
      notices.push(
        `偏爱「${obs.title}」已连续 ${maxStreak} 章高频出现（近期浓度过载，此处顺滑带过更显珍贵）。`,
      );
  }
  return notices;
}

/** Check `ink_allocation_inverted` when background lore dwarfs obsessed/climax focus paragraphs. */
export function evaluateInkAllocationInversion(input: {
  governance: ChapterAuthorialGovernance;
  draftText: string;
  focusKeywords: readonly string[];
}): { inverted: boolean; focusRatio: number; reason?: string } {
  if (!input.governance.checkInkAllocationInverted) return { inverted: false, focusRatio: 1 };
  const paras = input.draftText
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 20);
  const kws = input.focusKeywords.map((k) => k.trim()).filter((k) => k.length >= 2);
  if (paras.length < 4 || kws.length === 0) return { inverted: false, focusRatio: 1 };
  let total = 0;
  let focus = 0;
  for (const p of paras) {
    total += p.length;
    if (kws.some((kw) => p.includes(kw))) focus += p.length;
  }
  const focusRatio = total > 0 ? focus / total : 1;
  return focusRatio < 0.25
    ? {
        inverted: true,
        focusRatio,
        reason: `核心执念/高光笔墨占比仅 ${(focusRatio * 100).toFixed(0)}%，疑似背景设定压过核心执念（ink_allocation_inverted）`,
      }
    : { inverted: false, focusRatio };
}
