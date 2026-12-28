import { type MacroIssueCode, type MacroIssueSeverity } from '@closure/shared-contracts';
import { clusterCrossUnitBeatMonotony, type CrossUnitBeatCluster } from '@closure/storage-engine';
import type {
  CharacterVoiceDialoguePack,
  MacroAiClicheHeatEntry,
  MacroChapterInput,
  MacroCharacterSignalInput,
  MacroDepictionExposurePoint,
  MacroPromiseSignalInput,
  MacroVolumeLedgerDigest,
  PackMacroEvidenceInput,
} from './evidencePacker';

export type MacroPushFindingFn = (
  issueCode: MacroIssueCode,
  severity: MacroIssueSeverity,
  chapterIds: string[],
  params: Record<string, string | number | boolean>,
  extra?: { entityIds?: string[]; evidenceExcerpts?: string[] },
) => void;

const AI_CLICHE_STEMS = [
  '嘴角微微上扬',
  '眼底闪过一丝',
  '空气仿佛凝固',
  '心中掀起了惊涛骇浪',
  '深吸了一口气',
  '一股难以言喻',
  '不禁倒吸一口凉气',
  '眼神骤然一凛',
  '嘴角勾起一抹',
  '瞳孔猛地一缩',
  '一种莫名的情绪',
  '仿佛时间静止',
];
const DIALOGUE_RE = /[「『“"]([^」』”"\r\n]{2,140})[」』”"]/gu;

function estimateStyleMetrics(ch: MacroChapterInput): { cv: number; mtld: number; purple: number } {
  if (ch.styleMetrics?.burstinessCv !== undefined && ch.styleMetrics?.mtld !== undefined) {
    return {
      cv: ch.styleMetrics.burstinessCv,
      mtld: ch.styleMetrics.mtld,
      purple: ch.styleMetrics.purpleProseRisk ?? 0,
    };
  }
  const sents = ch.text
    .split(/[。！？!?\n]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  const lens = sents.map((s) => s.length);
  const mean = lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0;
  const variance =
    lens.length > 1 ? lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length : 0;
  const norm = ch.text.replace(/[\s\p{P}\p{S}]+/gu, '');
  const bigrams = new Set<string>();
  for (let i = 0; i < norm.length - 1; i += 1) bigrams.add(norm.slice(i, i + 2));
  const purpleHits = (ch.text.match(/宛如|仿佛|犹如|刹那间|令人窒息|难以言喻|惊涛骇浪/gu) ?? [])
    .length;
  return {
    cv: mean > 0 ? Number((Math.sqrt(variance) / mean).toFixed(3)) : 0,
    mtld: norm.length > 1 ? Number(((bigrams.size / (norm.length - 1)) * 100).toFixed(2)) : 0,
    purple: Number(((purpleHits / Math.max(1, sents.length)) * 100).toFixed(1)),
  };
}

const TRAILING_NAME_PUNCT_RE = /[。！？，、.,;:；：!?\s]+$/gu;

function cleanCharacterName(raw: string): string {
  return raw.trim().replace(TRAILING_NAME_PUNCT_RE, '').trim();
}

function extractCharacterVoicePack(
  chList: readonly MacroChapterInput[],
  char: MacroCharacterSignalInput,
): CharacterVoiceDialoguePack {
  const cleanName = cleanCharacterName(char.name);
  const names = [cleanName, ...(char.aliases ?? []).map(cleanCharacterName)]
    .map((n) => n.toLowerCase())
    .filter(Boolean);
  const quotes: string[] = [];
  for (const ch of chList) {
    for (const para of ch.text.split(/\n+/)) {
      const lower = para.toLowerCase();
      if (!names.some((n) => lower.includes(n))) continue;
      DIALOGUE_RE.lastIndex = 0;
      for (let m = DIALOGUE_RE.exec(para); m !== null; m = DIALOGUE_RE.exec(para))
        if (m[1]?.trim()) quotes.push(m[1].trim());
    }
  }
  const earlyDialogues = quotes.slice(0, 5);
  const lateDialogues = quotes.length > 5 ? quotes.slice(-5) : [];
  const avg = (arr: readonly string[]): number =>
    arr.length ? Number((arr.reduce((s, q) => s + q.length, 0) / arr.length).toFixed(2)) : 0;
  const mean = avg(quotes);
  const lengthVariance =
    quotes.length > 1
      ? Number((quotes.reduce((s, q) => s + (q.length - mean) ** 2, 0) / quotes.length).toFixed(2))
      : 0;
  const joined = quotes.join('').replace(/[\s\p{P}\p{S}]+/gu, '');
  const uniq = new Set<string>();
  for (let i = 0; i < joined.length - 1; i += 1) uniq.add(joined.slice(i, i + 2));
  return {
    entityId: char.entityId,
    name: cleanName,
    earlyDialogues,
    lateDialogues,
    earlyAvgLen: avg(earlyDialogues),
    lateAvgLen: avg(lateDialogues),
    lengthVariance,
    vocabRichness: joined.length > 1 ? Number((uniq.size / (joined.length - 1)).toFixed(3)) : 0,
  };
}

function scanAiClicheHeatmap(chapters: readonly MacroChapterInput[]): MacroAiClicheHeatEntry[] {
  const hits = new Map<string, { total: number; chapterIds: Set<string> }>();
  for (const ch of chapters) {
    for (const stem of AI_CLICHE_STEMS) {
      let idx = 0;
      let count = 0;
      while ((idx = ch.text.indexOf(stem, idx)) !== -1) {
        count += 1;
        idx += stem.length;
      }
      if (count > 0) {
        const cur = hits.get(stem) ?? { total: 0, chapterIds: new Set<string>() };
        cur.total += count;
        cur.chapterIds.add(ch.chapterId);
        hits.set(stem, cur);
      }
    }
  }
  return [...hits.entries()]
    .map(([ngram, v]) => ({ ngram, totalCount: v.total, chapterIds: [...v.chapterIds] }))
    .filter((e) => e.totalCount >= 3 || e.chapterIds.length >= 2)
    .sort((a, b) => b.totalCount - a.totalCount || b.chapterIds.length - a.chapterIds.length)
    .slice(0, 12);
}

function loadDepictionExposurePoints(
  input: PackMacroEvidenceInput,
  visibleChapters: readonly MacroChapterInput[],
): MacroDepictionExposurePoint[] {
  const orderById = new Map(visibleChapters.map((c) => [c.chapterId, c.order]));
  if (input.signals?.depictionExposures)
    return input.signals.depictionExposures.filter((p) => orderById.has(p.chapterId));
  const db = input.signals?.db;
  if (
    !db ||
    visibleChapters.length === 0 ||
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_depiction_exposure' LIMIT 1",
      )
      .get()
  )
    return [];
  const scopeClause = input.allowAdult
    ? "rating_scope IN ('general', 'adult_only')"
    : "rating_scope = 'general'";
  const rows = db
    .prepare(
      `SELECT chapter_id, entity_id, facet_id, facet_kind, excerpt FROM project_depiction_exposure WHERE project_id = ? AND ${scopeClause} AND is_flashback = 0 AND entity_id != '__scanned__' AND chapter_id IN (SELECT value FROM json_each(?))`,
    )
    .all(input.projectId, JSON.stringify(visibleChapters.map((c) => c.chapterId))) as Array<{
    chapter_id: string;
    entity_id: string;
    facet_id: string;
    facet_kind: string;
    excerpt: string;
  }>;
  return rows
    .filter((r) => r.entity_id !== '__scanned__' && !r.entity_id.startsWith('indulgence:'))
    .map((r) => ({
      chapterId: r.chapter_id,
      order: orderById.get(r.chapter_id) ?? 0,
      entityId: r.entity_id,
      facetId: r.facet_id,
      facetKind: r.facet_kind,
      excerpt: r.excerpt,
    }));
}

export function detectBeatMonotonyFindings(
  input: PackMacroEvidenceInput,
  visibleChapters: readonly MacroChapterInput[],
  pushFinding: MacroPushFindingFn,
): {
  beatClusters: CrossUnitBeatCluster[];
  conflictComparisons: Array<{ chapterId: string; unitId: string; signature: string }>;
} {
  const unitChapterMap: Record<string, string> = {};
  for (const ch of visibleChapters)
    unitChapterMap[ch.chapterId] = ch.unitId ?? `u_${Math.floor((ch.order - 1) / 8)}`;
  let beatClusters: CrossUnitBeatCluster[] = [];
  if (input.signals?.db && input.signals.monotonyVectorConfig) {
    try {
      beatClusters = clusterCrossUnitBeatMonotony(input.signals.db, {
        projectId: input.projectId,
        unitChapterMap,
        allowAdult: input.allowAdult,
        ...input.signals.monotonyVectorConfig,
      });
    } catch {
      beatClusters = [];
    }
  }
  const conflictComparisons = visibleChapters
    .filter((c) => c.conflictPattern?.solution || c.conflictPattern?.opener)
    .map((c) => ({
      chapterId: c.chapterId,
      unitId: unitChapterMap[c.chapterId]!,
      signature: [
        c.conflictPattern?.opener ?? '',
        c.conflictPattern?.obstacle ?? '',
        c.conflictPattern?.solution ?? '',
        c.conflictPattern?.landing ?? '',
      ]
        .map((s) => s.trim().toLowerCase())
        .join('|'),
    }));
  const bySig = new Map<string, { chapters: string[]; units: Set<string> }>();
  for (const row of conflictComparisons) {
    if (!row.signature.replace(/\|/g, '')) continue;
    const entry = bySig.get(row.signature) ?? { chapters: [], units: new Set<string>() };
    entry.chapters.push(row.chapterId);
    entry.units.add(row.unitId);
    bySig.set(row.signature, entry);
  }
  for (const cl of beatClusters)
    pushFinding(
      'homogenized_plot_solution',
      'warning',
      cl.chapterIds,
      { avgCosine: cl.avgCosine, unitCount: cl.unitIds.length, clusterId: cl.clusterId },
      { evidenceExcerpts: cl.members.map((m) => m.excerpt) },
    );
  for (const [sig, entry] of bySig.entries())
    if (entry.units.size >= 2 || entry.chapters.length >= 3)
      pushFinding('homogenized_plot_solution', 'warning', entry.chapters, {
        unitCount: entry.units.size,
        repeatCount: entry.chapters.length,
        signature: sig.slice(0, 80),
      });
  return { beatClusters, conflictComparisons };
}

export function detectCharacterFindings(
  input: PackMacroEvidenceInput,
  visibleChapters: readonly MacroChapterInput[],
  orderById: ReadonlyMap<string, number>,
  tail3Ids: string[],
  pushFinding: MacroPushFindingFn,
): {
  characterVoices: CharacterVoiceDialoguePack[];
  characterArcs: MacroVolumeLedgerDigest['characterArcs'];
} {
  const characterVoices: CharacterVoiceDialoguePack[] = [];
  const characterArcs: MacroVolumeLedgerDigest['characterArcs'] = [];
  for (const chChar of input.signals?.characters ?? []) {
    const cleanName = cleanCharacterName(chChar.name) || chChar.entityId;
    const voice = extractCharacterVoicePack(visibleChapters, chChar);
    characterVoices.push(voice);
    for (const st of chChar.stateTransitions ?? [])
      if (!st.chapterId || orderById.has(st.chapterId))
        characterArcs.push({ entityId: chChar.entityId, name: cleanName, ...st });
    if ((chChar.revealStagnantChapters ?? 0) >= 12)
      pushFinding(
        'character_growth_stagnation',
        'warning',
        tail3Ids,
        {
          stagnantChapters: chChar.revealStagnantChapters ?? 0,
          revealLayer: chChar.revealLayer ?? 1,
        },
        { entityIds: [chChar.entityId] },
      );
    const totalActs = (chChar.autonomousDecisions ?? 0) + (chChar.expositionLines ?? 0);
    if (totalActs >= 4 && (chChar.autonomousDecisions ?? 0) / totalActs < 0.25)
      pushFinding(
        'character_toolization',
        'warning',
        tail3Ids,
        {
          autonomousDecisions: chChar.autonomousDecisions ?? 0,
          expositionLines: chChar.expositionLines ?? 0,
        },
        { entityIds: [chChar.entityId] },
      );
    if (
      voice.earlyDialogues.length >= 3 &&
      voice.lateDialogues.length >= 3 &&
      voice.earlyAvgLen > 0 &&
      Math.abs(voice.lateAvgLen - voice.earlyAvgLen) / voice.earlyAvgLen >= 0.45
    ) {
      pushFinding(
        'character_voice_drift',
        'info',
        tail3Ids,
        {
          characterName: cleanName,
          label: `${cleanName} 口吻漂移`,
          summary: `${cleanName} 近期口吻与前期存在漂移（前期均长 ${voice.earlyAvgLen} 字 → 后期均长 ${voice.lateAvgLen} 字）`,
          earlyAvgLen: voice.earlyAvgLen,
          lateAvgLen: voice.lateAvgLen,
          lengthVariance: voice.lengthVariance,
          vocabRichness: voice.vocabRichness,
        },
        {
          entityIds: [chChar.entityId],
          evidenceExcerpts: [
            `【${cleanName}】`,
            ...voice.earlyDialogues.slice(0, 2),
            ...voice.lateDialogues.slice(0, 2),
          ],
        },
      );
    }
  }
  return { characterVoices, characterArcs };
}

export function detectWorldAndPromiseFindings(
  input: PackMacroEvidenceInput,
  visibleChapters: readonly MacroChapterInput[],
  endOrder: number,
  tail2Ids: string[],
  pushFinding: MacroPushFindingFn,
): {
  visiblePromises: MacroPromiseSignalInput[];
  resolved: number;
  open: number;
  overdue: number;
  abandoned: number;
  unresolvedForeshadows: MacroPromiseSignalInput[];
  unresolvedInfoGaps: MacroPromiseSignalInput[];
} {
  for (const ev of input.signals?.worldEvents ?? [])
    if (
      (typeof input.horizonMaxOrdinal !== 'number' || ev.order <= input.horizonMaxOrdinal) &&
      ev.aftermathMentions === 0 &&
      endOrder - ev.order >= 5
    )
      pushFinding(
        'world_amnesia_zero_aftermath',
        'warning',
        [ev.chapterId],
        { eventId: ev.eventId, chaptersWithoutAftermath: endOrder - ev.order },
        { entityIds: [ev.eventId] },
      );
  for (const asset of input.signals?.settingAssets ?? [])
    if (asset.volumeMentions === 0 && visibleChapters.length >= 6 && (asset.weight ?? 1) >= 2)
      pushFinding(
        'zombie_setting_asset',
        'info',
        visibleChapters.slice(0, 2).map((c) => c.chapterId),
        { assetId: asset.assetId, weight: asset.weight ?? 1, volumeMentions: 0 },
        { entityIds: [asset.assetId] },
      );

  const visiblePromises = (input.signals?.promises ?? []).filter(
    (p) =>
      (input.allowAdult || p.ratingScope !== 'adult_only') &&
      (typeof input.horizonMaxOrdinal !== 'number' || p.plantedOrder <= input.horizonMaxOrdinal),
  );
  let resolved = 0;
  let open = 0;
  let overdue = 0;
  let abandoned = 0;
  const unresolvedForeshadows: MacroPromiseSignalInput[] = [];
  const unresolvedInfoGaps: MacroPromiseSignalInput[] = [];
  for (const p of visiblePromises) {
    if (p.status === 'resolved') resolved += 1;
    else if (p.status === 'abandoned') abandoned += 1;
    else {
      open += 1;
      if (p.status === 'overdue' || (p.deadlineOrder != null && p.deadlineOrder <= endOrder))
        overdue += 1;
      (p.kind === 'info_gap' ? unresolvedInfoGaps : unresolvedForeshadows).push(p);
      const staleSpan = endOrder - (p.lastAdvancedOrder ?? p.plantedOrder);
      if (endOrder - p.plantedOrder > 25 && staleSpan > 20)
        pushFinding(
          'suspense_shelf_life_expired',
          'warning',
          tail2Ids,
          { itemId: p.itemId, ageChapters: endOrder - p.plantedOrder, staleSpan },
          { entityIds: [p.itemId] },
        );
      if (
        p.kind === 'info_gap' &&
        p.readerKnownOrder !== undefined &&
        (p.protagonistLearnedOrder ?? endOrder) - p.readerKnownOrder > 15
      )
        pushFinding(
          'epistemic_gap_stall',
          'warning',
          tail2Ids,
          {
            itemId: p.itemId,
            lagChapters: (p.protagonistLearnedOrder ?? endOrder) - p.readerKnownOrder,
          },
          { entityIds: [p.itemId] },
        );
    }
  }
  return {
    visiblePromises,
    resolved,
    open,
    overdue,
    abandoned,
    unresolvedForeshadows,
    unresolvedInfoGaps,
  };
}

export function detectStyleAndDepictionFindings(
  input: PackMacroEvidenceInput,
  visibleChapters: readonly MacroChapterInput[],
  endOrder: number,
  pushFinding: MacroPushFindingFn,
): MacroAiClicheHeatEntry[] {
  const totalDays = visibleChapters.reduce((s, c) => s + (c.inStoryDaysElapsed ?? 0), 0);
  const totalMajorEvents = visibleChapters.reduce((s, c) => s + (c.majorEventCount ?? 0), 0);
  if (totalMajorEvents >= 3 && totalDays > 0 && totalMajorEvents / totalDays >= 0.6)
    pushFinding(
      'timeline_density_distortion',
      'warning',
      visibleChapters.map((c) => c.chapterId),
      {
        totalDays: Number(totalDays.toFixed(2)),
        totalMajorEvents,
        eventsPerDay: Number((totalMajorEvents / totalDays).toFixed(2)),
      },
    );
  if (visibleChapters.length >= 6) {
    const win = Math.min(5, Math.floor(visibleChapters.length / 2));
    const head = visibleChapters.slice(0, win).map(estimateStyleMetrics);
    const tail = visibleChapters.slice(-win).map(estimateStyleMetrics);
    const avgK = (arr: typeof head, k: 'cv' | 'purple'): number =>
      arr.reduce((s, x) => s + x[k], 0) / Math.max(1, arr.length);
    const [headCv, tailCv, headPurple, tailPurple] = [
      avgK(head, 'cv'),
      avgK(tail, 'cv'),
      avgK(head, 'purple'),
      avgK(tail, 'purple'),
    ];
    if ((headCv > 0 && Math.abs(tailCv - headCv) / headCv >= 0.25) || tailPurple - headPurple >= 15)
      pushFinding(
        'prose_style_drift',
        'info',
        visibleChapters.slice(-win).map((c) => c.chapterId),
        {
          headCv: Number(headCv.toFixed(3)),
          tailCv: Number(tailCv.toFixed(3)),
          headPurple: Number(headPurple.toFixed(1)),
          tailPurple: Number(tailPurple.toFixed(1)),
        },
      );
  }
  const aiClicheHeatmap = scanAiClicheHeatmap(visibleChapters);
  if (aiClicheHeatmap[0] && aiClicheHeatmap[0].totalCount >= 4)
    pushFinding('cross_chapter_ai_cliche_ngram', 'warning', aiClicheHeatmap[0].chapterIds, {
      topNgram: aiClicheHeatmap[0].ngram,
      totalCount: aiClicheHeatmap[0].totalCount,
      distinctNgrams: aiClicheHeatmap.length,
    });

  const byFacet = new Map<string, MacroDepictionExposurePoint[]>();
  for (const exp of loadDepictionExposurePoints(input, visibleChapters)) {
    const key = `${exp.entityId}\0${exp.facetId}`;
    const list = byFacet.get(key) ?? [];
    list.push(exp);
    byFacet.set(key, list);
  }
  for (const list of byFacet.values()) {
    list.sort((a, b) => a.order - b.order);
    if (list.length >= 3 && list[list.length - 1]!.order - list[0]!.order <= 12)
      pushFinding(
        'depiction_repetition_fatigue',
        'warning',
        list.map((x) => x.chapterId),
        { facetId: list[0]!.facetId, repeatCount: list.length },
        { entityIds: [list[0]!.entityId] },
      );
    let maxGap = endOrder - list[list.length - 1]!.order;
    for (let i = 1; i < list.length; i += 1)
      maxGap = Math.max(maxGap, list[i]!.order - list[i - 1]!.order);
    if (maxGap >= 25)
      pushFinding(
        'depiction_long_forget_gap',
        'info',
        [list[list.length - 1]!.chapterId],
        { facetId: list[0]!.facetId, gapChapters: maxGap },
        { entityIds: [list[0]!.entityId] },
      );
  }
  return aiClicheHeatmap;
}
