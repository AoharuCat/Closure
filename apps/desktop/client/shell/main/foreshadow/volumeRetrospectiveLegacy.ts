import type Database from 'better-sqlite3';
import type { BoxScriptBudget, MacroAutoFact, RatingScope } from '@closure/shared-contracts';
import { readDriftLedgerSync } from '@closure/desktop-agent';
import { resolveNarrativeOrderMap } from '@closure/storage-engine/db/projectLedgerTemporal';
import type { MacroReviewRecord } from '@closure/storage-engine/db/macroReviewRepository';
import { loadProject } from '../sync';
import type {
  BuildVolumeRetrospectiveInput,
  CharacterGrowthSummary,
  VolumePacingCode,
  VolumeRetrospectivePayload,
  VolumeRetrospectiveRecord,
} from './volumeRetrospectiveEngine';

export const normalizeScope = (scope?: RatingScope): RatingScope =>
  scope === 'adult_only' ? 'adult_only' : 'general';

export const safeParse = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

export function splicePromptSection(prompt: string, tag: string, items: readonly string[]): string {
  const cleaned = items
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
  const base = prompt
    .replace(new RegExp(`(?:\\n)?\\[${tag}\\](?:\\n(?!\\[)[^\\n]*)*`, 'g'), '')
    .trimEnd();
  return cleaned.length === 0
    ? base
    : `${base}\n[${tag}]\n${cleaned.map((l) => `- ${l}`).join('\n')}`;
}

/**
 * Synthesizes handoff markdown from macro review facts and unconditionally overwrites
 * `[author_highlights]` and `[next_volume_mandates]` with the authoritative DB columns.
 */
function synthesizeMacroHandoffPrompt(
  rec: MacroReviewRecord,
  facts: readonly MacroAutoFact[],
  highlights: readonly string[],
  mandates: readonly string[],
  volumeIndex: number,
): string {
  const existing = facts.find(
    (f) =>
      f.code === 'volume_retrospective_handoff' || f.code === 'legacy_volume_retrospective_handoff',
  );
  let base = existing?.summary?.trim() ?? '';
  if (!base) {
    const lines = [
      `[volume_retrospective_handoff volume="${rec.targetId}" index=${volumeIndex} chapters=${rec.startChapterOrder}-${rec.endChapterOrder}]`,
      ...facts.map((f) => `- ${f.summary.trim()}`).filter((l) => l.length > 2),
    ];
    base = lines.join('\n');
  }
  base = splicePromptSection(base, 'author_highlights', highlights);
  base = splicePromptSection(base, 'next_volume_mandates', mandates);
  return base.trim();
}

function inferVolumeIndexFromTarget(
  rec: MacroReviewRecord,
  layer1: Record<string, unknown>,
): number {
  const fromL1 = Number(layer1.volumeIndex);
  if (Number.isInteger(fromL1) && fromL1 >= 1) return fromL1;
  const match = rec.targetId.match(/(\d+)/);
  return match ? Math.max(1, Number(match[1])) : 1;
}

export function extractLegacyRecordFromMacro(
  rec: MacroReviewRecord,
): VolumeRetrospectiveRecord | null {
  const layer1 = safeParse<Record<string, unknown>>(rec.layer1Json, {});
  const facts = safeParse<MacroAutoFact[]>(rec.handoffReadonlyFactsJson, []);
  const highlights = safeParse<string[]>(rec.authorHighlightsJson, []);
  const mandates = safeParse<string[]>(rec.approvedMandatesJson, []);
  const rawPayload =
    typeof layer1.legacyPayloadRaw === 'string'
      ? safeParse<unknown>(layer1.legacyPayloadRaw, null)
      : layer1.legacyPayload;
  if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    const p = rawPayload as Partial<VolumeRetrospectivePayload>;
    if (Array.isArray(p.unresolvedForeshadows) && Array.isArray(p.unresolvedInfoGaps)) {
      const handoffFact = facts.find(
        (f) =>
          f.code === 'volume_retrospective_handoff' ||
          f.code === 'legacy_volume_retrospective_handoff',
      );
      const payload: VolumeRetrospectivePayload = {
        ...(p as VolumeRetrospectivePayload),
        authorHighlights: highlights.length > 0 ? highlights : [...(p.authorHighlights ?? [])],
        nextVolumeMandates: mandates.length > 0 ? mandates : [...(p.nextVolumeMandates ?? [])],
      };
      return {
        retroId: rec.reviewId,
        projectId: rec.projectId,
        volumeId: rec.targetId,
        volumeIndex: Number(layer1.volumeIndex ?? payload.volumeIndex ?? 1),
        startChapterOrder: rec.startChapterOrder,
        endChapterOrder: rec.endChapterOrder,
        ratingScope: rec.ratingScope,
        payload,
        handoffPrompt:
          handoffFact?.summary ??
          (typeof layer1.handoffPrompt === 'string' ? layer1.handoffPrompt : ''),
        createdAtMs: rec.createdAtMs,
        updatedAtMs: rec.updatedAtMs,
      };
    }
  }
  // Synthesize handoff record directly from MacroReviewEngine outputs (no legacyPayload).
  if (facts.length === 0 && highlights.length === 0 && mandates.length === 0) return null;
  const volumeIndex = inferVolumeIndexFromTarget(rec, layer1);
  const handoffPrompt = synthesizeMacroHandoffPrompt(rec, facts, highlights, mandates, volumeIndex);
  if (!handoffPrompt) return null;
  const metrics = (
    layer1.metrics && typeof layer1.metrics === 'object' ? layer1.metrics : {}
  ) as Record<string, unknown>;
  const chapterCount = Number(
    layer1.chapterCount ?? Math.max(0, rec.endChapterOrder - rec.startChapterOrder + 1),
  );
  const avgWordCountPerChapter = Number(metrics.avgWordCountPerChapter ?? 0);
  const unresolvedThreadCount = Number(metrics.unresolvedThreadCount ?? 0);
  const fulfillmentRate = Number(metrics.fulfillmentRate ?? 1);
  const pacingCode: VolumePacingCode =
    chapterCount === 0
      ? 'volume.retrospective.pacing.empty'
      : 'volume.retrospective.pacing.summary';
  const payload: VolumeRetrospectivePayload = {
    volumeId: rec.targetId,
    volumeIndex,
    volumeTitle: rec.targetId,
    startChapterOrder: rec.startChapterOrder,
    endChapterOrder: rec.endChapterOrder,
    unresolvedForeshadows: [],
    unresolvedInfoGaps: [],
    characterGrowth: [],
    promiseFulfillment: {
      total: 0,
      resolved: 0,
      open: unresolvedThreadCount,
      overdue: 0,
      abandoned: 0,
      fulfillmentRate,
    },
    pacing: {
      chapterCount,
      totalWordCount: chapterCount * avgWordCountPerChapter,
      avgWordCountPerChapter,
      minWordCount: avgWordCountPerChapter,
      maxWordCount: avgWordCountPerChapter,
      unresolvedThreadCount,
      pacingCode,
      pacingParams: {
        chapterCount,
        avgWordCountPerChapter,
        minWordCount: avgWordCountPerChapter,
        maxWordCount: avgWordCountPerChapter,
        unresolvedThreadCount,
      },
      pacingNote: `chapters=${chapterCount} avgWords=${avgWordCountPerChapter} unresolvedThreads=${unresolvedThreadCount}`,
    },
    authorHighlights: highlights,
    nextVolumeMandates: mandates,
  };
  return {
    retroId: rec.reviewId,
    projectId: rec.projectId,
    volumeId: rec.targetId,
    volumeIndex,
    startChapterOrder: rec.startChapterOrder,
    endChapterOrder: rec.endChapterOrder,
    ratingScope: rec.ratingScope,
    payload,
    handoffPrompt,
    createdAtMs: rec.createdAtMs,
    updatedAtMs: rec.updatedAtMs,
  };
}

export function collectVolumeCharacterGrowth(
  db: Database.Database,
  options: {
    projectId: string;
    chapterOrder: readonly string[];
    startChapterOrder: number;
    endChapterOrder: number;
    allowedScopes: readonly RatingScope[];
  },
): CharacterGrowthSummary[] {
  const orderOf = resolveNarrativeOrderMap(options.chapterOrder);
  const scopeClause = options.allowedScopes.length === 1 ? ' AND rating_scope = ?' : '';
  const params: unknown[] =
    options.allowedScopes.length === 1
      ? [options.projectId, options.allowedScopes[0]]
      : [options.projectId];
  const rows = db
    .prepare(
      `SELECT * FROM project_temporal_facts WHERE project_id = ? AND status IN ('confirmed', 'superseded') AND fact_kind = 'state'${scopeClause}`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  const byTrack = new Map<
    string,
    Array<{
      subjectKey: string;
      subjectName: string;
      predicate: string;
      value: string;
      chapterId: string | null;
      order: number;
    }>
  >();
  for (const r of rows) {
    const fromId = r.valid_from_chapter_id == null ? null : String(r.valid_from_chapter_id);
    const rawIdx = fromId == null ? -1 : orderOf.get(fromId);
    if (rawIdx === undefined) continue;
    const item = {
      subjectKey: String(r.subject_key),
      subjectName: String(r.subject_name),
      predicate: String(r.predicate),
      value: String(r.value),
      chapterId: fromId,
      order: rawIdx === -1 ? 0 : rawIdx + 1,
    };
    const key = `${item.subjectKey}\0${item.predicate}`;
    const list = byTrack.get(key) ?? [];
    list.push(item);
    byTrack.set(key, list);
  }
  const summaries: CharacterGrowthSummary[] = [];
  for (const list of byTrack.values()) {
    list.sort((a, b) => a.order - b.order);
    let baseline: string | null = null;
    let latest: (typeof list)[number] | null = null;
    for (const item of list) {
      if (item.order < options.startChapterOrder) baseline = item.value;
      else if (item.order <= options.endChapterOrder) latest = item;
    }
    if (latest && latest.value !== baseline) {
      summaries.push({
        subjectKey: latest.subjectKey,
        subjectName: latest.subjectName,
        predicate: latest.predicate,
        fromValue: baseline,
        toValue: latest.value,
        chapterId: latest.chapterId,
      });
    }
  }
  return summaries.sort(
    (a, b) => a.subjectName.localeCompare(b.subjectName) || a.predicate.localeCompare(b.predicate),
  );
}

export function collectOptionalWave19bVolumeSignals(input: BuildVolumeRetrospectiveInput) {
  let boxScriptBudgetSummary = input.boxScriptBudgetSummary;
  let proseDriftDigest = input.proseDriftDigest;
  let organicElevations = input.organicElevations ? [...input.organicElevations] : undefined;
  if (input.projectPath) {
    try {
      const doc = loadProject(input.projectPath) as Record<string, unknown> | null;
      const phases = Array.isArray(
        ((doc?.outline_v2 ?? doc?.outline) as { phases?: unknown } | undefined)?.phases,
      )
        ? ((doc?.outline_v2 ?? doc?.outline) as { phases: Array<Record<string, unknown>> }).phases
        : [];
      const b = (
        phases.find((p) => p?.id === input.volumeId) ?? phases[Math.max(0, input.volumeIndex - 1)]
      )?.boxScriptBudget as BoxScriptBudget | undefined;
      if (!boxScriptBudgetSummary && b && typeof b === 'object') {
        const heavy = Array.isArray(b.heavyFocusSceneIds) ? [...b.heavyFocusSceneIds] : [];
        const parts = [
          b.volumePhilosophyMix ? `调性混配=${b.volumePhilosophyMix}` : '',
          heavy.length ? `重场焦点=${heavy.length}场` : '',
          b.dipBeforeRise ? `蓄压=${b.dipBeforeRise}` : '',
          typeof b.castCapacityMax === 'number' ? `人物容量上限=${b.castCapacityMax}` : '',
        ].filter(Boolean);
        boxScriptBudgetSummary = {
          ...b,
          heavyFocusSceneIds: heavy,
          completionNote: parts.length ? parts.join('；') : '已配置分卷盒剧本预算',
        };
      }
      if (!organicElevations) {
        const rawDec = (doc?.novel as { story_decisions?: unknown } | undefined)?.story_decisions;
        if (Array.isArray(rawDec)) {
          organicElevations = rawDec
            .filter((d): d is Record<string, unknown> =>
              Boolean(
                d &&
                  typeof d === 'object' &&
                  (d as Record<string, unknown>).source === 'accept_as_truth' &&
                  (d as Record<string, unknown>).status !== 'dropped' &&
                  (d as Record<string, unknown>).status !== 'superseded',
              ),
            )
            .map((d) => ({
              id: String(d.id ?? '').trim(),
              summary: String(d.summary ?? '').trim(),
              reason: String(d.reason ?? '').trim() || '正文有机升格并接受为新真相',
              ...(typeof d.relatedEpisodeId === 'string' && d.relatedEpisodeId.trim()
                ? { relatedEpisodeId: d.relatedEpisodeId.trim() }
                : {}),
            }))
            .filter((d) => d.id && d.summary)
            .slice(-12);
        }
      }
    } catch {
      /* best-effort pure-read */
    }
    if (!proseDriftDigest) {
      try {
        const recent = readDriftLedgerSync(input.projectPath).entries.slice(-5);
        if (recent.length > 0) {
          const n = recent.length;
          const avgCv = Number((recent.reduce((s, e) => s + e.burstinessCv, 0) / n).toFixed(3));
          const avgMtld = Number((recent.reduce((s, e) => s + e.mtld, 0) / n).toFixed(2));
          const avgPurple = Number(
            (recent.reduce((s, e) => s + e.purpleProseRiskScore, 0) / n).toFixed(1),
          );
          proseDriftDigest = {
            chaptersEvaluated: recent.map((e) => e.chapterId),
            avgBurstinessCv: avgCv,
            avgMtld,
            avgPurpleProseRisk: avgPurple,
            summaryNote: `近${n}章文体均值 CV=${avgCv} / MTLD=${avgMtld} / 紫散文风险=${avgPurple}`,
          };
        }
      } catch {
        /* best-effort pure-read */
      }
    }
  }
  return { boxScriptBudgetSummary, proseDriftDigest, organicElevations };
}
