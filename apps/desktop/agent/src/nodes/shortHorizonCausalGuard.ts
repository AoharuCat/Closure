import {
  resolvePromiseFulfillment,
  type AuthorPulse,
  type CompletenessVerifyResult,
  type EmotionCurve,
  type EmotionVerifyResult,
  type NativeReadContext,
  type PromiseRegistry,
  type SceneGraph,
  type StoryDecision,
  type StructureStrictness,
} from '@closure/shared-contracts';

export const SHORT_HORIZON_WINDOW_CHAPTERS = 3 as const;
const MONOTONY_SPREAD_EPS = 0.08;
const MONOTONY_HIGH_FLOOR = 0.85;

export interface ShortHorizonEpisodeLike {
  id: string;
  index: number;
  title?: string;
}

export interface ShortHorizonPacingPoint {
  refId: string;
  intensity: number;
  note?: string;
}

export interface ShortHorizonCausalGuardInput {
  draftText: string;
  currentEpisodeId?: string;
  episodes?: readonly ShortHorizonEpisodeLike[];
  storyDecisions?: readonly StoryDecision[];
  promiseRegistry?: PromiseRegistry;
  sceneGraph?: SceneGraph;
  pacingPoints?: readonly ShortHorizonPacingPoint[];
  emotionCurve?: EmotionCurve;
  emotionVerifyResult?: EmotionVerifyResult;
  readContext?: NativeReadContext;
  structureStrictness?: StructureStrictness;
  freeformOverride?: boolean;
  intentionalVarianceReason?: string;
  authorPulse?: AuthorPulse;
}

export interface ShortHorizonCausalGuardResult {
  findings: CompletenessVerifyResult['findings'];
  decisionUnlandedCount: number;
  pacingMonotonyDetected: boolean;
  windowEpisodeIds: string[];
  skippedMonotonyByAuthorialExempt: boolean;
  summary: string;
}

function firstGroundedQuote(draftText: string): { quote: string; location: string } {
  const trimmed = draftText.trim();
  if (!trimmed) return { quote: '（本章正文为空）', location: '全章' };
  const para = trimmed.split(/\n+/).find((p) => p.trim().length > 0) ?? trimmed;
  return { quote: para.trim().slice(0, 80), location: '段1' };
}

function extractAnchorKeywords(text: string): string[] {
  const cleaned = text.replace(/[「」『』“”"'（）()【】\[\]，。！？、；：:,.!?\s]+/g, ' ').trim();
  if (!cleaned) return [];
  const out = new Set<string>();
  for (const tok of cleaned.split(/\s+/)) {
    if (tok.length < 2) continue;
    if (tok.length <= 8) out.add(tok);
    else {
      out.add(tok.slice(0, 4));
      out.add(tok.slice(-4));
    }
  }
  return Array.from(out).slice(0, 8);
}

function resolveRollingWindow(
  episodes: readonly ShortHorizonEpisodeLike[] | undefined,
  currentEpisodeId: string | undefined,
  readContext?: NativeReadContext,
) {
  const indexById = new Map<string, number>();
  const sorted = [...(episodes ?? [])]
    .filter(
      (e) => typeof e?.id === 'string' && typeof e?.index === 'number' && Number.isFinite(e.index),
    )
    .sort((a, b) => a.index - b.index);
  for (const ep of sorted) indexById.set(ep.id, ep.index);
  if (!currentEpisodeId)
    return {
      currentIndex: undefined,
      indexById,
      priorWindowIds: [] as string[],
      rollingWindowIds: [] as string[],
    };
  const currentIndex = indexById.get(currentEpisodeId);
  if (currentIndex === undefined)
    return {
      currentIndex: undefined,
      indexById,
      priorWindowIds: [] as string[],
      rollingWindowIds: [currentEpisodeId],
    };
  const allowed =
    readContext?.h.kind === 'chapter-bounded'
      ? new Set(
          readContext.presentationOrder.orderedEpisodeIds.slice(0, readContext.h.targetOrdinal + 1),
        )
      : undefined;
  const priorWindowIds = sorted
    .filter(
      (ep) =>
        ep.index < currentIndex &&
        currentIndex - ep.index <= SHORT_HORIZON_WINDOW_CHAPTERS &&
        (!allowed || allowed.has(ep.id)),
    )
    .map((ep) => ep.id);
  return {
    currentIndex,
    indexById,
    priorWindowIds,
    rollingWindowIds: [
      ...priorWindowIds.slice(-(SHORT_HORIZON_WINDOW_CHAPTERS - 1)),
      currentEpisodeId,
    ],
  };
}

function isAuthorialMonotonyExempt(input: ShortHorizonCausalGuardInput): boolean {
  if (
    input.freeformOverride ||
    input.structureStrictness === 'literary_freeform' ||
    input.intentionalVarianceReason?.trim()
  )
    return true;
  if (
    input.authorPulse === 'skip' ||
    input.authorPulse === 'fond' ||
    input.authorPulse === 'obsessed'
  )
    return true;
  const pts = input.emotionCurve?.points ?? [];
  return (
    pts.length > 0 &&
    pts.every(
      (p) => p.authorPulse === 'skip' || p.authorPulse === 'fond' || p.authorPulse === 'obsessed',
    )
  );
}

function detectThreeChapterPacingMonotony(input: {
  rollingWindowIds: readonly string[];
  pacingPoints?: readonly ShortHorizonPacingPoint[];
  emotionVerifyResult?: EmotionVerifyResult;
  sceneGraph?: SceneGraph;
}): { detected: boolean; reason: string } {
  const { rollingWindowIds, pacingPoints, emotionVerifyResult, sceneGraph } = input;
  if (Array.isArray(pacingPoints) && rollingWindowIds.length >= SHORT_HORIZON_WINDOW_CHAPTERS) {
    const windowSet = new Set(rollingWindowIds);
    const sceneEpMap = new Map<string, string>();
    for (const n of sceneGraph?.nodes ?? []) {
      if (n.id && n.episodeId) sceneEpMap.set(n.id, n.episodeId);
    }
    const perEp = new Map<string, number[]>();
    for (const pt of pacingPoints) {
      if (typeof pt?.intensity !== 'number' || !Number.isFinite(pt.intensity)) continue;
      const epId = windowSet.has(pt.refId) ? pt.refId : sceneEpMap.get(pt.refId);
      if (!epId || !windowSet.has(epId)) continue;
      const list = perEp.get(epId) ?? [];
      list.push(pt.intensity);
      perEp.set(epId, list);
    }
    const means = rollingWindowIds
      .map((id) => {
        const vals = perEp.get(id);
        return vals?.length ? vals.reduce((a, b) => a + b, 0) / vals.length : undefined;
      })
      .filter((v): v is number => v !== undefined);
    if (means.length >= SHORT_HORIZON_WINDOW_CHAPTERS) {
      const minV = Math.min(...means);
      const maxV = Math.max(...means);
      if (maxV - minV <= MONOTONY_SPREAD_EPS)
        return {
          detected: true,
          reason: `连续 ${means.length} 章节奏烈度几乎无起伏（均值区间 ${minV.toFixed(2)}–${maxV.toFixed(2)}）`,
        };
      if (means.every((v) => v >= MONOTONY_HIGH_FLOOR))
        return {
          detected: true,
          reason: `连续 ${means.length} 章维持高位满压烈度（>= ${MONOTONY_HIGH_FLOOR}）且缺少喘息落差`,
        };
    }
  }
  const topo = emotionVerifyResult?.readerTopology;
  if (topo && !topo.degraded) {
    const dualFlat = topo.maxConsecutiveDualFlat ?? topo.maxConsecutiveFlat;
    const climaxRise = topo.maxConsecutiveClimaxRise ?? topo.maxConsecutiveRise;
    const supChapters = topo.reservoirState?.consecutiveSuppressionChapters ?? 0;
    const climaxChapters = topo.reservoirState?.consecutiveClimaxChapters ?? 0;
    if (dualFlat >= SHORT_HORIZON_WINDOW_CHAPTERS)
      return { detected: true, reason: `短程情绪曲线连续 ${dualFlat} 个节点持平，缺少节奏起伏` };
    if (
      climaxChapters >= SHORT_HORIZON_WINDOW_CHAPTERS ||
      climaxRise >= SHORT_HORIZON_WINDOW_CHAPTERS
    )
      return {
        detected: true,
        reason: `短程情绪烈度连续 ${Math.max(climaxChapters, climaxRise)} 拍/章持续拉高，易致读者审美疲劳`,
      };
    if (supChapters >= SHORT_HORIZON_WINDOW_CHAPTERS)
      return {
        detected: true,
        reason: `连续 ${supChapters} 章处于单调压抑区间且缺乏微光或喘息转折`,
      };
  }
  return { detected: false, reason: '' };
}

/** 0-LLM rolling 1-3 chapter short-horizon causal & pacing monotony guard for L1 completeness pulse. */
export function runShortHorizonCausalGuard(
  input: ShortHorizonCausalGuardInput,
): ShortHorizonCausalGuardResult {
  const findings: CompletenessVerifyResult['findings'] = [];
  const { quote, location } = firstGroundedQuote(input.draftText);
  const { currentIndex, indexById, priorWindowIds, rollingWindowIds } = resolveRollingWindow(
    input.episodes,
    input.currentEpisodeId,
    input.readContext,
  );
  const priorSet = new Set(priorWindowIds);
  const windowSet = new Set(rollingWindowIds);
  const sceneText = (input.sceneGraph?.nodes ?? [])
    .filter((n) => typeof n.episodeId === 'string' && windowSet.has(n.episodeId))
    .map((n) => [n.title, n.summary, n.craftBlueprint?.goal].filter(Boolean).join(' '))
    .join('\n');
  const matchCorpus = `${input.draftText}\n${sceneText}`;

  let decisionUnlandedCount = 0;
  for (const dec of input.storyDecisions ?? []) {
    const epId = dec?.relatedEpisodeId;
    if (!dec || dec.status !== 'decided' || !epId || !priorSet.has(epId)) continue;
    if (dec.landingState && /(已落地|已体现|landed|done)/i.test(dec.landingState)) continue;
    const summaryText = (dec.summary ?? '').trim();
    if (!summaryText) continue;
    const kws = extractAnchorKeywords(summaryText);
    if (kws.length > 0 && kws.some((kw) => matchCorpus.includes(kw))) continue;
    decisionUnlandedCount += 1;
    findings.push({
      category: 'promise',
      verdict: 'under-developed',
      entityId: `decision:${dec.id}`,
      entityLabel: `短程行动承诺未兑现：${summaryText.slice(0, 32)}`,
      quote,
      location,
      explanation: `前 1–3 章（${epId}）已拍板的关键行动承诺「${summaryText}」在本章与近章正文中尚未见到明确承接或落点（Decision.unlanded 短程护栏）。`,
      suggestedFix: `在本章或紧接下一章中用具体行动、对话回声或后果把「${summaryText.slice(0, 28)}」落地，避免欠下短程因果债。`,
    });
  }

  if (input.promiseRegistry && currentIndex !== undefined) {
    for (const p of input.promiseRegistry.promises) {
      if (!p || p.paused === true) continue;
      if (
        resolvePromiseFulfillment(p, input.promiseRegistry.beats) !== 'open' ||
        !p.deadlineEpisodeId
      )
        continue;
      const deadlineIdx = indexById.get(p.deadlineEpisodeId);
      if (deadlineIdx === undefined) continue;
      const distance = currentIndex - deadlineIdx;
      if (distance < 1 || distance > SHORT_HORIZON_WINDOW_CHAPTERS) continue;
      decisionUnlandedCount += 1;
      findings.push({
        category: 'promise',
        verdict: 'missing',
        entityId: p.id,
        entityLabel: `短程到期承诺：${p.title || p.id}`,
        quote,
        location,
        explanation: `承诺「${p.title || p.id}」原定于 ${p.deadlineEpisodeId} 兑现（已过 ${distance} 章），在近 1–3 章窗口内仍未闭合。`,
        suggestedFix: '尽快在本章补齐该承诺的兑现节拍，或显式延长其期限并给出剧情缓冲。',
      });
    }
  }

  const skippedMonotonyByAuthorialExempt = isAuthorialMonotonyExempt(input);
  let pacingMonotonyDetected = false;
  if (!skippedMonotonyByAuthorialExempt) {
    const monotony = detectThreeChapterPacingMonotony({
      rollingWindowIds,
      pacingPoints: input.pacingPoints,
      emotionVerifyResult: input.emotionVerifyResult,
      sceneGraph: input.sceneGraph,
    });
    if (monotony.detected) {
      pacingMonotonyDetected = true;
      findings.push({
        category: 'emotion-arc',
        verdict: 'under-developed',
        entityId: 'short-horizon-pacing-monotony',
        entityLabel: '连续 3 章节奏/情绪烈度单调',
        quote,
        location,
        explanation: `${monotony.reason}（L1 滚动 3 章短程护栏）。`,
        suggestedFix:
          '在下一拍或下章安排明确的烈度落差（喘息留白、反转钩子或情绪陡升），打破连续单调。',
      });
    }
  }

  return {
    findings,
    decisionUnlandedCount,
    pacingMonotonyDetected,
    windowEpisodeIds: rollingWindowIds,
    skippedMonotonyByAuthorialExempt,
    summary:
      findings.length === 0
        ? '0-LLM 短程 1–3 章因果与节奏护栏通过，未见近期行动承诺遗漏或连续单调。'
        : `0-LLM 短程护栏检出 ${findings.length} 项提醒（未兑现承诺 ${decisionUnlandedCount} 项，节奏单调 ${pacingMonotonyDetected ? '1' : '0'} 项）。`,
  };
}
