import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { BoxScriptBudget, EffectiveRatingTrack, RatingScope } from '@closure/shared-contracts';
import { readDriftLedgerSync } from '@closure/desktop-agent';
import {
  isProjectSqliteDatabaseOpen,
  openProjectSqliteDatabase,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  appendLedgerEvent,
  listChapterArchives,
  resolveAllowedRatingScopes,
} from '@closure/storage-engine/db/projectLedgerEvents';
import {
  resolveNarrativeOrderMap,
  type TemporalFactRecord,
} from '@closure/storage-engine/db/projectLedgerTemporal';
import { loadProject } from '../sync';
import {
  listForeshadowItems,
  type ForeshadowItemRecord,
} from '@closure/storage-engine/foreshadow/foreshadowLedgerService';

export interface CharacterGrowthSummary {
  readonly subjectKey: string;
  readonly subjectName: string;
  readonly predicate: string;
  readonly fromValue: string | null;
  readonly toValue: string;
  readonly chapterId: string | null;
}

export interface VolumePromiseFulfillmentSummary {
  readonly total: number;
  readonly resolved: number;
  readonly open: number;
  readonly overdue: number;
  readonly abandoned: number;
  readonly fulfillmentRate: number;
}

export type VolumePacingCode =
  'volume.retrospective.pacing.empty' | 'volume.retrospective.pacing.summary';

export interface VolumePacingSummary {
  readonly chapterCount: number;
  readonly totalWordCount: number;
  readonly avgWordCountPerChapter: number;
  readonly minWordCount: number;
  readonly maxWordCount: number;
  readonly unresolvedThreadCount: number;
  /** Structured language-neutral i18n code (multilingual-contract §2.1). */
  readonly pacingCode: VolumePacingCode;
  readonly pacingParams: Readonly<{
    chapterCount: number;
    avgWordCountPerChapter: number;
    minWordCount: number;
    maxWordCount: number;
    unresolvedThreadCount: number;
  }>;
  readonly pacingNote: string;
}

export interface VolumeBoxScriptBudgetSummary {
  readonly volumePhilosophyMix?: string;
  readonly dipBeforeRise?: string;
  readonly heavyFocusSceneIds: readonly string[];
  readonly functionalSummaryNotes?: string;
  readonly castCapacityMax?: number;
  readonly completionNote: string;
}
export interface VolumeProseDriftDigest {
  readonly chaptersEvaluated: readonly string[];
  readonly avgBurstinessCv: number;
  readonly avgMtld: number;
  readonly avgPurpleProseRisk: number;
  readonly summaryNote: string;
}
export interface VolumeOrganicElevationItem {
  readonly id: string;
  readonly summary: string;
  readonly reason: string;
  readonly relatedEpisodeId?: string;
}

export interface VolumeRetrospectivePayload {
  readonly volumeId: string;
  readonly volumeIndex: number;
  readonly volumeTitle: string;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly unresolvedForeshadows: readonly ForeshadowItemRecord[];
  readonly unresolvedInfoGaps: readonly ForeshadowItemRecord[];
  readonly characterGrowth: readonly CharacterGrowthSummary[];
  readonly promiseFulfillment: VolumePromiseFulfillmentSummary;
  readonly pacing: VolumePacingSummary;
  readonly authorHighlights: readonly string[];
  readonly nextVolumeMandates: readonly string[];
  readonly boxScriptBudgetSummary?: VolumeBoxScriptBudgetSummary;
  readonly proseDriftDigest?: VolumeProseDriftDigest;
  readonly organicElevations?: readonly VolumeOrganicElevationItem[];
}

export interface VolumeRetrospectiveRecord {
  readonly retroId: string;
  readonly projectId: string;
  readonly volumeId: string;
  readonly volumeIndex: number;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly ratingScope: RatingScope;
  readonly payload: VolumeRetrospectivePayload;
  readonly handoffPrompt: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface BuildVolumeRetrospectiveInput {
  readonly projectId: string;
  readonly volumeId: string;
  readonly volumeIndex: number;
  readonly volumeTitle?: string;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  /** Canonical chapter order list used to attribute temporal facts to chapters inside this volume. */
  readonly chapterOrder: readonly string[];
  readonly authorHighlights?: readonly string[];
  readonly nextVolumeMandates?: readonly string[];
  /** Optional project root to read volume `boxScriptBudget`, 5-chapter drift ledger, and `accept_as_truth` organic elevations (pure-read). */
  readonly projectPath?: string;
  readonly boxScriptBudgetSummary?: VolumeBoxScriptBudgetSummary;
  readonly proseDriftDigest?: VolumeProseDriftDigest;
  readonly organicElevations?: readonly VolumeOrganicElevationItem[];
  readonly targetTrack?: EffectiveRatingTrack;
  readonly ratingScope?: RatingScope;
  readonly nowMs?: number;
}

export interface NextVolumeOpeningContext {
  readonly sourceVolumeId: string;
  readonly sourceVolumeIndex: number;
  readonly targetVolumeIndex: number;
  readonly ratingScope: RatingScope;
  readonly carryOverForeshadowIds: readonly string[];
  readonly carryOverInfoGapIds: readonly string[];
  readonly handoffPrompt: string;
  readonly payload: VolumeRetrospectivePayload;
}

function normalizeScope(scope?: RatingScope): RatingScope {
  return scope === 'adult_only' ? 'adult_only' : 'general';
}

function collectVolumeCharacterGrowth(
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
  const clauses = [
    'project_id = ?',
    "status IN ('confirmed', 'superseded')",
    "fact_kind = 'state'",
  ];
  const params: unknown[] = [options.projectId];
  if (options.allowedScopes.length === 1) {
    clauses.push('rating_scope = ?');
    params.push(options.allowedScopes[0]);
  }
  const rows = db
    .prepare(`SELECT * FROM project_temporal_facts WHERE ${clauses.join(' AND ')}`)
    .all(...params) as Array<Record<string, unknown>>;

  const facts: Array<{
    fact: Pick<
      TemporalFactRecord,
      'subjectKey' | 'subjectName' | 'predicate' | 'value' | 'validFromChapterId'
    >;
    order: number;
  }> = [];

  for (const r of rows) {
    const fromId = r.valid_from_chapter_id == null ? null : String(r.valid_from_chapter_id);
    // Align 0-based narrative order map (`orderOf`) with 1-based `startChapterOrder..endChapterOrder`.
    const rawIdx = fromId == null ? -1 : orderOf.get(fromId);
    if (rawIdx === undefined) continue;
    const ord = rawIdx === -1 ? 0 : rawIdx + 1;
    facts.push({
      fact: {
        subjectKey: String(r.subject_key),
        subjectName: String(r.subject_name),
        predicate: String(r.predicate),
        value: String(r.value),
        validFromChapterId: fromId,
      },
      order: ord,
    });
  }

  // Group by (subjectKey, predicate) in narrative order to detect transitions occurring inside [start..end].
  const byTrack = new Map<string, typeof facts>();
  for (const item of facts) {
    const key = `${item.fact.subjectKey}\0${item.fact.predicate}`;
    const list = byTrack.get(key) ?? [];
    list.push(item);
    byTrack.set(key, list);
  }

  const summaries: CharacterGrowthSummary[] = [];
  for (const list of byTrack.values()) {
    list.sort((a, b) => a.order - b.order);
    let baselineValue: string | null = null;
    let latestInVolume: (typeof list)[number] | null = null;
    for (const item of list) {
      if (item.order < options.startChapterOrder) {
        baselineValue = item.fact.value;
      } else if (item.order >= options.startChapterOrder && item.order <= options.endChapterOrder) {
        latestInVolume = item;
      }
    }
    if (latestInVolume && latestInVolume.fact.value !== baselineValue) {
      summaries.push({
        subjectKey: latestInVolume.fact.subjectKey,
        subjectName: latestInVolume.fact.subjectName,
        predicate: latestInVolume.fact.predicate,
        fromValue: baselineValue,
        toValue: latestInVolume.fact.value,
        chapterId: latestInVolume.fact.validFromChapterId,
      });
    }
  }

  return summaries.sort(
    (a, b) => a.subjectName.localeCompare(b.subjectName) || a.predicate.localeCompare(b.predicate),
  );
}

function buildHandoffPrompt(payload: VolumeRetrospectivePayload): string {
  const lines: string[] = [
    `[volume_retrospective_handoff volume="${payload.volumeTitle || payload.volumeId}" index=${payload.volumeIndex} chapters=${payload.startChapterOrder}-${payload.endChapterOrder}]`,
    `fulfillment=${payload.promiseFulfillment.resolved}/${payload.promiseFulfillment.total} (${Math.round(payload.promiseFulfillment.fulfillmentRate * 100)}%) | overdue=${payload.promiseFulfillment.overdue} | pacing=${payload.pacing.pacingNote}`,
  ];

  if (payload.unresolvedForeshadows.length > 0) {
    lines.push('[carry_over_foreshadows]');
    for (const fs of payload.unresolvedForeshadows.slice(0, 12)) {
      const deadline =
        fs.deadlineChapterOrder !== null ? ` deadline<=ch${fs.deadlineChapterOrder}` : '';
      lines.push(`- (${fs.kind}/${fs.status}${deadline}) ${fs.title}: ${fs.summary}`);
    }
  }

  if (payload.unresolvedInfoGaps.length > 0) {
    lines.push('[carry_over_info_gaps]');
    for (const gap of payload.unresolvedInfoGaps.slice(0, 8)) {
      const holder = gap.holderCharacter ? `holder=${gap.holderCharacter}` : 'holder=unassigned';
      const dark =
        gap.secretFromCharacters.length > 0
          ? ` secretFrom=${gap.secretFromCharacters.join('/')}`
          : '';
      lines.push(`- ${gap.title} (${holder}${dark}): ${gap.summary}`);
    }
  }

  if (payload.characterGrowth.length > 0) {
    lines.push('[volume_character_growth]');
    for (const g of payload.characterGrowth.slice(0, 12)) {
      const transition = g.fromValue ? `${g.fromValue} -> ${g.toValue}` : `-> ${g.toValue}`;
      lines.push(`- ${g.subjectName}.${g.predicate}: ${transition}`);
    }
  }

  const cleanHighlights = payload.authorHighlights.map((h) => h.trim()).filter(Boolean);
  if (cleanHighlights.length > 0) {
    lines.push('[author_highlights]');
    for (const h of cleanHighlights.slice(0, 8)) {
      lines.push(`- ${h}`);
    }
  }

  const cleanMandates = payload.nextVolumeMandates.map((m) => m.trim()).filter(Boolean);
  if (cleanMandates.length > 0) {
    lines.push('[next_volume_mandates]');
    for (const m of cleanMandates.slice(0, 6)) {
      lines.push(`- ${m}`);
    }
  }

  if (payload.boxScriptBudgetSummary) {
    const bs = payload.boxScriptBudgetSummary;
    lines.push('[volume_box_script_budget]', `- ${bs.completionNote}`);
    if (bs.volumePhilosophyMix) lines.push(`- philosophy_mix: ${bs.volumePhilosophyMix}`);
    if (bs.heavyFocusSceneIds.length > 0)
      lines.push(`- heavy_focus_scenes: ${bs.heavyFocusSceneIds.join(', ')}`);
  }
  if (payload.proseDriftDigest && payload.proseDriftDigest.chaptersEvaluated.length > 0) {
    const pd = payload.proseDriftDigest;
    lines.push(
      '[volume_prose_drift_digest]',
      `- chapters=${pd.chaptersEvaluated.join(',')} | ${pd.summaryNote}`,
    );
  }
  if (payload.organicElevations && payload.organicElevations.length > 0) {
    lines.push('[volume_organic_elevations]');
    for (const elev of payload.organicElevations.slice(0, 8)) {
      lines.push(
        `- ${elev.summary}${elev.relatedEpisodeId ? ` (${elev.relatedEpisodeId})` : ''}: ${elev.reason}`,
      );
    }
  }
  return lines.join('\n');
}

function collectOptionalWave19bVolumeSignals(input: BuildVolumeRetrospectiveInput): {
  boxScriptBudgetSummary?: VolumeBoxScriptBudgetSummary;
  proseDriftDigest?: VolumeProseDriftDigest;
  organicElevations?: VolumeOrganicElevationItem[];
} {
  let boxScriptBudgetSummary = input.boxScriptBudgetSummary;
  let proseDriftDigest = input.proseDriftDigest;
  let organicElevations = input.organicElevations ? [...input.organicElevations] : undefined;
  if (input.projectPath && existsSync(input.projectPath)) {
    try {
      const doc = loadProject(input.projectPath) as Record<string, unknown> | null;
      const rawOutline = doc?.outline_v2 ?? doc?.outline;
      if (!boxScriptBudgetSummary && rawOutline && typeof rawOutline === 'object') {
        const phases = Array.isArray((rawOutline as { phases?: unknown }).phases)
          ? (rawOutline as { phases: Array<Record<string, unknown>> }).phases
          : [];
        const matched =
          phases.find((p) => p?.id === input.volumeId) ??
          phases[Math.max(0, input.volumeIndex - 1)];
        const b = matched?.boxScriptBudget as BoxScriptBudget | undefined;
        if (b && typeof b === 'object') {
          const heavy = Array.isArray(b.heavyFocusSceneIds) ? [...b.heavyFocusSceneIds] : [];
          const parts = [
            b.volumePhilosophyMix ? `调性混配=${b.volumePhilosophyMix}` : '',
            heavy.length > 0 ? `重场焦点=${heavy.length}场` : '',
            b.dipBeforeRise ? `蓄压=${b.dipBeforeRise}` : '',
            typeof b.castCapacityMax === 'number' ? `人物容量上限=${b.castCapacityMax}` : '',
          ].filter(Boolean);
          boxScriptBudgetSummary = {
            ...(b.volumePhilosophyMix ? { volumePhilosophyMix: b.volumePhilosophyMix } : {}),
            ...(b.dipBeforeRise ? { dipBeforeRise: b.dipBeforeRise } : {}),
            heavyFocusSceneIds: heavy,
            ...(b.functionalSummaryNotes
              ? { functionalSummaryNotes: b.functionalSummaryNotes }
              : {}),
            ...(typeof b.castCapacityMax === 'number'
              ? { castCapacityMax: b.castCapacityMax }
              : {}),
            completionNote: parts.length > 0 ? parts.join('；') : '已配置分卷盒剧本预算',
          };
        }
      }
      if (!organicElevations) {
        const rawDec = (doc?.novel as { story_decisions?: unknown } | undefined)?.story_decisions;
        if (Array.isArray(rawDec)) {
          const found: VolumeOrganicElevationItem[] = [];
          for (const item of rawDec) {
            if (!item || typeof item !== 'object') continue;
            const d = item as Record<string, unknown>;
            if (
              d.source !== 'accept_as_truth' ||
              d.status === 'dropped' ||
              d.status === 'superseded'
            )
              continue;
            const id = typeof d.id === 'string' ? d.id.trim() : '';
            const summary = typeof d.summary === 'string' ? d.summary.trim() : '';
            if (!id || !summary) continue;
            found.push({
              id,
              summary,
              reason:
                (typeof d.reason === 'string' && d.reason.trim()) || '正文有机升格并接受为新真相',
              ...(typeof d.relatedEpisodeId === 'string' && d.relatedEpisodeId.trim()
                ? { relatedEpisodeId: d.relatedEpisodeId.trim() }
                : {}),
            });
          }
          if (found.length > 0) organicElevations = found.slice(-12);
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
  return {
    ...(boxScriptBudgetSummary ? { boxScriptBudgetSummary } : {}),
    ...(proseDriftDigest ? { proseDriftDigest } : {}),
    ...(organicElevations && organicElevations.length > 0 ? { organicElevations } : {}),
  };
}

/**
 * `#4` Volume Retrospective & Next-Volume Carry-Over Builder:
 * Aggregates unresolved foreshadows, active `info_gap`s, confirmed character state transitions,
 * promise fulfillment metrics, and chapter pacing statistics for a completed volume, then
 * persists the structured carry-over pack into `.closure/project.sqlite` for automatic
 * injection into the next volume's opening context.
 */
export function buildVolumeRetrospective(
  db: Database.Database,
  input: BuildVolumeRetrospectiveInput,
): VolumeRetrospectiveRecord {
  const now = input.nowMs ?? Date.now();
  const allowedScopes = resolveAllowedRatingScopes(input);
  // Fail-Closed dual-track: general/all_ages can NEVER persist adult_only; adult-capable tracks honor input.ratingScope.
  const persistScope: RatingScope = allowedScopes.includes('adult_only')
    ? normalizeScope(input.ratingScope)
    : 'general';

  const allItemsAtEnd = listForeshadowItems(db, {
    projectId: input.projectId,
    chapterTimeHorizon: input.endChapterOrder,
    targetTrack: input.targetTrack,
    ratingScope: persistScope,
  });

  const volumeRelevantItems = allItemsAtEnd.filter(
    (item) =>
      item.volumeId === input.volumeId ||
      (item.plantedChapterOrder >= input.startChapterOrder &&
        item.plantedChapterOrder <= input.endChapterOrder) ||
      (item.status !== 'resolved' && item.status !== 'abandoned'),
  );

  let resolvedCount = 0;
  let openCount = 0;
  let overdueCount = 0;
  let abandonedCount = 0;
  const unresolvedForeshadows: ForeshadowItemRecord[] = [];
  const unresolvedInfoGaps: ForeshadowItemRecord[] = [];

  for (const item of volumeRelevantItems) {
    if (item.status === 'resolved') {
      resolvedCount += 1;
    } else if (item.status === 'abandoned') {
      abandonedCount += 1;
    } else {
      openCount += 1;
      const isOverdue =
        item.status === 'overdue' ||
        (item.deadlineChapterOrder !== null && item.deadlineChapterOrder <= input.endChapterOrder);
      if (isOverdue) overdueCount += 1;
      if (item.kind === 'info_gap') {
        unresolvedInfoGaps.push(item);
      } else {
        unresolvedForeshadows.push(item);
      }
    }
  }

  const totalCount = volumeRelevantItems.length;
  const effectiveTotal = Math.max(0, totalCount - abandonedCount);
  const fulfillmentRate =
    effectiveTotal > 0 ? Number((resolvedCount / effectiveTotal).toFixed(4)) : 1;

  const archives = listChapterArchives(db, {
    projectId: input.projectId,
    chapterTimeHorizon: input.endChapterOrder,
    targetTrack: input.targetTrack,
    ratingScope: persistScope,
  }).filter(
    (a) =>
      a.volumeId === input.volumeId ||
      (a.chapterOrder >= input.startChapterOrder && a.chapterOrder <= input.endChapterOrder),
  );

  const wordCounts = archives.map((a) => Math.max(0, a.wordCount));
  const totalWordCount = wordCounts.reduce((acc, n) => acc + n, 0);
  const chapterCount = archives.length;
  const avgWordCount = chapterCount > 0 ? Math.round(totalWordCount / chapterCount) : 0;
  const minWordCount = wordCounts.length > 0 ? Math.min(...wordCounts) : 0;
  const maxWordCount = wordCounts.length > 0 ? Math.max(...wordCounts) : 0;
  const unresolvedThreadCount = unresolvedForeshadows.length + unresolvedInfoGaps.length;

  const pacingCode: VolumePacingCode =
    chapterCount === 0
      ? 'volume.retrospective.pacing.empty'
      : 'volume.retrospective.pacing.summary';
  const pacingParams = {
    chapterCount,
    avgWordCountPerChapter: avgWordCount,
    minWordCount,
    maxWordCount,
    unresolvedThreadCount,
  };
  const pacingNote =
    chapterCount === 0
      ? 'chapters=0'
      : `chapters=${chapterCount} avgWords=${avgWordCount} range=${minWordCount}-${maxWordCount} unresolvedThreads=${unresolvedThreadCount}`;

  const characterGrowth = collectVolumeCharacterGrowth(db, {
    projectId: input.projectId,
    chapterOrder: input.chapterOrder,
    startChapterOrder: input.startChapterOrder,
    endChapterOrder: input.endChapterOrder,
    allowedScopes,
  });

  const wave19bSignals = collectOptionalWave19bVolumeSignals(input);

  const payload: VolumeRetrospectivePayload = {
    volumeId: input.volumeId,
    volumeIndex: input.volumeIndex,
    volumeTitle: input.volumeTitle?.trim() || input.volumeId,
    startChapterOrder: input.startChapterOrder,
    endChapterOrder: input.endChapterOrder,
    unresolvedForeshadows,
    unresolvedInfoGaps,
    characterGrowth,
    promiseFulfillment: {
      total: totalCount,
      resolved: resolvedCount,
      open: openCount,
      overdue: overdueCount,
      abandoned: abandonedCount,
      fulfillmentRate,
    },
    pacing: {
      chapterCount,
      totalWordCount,
      avgWordCountPerChapter: avgWordCount,
      minWordCount,
      maxWordCount,
      unresolvedThreadCount,
      pacingCode,
      pacingParams,
      pacingNote,
    },
    authorHighlights: [...(input.authorHighlights ?? [])],
    nextVolumeMandates: [...(input.nextVolumeMandates ?? [])],
    ...(wave19bSignals.boxScriptBudgetSummary
      ? { boxScriptBudgetSummary: wave19bSignals.boxScriptBudgetSummary }
      : {}),
    ...(wave19bSignals.proseDriftDigest
      ? { proseDriftDigest: wave19bSignals.proseDriftDigest }
      : {}),
    ...(wave19bSignals.organicElevations && wave19bSignals.organicElevations.length > 0
      ? { organicElevations: wave19bSignals.organicElevations }
      : {}),
  };

  const handoffPrompt = buildHandoffPrompt(payload);

  const tx = db.transaction((): VolumeRetrospectiveRecord => {
    const existing = db
      .prepare(
        `SELECT retro_id, created_at_ms FROM project_volume_retrospectives
         WHERE project_id = ? AND volume_id = ? AND rating_scope = ?`,
      )
      .get(input.projectId, input.volumeId, persistScope) as
      | { retro_id: string; created_at_ms: number }
      | undefined;

    const retroId = existing?.retro_id ?? `vretro_${randomUUID()}`;
    const createdAtMs = existing?.created_at_ms ?? now;

    db.prepare(
      `INSERT INTO project_volume_retrospectives (
         retro_id, project_id, volume_id, volume_index, start_chapter_order,
         end_chapter_order, rating_scope, payload_json, handoff_prompt,
         created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, volume_id, rating_scope) DO UPDATE SET
         volume_index = excluded.volume_index,
         start_chapter_order = excluded.start_chapter_order,
         end_chapter_order = excluded.end_chapter_order,
         payload_json = excluded.payload_json,
         handoff_prompt = excluded.handoff_prompt,
         updated_at_ms = excluded.updated_at_ms`,
    ).run(
      retroId,
      input.projectId,
      input.volumeId,
      input.volumeIndex,
      input.startChapterOrder,
      input.endChapterOrder,
      persistScope,
      JSON.stringify(payload),
      handoffPrompt,
      createdAtMs,
      now,
    );

    appendLedgerEvent(db, {
      projectId: input.projectId,
      entityKind: 'volume_retrospective',
      entityId: retroId,
      chapterOrder: input.endChapterOrder,
      actor: 'system',
      opType: 'volume_retrospective.build',
      ratingScope: persistScope,
      payload: {
        volumeId: input.volumeId,
        volumeIndex: input.volumeIndex,
        unresolvedThreadCount,
        fulfillmentRate,
      },
      createdAtMs: now,
    });

    return {
      retroId,
      projectId: input.projectId,
      volumeId: input.volumeId,
      volumeIndex: input.volumeIndex,
      startChapterOrder: input.startChapterOrder,
      endChapterOrder: input.endChapterOrder,
      ratingScope: persistScope,
      payload,
      handoffPrompt,
      createdAtMs,
      updatedAtMs: now,
    };
  });

  return tx();
}

/**
 * Load the preceding volume's retrospective carry-over pack for automatic injection
 * into `nextVolumeIndex`'s opening chapter context (strictly respecting dual-track `ratingScope`).
 */
export function loadNextVolumeOpeningContext(
  db: Database.Database,
  options: {
    readonly projectId: string;
    readonly nextVolumeIndex: number;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): NextVolumeOpeningContext | null {
  if (options.nextVolumeIndex <= 1) return null;
  const allowedScopes = resolveAllowedRatingScopes(options);
  const clauses = ['project_id = ?', 'volume_index < ?'];
  const params: unknown[] = [options.projectId, options.nextVolumeIndex];
  if (allowedScopes.length === 1) {
    clauses.push('rating_scope = ?');
    params.push(allowedScopes[0]);
  }

  const row = db
    .prepare(
      `SELECT * FROM project_volume_retrospectives
       WHERE ${clauses.join(' AND ')}
       ORDER BY volume_index DESC, updated_at_ms DESC
       LIMIT 1`,
    )
    .get(...params) as Record<string, unknown> | undefined;

  if (!row) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(row.payload_json));
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !Array.isArray((parsed as Partial<VolumeRetrospectivePayload>).unresolvedForeshadows) ||
    !Array.isArray((parsed as Partial<VolumeRetrospectivePayload>).unresolvedInfoGaps)
  ) {
    return null;
  }
  const payload = parsed as VolumeRetrospectivePayload;
  return {
    sourceVolumeId: String(row.volume_id),
    sourceVolumeIndex: Number(row.volume_index),
    targetVolumeIndex: options.nextVolumeIndex,
    ratingScope: normalizeScope(row.rating_scope as RatingScope),
    carryOverForeshadowIds: payload.unresolvedForeshadows.map((f) => f.itemId),
    carryOverInfoGapIds: payload.unresolvedInfoGaps.map((f) => f.itemId),
    handoffPrompt: String(row.handoff_prompt ?? ''),
    payload,
  };
}

function resolveTargetVolumeIndexFromProjectDoc(
  doc: Record<string, any> | null | undefined,
  options?: { readonly targetChapterId?: string; readonly targetEpisodeId?: string },
): number {
  const phases = Array.isArray(doc?.outline_v2?.phases)
    ? (doc.outline_v2.phases as Array<{ id?: unknown; story_units?: Array<{ id?: unknown }> }>)
    : [];
  if (phases.length < 2) return phases.length;

  const episodes = Array.isArray(doc?.episode_outlines)
    ? (doc.episode_outlines as Array<{
        id?: unknown;
        index?: unknown;
        phase_ref?: unknown;
        unit_ref?: unknown;
        story_unit_id?: unknown;
      }>)
    : [];
  const chapters = Array.isArray(doc?.novel?.chapters)
    ? (doc.novel.chapters as Array<{ id?: unknown; sort_order?: unknown; episodeRefs?: unknown }>)
    : [];
  const rootUnits = Array.isArray(doc?.outline_v2?.story_units)
    ? (doc.outline_v2.story_units as Array<{ id?: unknown; phase_ref?: unknown }>)
    : [];

  const resolvePhaseIdForEpisode = (
    ep: (typeof episodes)[number] | undefined,
  ): string | undefined => {
    if (!ep) return undefined;
    if (typeof ep.phase_ref === 'string' && ep.phase_ref.trim()) return ep.phase_ref.trim();
    const unitId =
      (typeof ep.unit_ref === 'string' && ep.unit_ref.trim()) ||
      (typeof ep.story_unit_id === 'string' && ep.story_unit_id.trim()) ||
      undefined;
    if (!unitId) return undefined;
    for (const p of phases) {
      if (
        Array.isArray(p.story_units) &&
        p.story_units.some((u) => u?.id === unitId) &&
        typeof p.id === 'string'
      ) {
        return p.id;
      }
    }
    const rootUnit = rootUnits.find((u) => u?.id === unitId);
    return typeof rootUnit?.phase_ref === 'string' && rootUnit.phase_ref.trim()
      ? rootUnit.phase_ref.trim()
      : undefined;
  };

  let targetEpisode: (typeof episodes)[number] | undefined;
  if (options?.targetEpisodeId?.trim()) {
    targetEpisode = episodes.find((e) => e?.id === options.targetEpisodeId?.trim());
  }
  if (!targetEpisode && options?.targetChapterId?.trim()) {
    const ch = chapters.find((c) => c?.id === options.targetChapterId?.trim());
    const firstEpRef = Array.isArray(ch?.episodeRefs)
      ? ch.episodeRefs.find((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : undefined;
    if (firstEpRef) {
      targetEpisode = episodes.find((e) => e?.id === firstEpRef);
    } else if (typeof ch?.sort_order === 'number') {
      targetEpisode = episodes.find((e) => e?.index === ch.sort_order);
    }
  }
  if (!targetEpisode && episodes.length > 0) {
    const ordered = [...episodes]
      .filter((e) => typeof e?.index === 'number')
      .sort((a, b) => Number(a.index) - Number(b.index));
    targetEpisode = ordered[ordered.length - 1];
  }

  const phaseId = resolvePhaseIdForEpisode(targetEpisode);
  if (phaseId) {
    const idx = phases.findIndex((p) => p?.id === phaseId);
    if (idx >= 0) return idx + 1;
  }
  return phases.length;
}

/**
 * Pure-read loader for wiring the preceding volume's retrospective handoff prompt into
 * chapter-writing and outline-planning contexts (`fourTierContextAssembler` / `runWithProjectSnapshot`).
 * Never lazily creates `.closure/project.sqlite` when absent on disk.
 */
export function loadNextVolumeRetrospectiveHandoffForProject(
  projectPath: string,
  options?: {
    readonly targetChapterId?: string;
    readonly targetEpisodeId?: string;
    readonly nextVolumeIndex?: number;
    readonly targetTrack?: EffectiveRatingTrack;
  },
): string | null {
  const trimmedPath = projectPath.trim();
  if (!trimmedPath) return null;
  let doc: Record<string, any> | null = null;
  try {
    doc = loadProject(trimmedPath) as Record<string, any> | null;
  } catch {
    doc = null;
  }
  const nextVolumeIndex =
    typeof options?.nextVolumeIndex === 'number' &&
    Number.isInteger(options.nextVolumeIndex) &&
    options.nextVolumeIndex >= 1
      ? options.nextVolumeIndex
      : resolveTargetVolumeIndexFromProjectDoc(doc, options);
  if (nextVolumeIndex <= 1) return null;

  const dbPath = resolveProjectSqlitePath(trimmedPath);
  const alreadyOpen = isProjectSqliteDatabaseOpen(trimmedPath);
  if (!alreadyOpen && !existsSync(dbPath)) return null;

  const candidateIds: string[] = [];
  const pushId = (raw: unknown) => {
    if (typeof raw === 'string' && raw.trim() && !candidateIds.includes(raw.trim())) {
      candidateIds.push(raw.trim());
    }
  };
  try {
    pushId(getProject(trimmedPath)?.projectId);
  } catch {
    // Registry lookup is optional in pure unit tests.
  }
  pushId(doc?.meta?.project_id);
  pushId(doc?.meta?.id);
  pushId(path.basename(path.resolve(trimmedPath)) || 'default');

  let tempConn: Database.Database | null = null;
  try {
    const db = alreadyOpen
      ? openProjectSqliteDatabase(trimmedPath)
      : (tempConn = openProjectSqliteDatabase(trimmedPath, { readonly: true }));
    for (const pid of candidateIds) {
      const ctx = loadNextVolumeOpeningContext(db, {
        projectId: pid,
        nextVolumeIndex,
        targetTrack: options?.targetTrack,
      });
      if (ctx?.handoffPrompt.trim()) {
        return ctx.handoffPrompt.trim();
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (tempConn) {
      try {
        tempConn.close();
      } catch {
        // Ignore close error on temporary readonly handle.
      }
    }
  }
}
