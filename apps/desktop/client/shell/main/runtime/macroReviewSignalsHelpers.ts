import type Database from 'better-sqlite3';
import {
  CHAPTER_WORK_MODES,
  collectAllStoryUnits,
  resolveEpisodeUnitRef,
  resolveSceneChapterIndices,
  resolveSceneEpisodeIds,
  type AuthorPulse,
  type ChapterWorkMode,
  type CurveEpisodeInput,
  type CurvePhaseInput,
  type EpisodeAccessorInput,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import type {
  MacroChapterInput,
  MacroConflictStructure,
  MacroLedgerSignals,
  MacroPromiseSignalInput,
} from '@closure/creative-domains';
import {
  isRestrictedJsonRecord,
  valueContainsAdultSignal,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export const AUTHOR_PRUNE = { stripAuthorOnly: true, stripAdultOnly: false } as const;
export const ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
export const asRecord = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export const asStr = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
export const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const parseNum = (v: unknown) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
};
export const isPulse = (v: unknown): v is AuthorPulse =>
  v === 'craft' || v === 'fond' || v === 'obsessed' || v === 'skip';
const WORK_MODES = new Set<string>(CHAPTER_WORK_MODES);
export const isWorkMode = (v: unknown): v is ChapterWorkMode =>
  typeof v === 'string' && WORK_MODES.has(v);
const queryRows = (
  db: Database.Database | undefined,
  table: string,
  sql: string,
  ...args: unknown[]
) => {
  if (!db || !hasTable(db, table)) return [];
  try {
    return db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
  } catch {
    return [];
  }
};
export const hasTable = (db: Database.Database, name: string) => {
  try {
    return Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('table','view') AND name=? LIMIT 1")
        .get(name),
    );
  } catch {
    return false;
  }
};
export const countMentionsAfter = (
  terms: readonly string[],
  chapters: readonly MacroChapterInput[],
  afterOrder: number,
) => {
  const clean = terms.map((t) => t.trim()).filter((t) => t.length >= 2);
  return clean.length
    ? chapters.reduce(
        (n, ch) =>
          n + (ch.order > afterOrder && ch.text && clean.some((t) => ch.text.includes(t)) ? 1 : 0),
        0,
      )
    : 0;
};
export const readConflict = (raw: unknown): MacroConflictStructure | undefined => {
  const r = asRecord(raw);
  if (!r) return undefined;
  const [opener, obstacle, solution, landing] = ['opener', 'obstacle', 'solution', 'landing'].map(
    (k) => asStr(r[k]) || undefined,
  );
  return opener || obstacle || solution || landing
    ? { opener, obstacle, solution, landing }
    : undefined;
};
const pushMapSet = <K, V>(m: Map<K, Set<V>>, k: K, v: V) => {
  const s = m.get(k);
  if (s) s.add(v);
  else m.set(k, new Set([v]));
};
export function loadMonotonyConfig(
  db: Database.Database,
  projectId: string,
  scopeClause: string,
): MacroLedgerSignals['monotonyVectorConfig'] | undefined {
  const genId = Number(
    queryRows(
      db,
      'project_meta',
      'SELECT active_generation g FROM project_meta WHERE singleton=1 LIMIT 1',
    )[0]?.g ?? 0,
  );
  if (genId <= 0) return undefined;
  const r = queryRows(
    db,
    'derived_index_chunks',
    `SELECT model_sig,embedding_dim FROM derived_index_chunks WHERE project_id=? AND generation_id=? AND ${scopeClause} AND embedding_blob IS NOT NULL AND embedding_dim>0 LIMIT 1`,
    projectId,
    genId,
  )[0];
  return r?.model_sig && Number(r.embedding_dim) > 0
    ? {
        modelSig: String(r.model_sig),
        embeddingDim: Number(r.embedding_dim),
        generationId: genId,
        minCosine: 0.78,
      }
    : undefined;
}
export const extractLegacyEpisodeId = (ref?: string) =>
  /^(?:episode|chapter-plan):(.+)$/.exec(ref?.trim() ?? '')?.[1]?.trim() || undefined;
const ONION_RANK: Record<string, number> = {
  L1_hook: 1,
  L2_daily: 2,
  L3_vulnerability: 3,
  L4_pressure_choice: 4,
  L5_resonance: 5,
};
export const parseRevealLayerNumber = (raw: unknown) =>
  typeof raw === 'number' && Number.isInteger(raw) && raw > 0
    ? raw
    : typeof raw === 'string'
      ? ONION_RANK[raw.trim()]
      : undefined;
export type MacroHierarchyContext = ReturnType<typeof buildMacroHierarchyContext>;
const isAdultRec = (r: Record<string, unknown>) =>
  r.rating_scope === 'adult_only' ||
  r.ratingScope === 'adult_only' ||
  r.adult_only === true ||
  isRestrictedJsonRecord(r, ADULT_PRUNE);

export function buildMacroHierarchyContext(
  doc: Record<string, unknown> | null,
  allowAdult: boolean,
) {
  const epById = new Map<string, Record<string, unknown>>();
  const epByIndex = new Map<number, Record<string, unknown>>();
  const scenesByEp = new Map<string, Set<string>>();
  const orderByEpId = new Map<string, number>();
  const orderBySceneId = new Map<string, number>();
  const adultEpisodeIds = new Set<string>();
  const adultSceneIds = new Set<string>();
  const episodeAccessors: CurveEpisodeInput[] = [];
  for (const item of asArr(doc?.episode_outlines)) {
    const r = asRecord(item);
    const id = asStr(r?.id);
    if (!r || !id) continue;
    if (isAdultRec(r)) {
      adultEpisodeIds.add(id);
      if (!allowAdult) continue;
    }
    epById.set(id, r);
    if (typeof r.index === 'number' && Number.isInteger(r.index) && r.index >= 0) {
      epByIndex.set(r.index, r);
      const pref = asStr(r.phase_ref);
      episodeAccessors.push({ id, index: r.index, ...(pref ? { phase_ref: pref } : {}) });
    }
    const rawRefs = [...asArr(r.scenes).map((s) => asRecord(s)?.id), ...asArr(r.sceneRefs)];
    scenesByEp.set(id, new Set(rawRefs.map(asStr).filter(Boolean)));
  }
  const outline = asRecord(doc?.outline_v2) ?? asRecord(doc?.outline);
  const phases: CurvePhaseInput[] = [];
  const phaseIndexById = new Map<string, number>();
  for (const p of asArr(outline?.phases))
    if (asStr(asRecord(p)?.id)) {
      phaseIndexById.set(asStr(asRecord(p)?.id), phases.length + 1);
      phases.push({ id: asStr(asRecord(p)?.id) });
    }
  const units = collectAllStoryUnits(outline as Parameters<typeof collectAllStoryUnits>[0]);
  const [unitById, unitIdByEpId] = [
    new Map(units.map((u) => [u.id, u])),
    new Map<string, string>(),
  ];
  const unitRanges: Array<{ unitId: string; phaseRef?: string; from: number; to: number }> = [];
  for (const u of units) {
    const rec = u as unknown as Record<string, unknown>;
    for (const epId of [...asArr(rec.episode_ids), ...asArr(rec.linked_episode_ids)])
      if (asStr(epId) && !unitIdByEpId.has(asStr(epId))) unitIdByEpId.set(asStr(epId), u.id);
    const rng = asRecord(rec.chapter_range);
    const [from, to] = [
      parseNum(rng?.start ?? rng?.from ?? rec.start_chapter ?? rec.chapter_from),
      parseNum(rng?.end ?? rng?.to ?? rec.end_chapter ?? rec.chapter_to),
    ];
    if (from !== undefined && to !== undefined)
      unitRanges.push({ unitId: u.id, phaseRef: u.phase_ref, from, to });
  }
  const sg = asRecord(doc?.scene_graph);
  const linePhaseById = new Map(
    asArr(sg?.lines).flatMap((x) => {
      const l = asRecord(x);
      return asStr(l?.id) && asStr(l?.phase_ref)
        ? [[asStr(l?.id), asStr(l?.phase_ref)] as const]
        : [];
    }),
  );
  const [epVol, chVol] = [new Map<string, string>(), new Map<number, string>()];
  for (const raw of asArr(sg?.nodes)) {
    const node = asRecord(raw);
    const sid = asStr(node?.id);
    if (!node || !sid) continue;
    const epIds = resolveSceneEpisodeIds(node, episodeAccessors as readonly EpisodeAccessorInput[]);
    if (isAdultRec(node) || epIds.some((id) => adultEpisodeIds.has(id))) {
      adultSceneIds.add(sid);
      if (!allowAdult) continue;
    }
    for (const epId of epIds) pushMapSet(scenesByEp, epId, sid);
    const vol =
      asStr(node.actRef) ||
      asArr(node.lineTags)
        .map((t) => linePhaseById.get(asStr(t)))
        .find(Boolean);
    if (vol) {
      for (const epId of epIds) if (!epVol.has(epId)) epVol.set(epId, vol);
      for (const ci of resolveSceneChapterIndices(node, episodeAccessors))
        if (!chVol.has(ci)) chVol.set(ci, vol);
    }
  }
  const chapterInfoById = new Map<
    string,
    { chapterId: string; epIds: string[]; unitId?: string; volumeId?: string; volumeIndex?: number }
  >();
  const hasZeroEp = epByIndex.has(0);
  const m = asRecord(doc?.novel)?.chapters;
  asArr(m).forEach((item, i) => {
    const ch = asRecord(item);
    const chId = asStr(ch?.id);
    if (!ch || !chId) return;
    const chOrd = i + 1;
    const sortOrd = Number.isInteger(ch.sort_order) ? (ch.sort_order as number) : chOrd;
    const epIds = asArr(ch.episodeRefs).map(asStr).filter(Boolean);
    if (!epIds.length) {
      const m =
        epByIndex.get(sortOrd) ??
        (hasZeroEp ? epByIndex.get(sortOrd - 1) : undefined) ??
        epByIndex.get(i);
      if (asStr(m?.id)) epIds.push(asStr(m?.id));
    }
    for (const epId of epIds) {
      if (!orderByEpId.has(epId)) orderByEpId.set(epId, chOrd);
      for (const sid of scenesByEp.get(epId) ?? [])
        if (!orderBySceneId.has(sid)) orderBySceneId.set(sid, chOrd);
    }
    const epDocs = epIds.flatMap((id) => (epById.has(id) ? [epById.get(id)!] : []));
    const rngHit = unitRanges.find((u) => chOrd >= u.from && chOrd <= u.to);
    const firstOf = (...xs: unknown[]) => xs.map(asStr).find(Boolean);
    const unitId = firstOf(
      ch.unit_ref,
      ...epDocs.map(resolveEpisodeUnitRef),
      ...epIds.map((id) => unitIdByEpId.get(id)),
      rngHit?.unitId,
    );
    const volId = firstOf(
      ch.volume_id,
      ...epDocs.map((ep) => ep.phase_ref),
      unitId ? unitById.get(unitId)?.phase_ref : rngHit?.phaseRef,
      ...epIds.map((id) => epVol.get(id)),
      chVol.get(sortOrd),
      chVol.get(sortOrd - 1),
      chVol.get(i),
    );
    chapterInfoById.set(chId, {
      chapterId: chId,
      epIds,
      unitId: unitId || undefined,
      volumeId: volId || undefined,
      volumeIndex: volId ? phaseIndexById.get(volId) : undefined,
    });
  });
  return {
    epById,
    episodeAccessors,
    phases,
    phaseIndexById,
    scenesByEp,
    adultEpisodeIds,
    adultSceneIds,
    chapterInfoById,
    orderByEpId,
    orderBySceneId,
    hasOutline: phases.length > 0 || units.length > 0 || episodeAccessors.length > 0,
  };
}

export const loadKnowledgeEvents = (
  db: Database.Database | undefined,
  projectId: string,
  scopeClause: string,
  orderById: ReadonlyMap<string, number>,
) =>
  queryRows(
    db,
    'project_knowledge_events',
    `SELECT character_id,character_name,knowledge_key,statement,verb,source_chapter_id FROM project_knowledge_events WHERE project_id=? AND ${scopeClause} AND status='confirmed' ORDER BY created_at_ms ASC`,
    projectId,
  ).map((r) => ({
    characterId: String(r.character_id ?? ''),
    characterName: String(r.character_name ?? ''),
    knowledgeKey: String(r.knowledge_key ?? ''),
    statement: String(r.statement ?? ''),
    verb: String(r.verb ?? ''),
    order: typeof r.source_chapter_id === 'string' ? (orderById.get(r.source_chapter_id) ?? 0) : 0,
  }));
export type KnowledgeEventRow = ReturnType<typeof loadKnowledgeEvents>[number];
const [QUOTE_RE, EXPO_RE, DEC_RE] = [
  /[「『“"]([^」』”"\r\n]{2,200})[」』”"]/gu,
  /所谓|其实|当年|原本|规则|秘密|听说|据传|解释|说明|真相是|这是因为|之所以|传说|记载/,
  /决定|选择|拒绝|放弃|执意|亲自|反击|违背|闯入|转身|夺过|拦住|主动|下令|起誓|签下/,
];
export function estimateCharacterAgencySignals(input: {
  readonly entityId: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly chapters: readonly MacroChapterInput[];
  readonly knowledgeEvents: readonly KnowledgeEventRow[];
  readonly factEventCount: number;
  readonly relationshipChanges: number;
}) {
  const names = [input.name, ...input.aliases].map((s) => s.trim().toLowerCase()).filter(Boolean);
  const mine = input.knowledgeEvents.filter(
    (k) =>
      k.characterId === input.entityId ||
      k.characterName.trim().toLowerCase() === input.name.trim().toLowerCase(),
  );
  let autonomousDecisions =
    input.factEventCount +
    mine.filter((k) => k.verb === 'inferred' || k.verb === 'discovered').length;
  let expositionLines = mine.filter((k) => k.verb === 'told').length;
  for (const ch of input.chapters) {
    for (const para of ch.text ? ch.text.split(/\n+/) : []) {
      if (!names.some((n) => para.toLowerCase().includes(n))) continue;
      if (DEC_RE.test(para)) autonomousDecisions += 1;
      QUOTE_RE.lastIndex = 0;
      for (let m = QUOTE_RE.exec(para); m; m = QUOTE_RE.exec(para))
        if (m[1] && EXPO_RE.test(m[1])) expositionLines += 1;
    }
  }
  return { autonomousDecisions, expositionLines, relationshipChanges: input.relationshipChanges };
}
export function resolveOrderForInfoEntry(entry: Record<string, unknown>, h: MacroHierarchyContext) {
  const epId =
    asStr(entry.episodeId) ||
    extractLegacyEpisodeId(typeof entry.sceneRef === 'string' ? entry.sceneRef : undefined);
  return epId && h.orderByEpId.has(epId)
    ? h.orderByEpId.get(epId)
    : h.orderBySceneId.get(asStr(entry.sceneRef));
}
const findLearnedOrderInEvents = (
  events: readonly KnowledgeEventRow[],
  keywords: readonly string[],
  minOrd: number,
) => {
  const kws = keywords.map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 2);
  const hit = kws.length
    ? events
        .filter(
          (k) =>
            k.order >= minOrd &&
            kws.some((kw) => `${k.knowledgeKey} ${k.statement}`.toLowerCase().includes(kw)),
        )
        .map((k) => k.order)
    : [];
  return hit.length ? Math.min(...hit) : undefined;
};
const READER_KNOWN_MODES = new Set([
  'reveal_first',
  'protagonist_advantage',
  'omniscient_coincidence',
]);

export function loadMacroPromisesAndInfoGaps(
  db: Database.Database | undefined,
  projectId: string,
  scopeClause: string,
  doc: Record<string, unknown> | null,
  allowAdult: boolean,
  h: MacroHierarchyContext,
  knowledgeEvents: readonly KnowledgeEventRow[],
): MacroPromiseSignalInput[] {
  const lastBeat = new Map<string, number>();
  const bump = (pid: string, ord: number | undefined) => {
    if (pid && ord !== undefined && ord > (lastBeat.get(pid) ?? 0)) lastBeat.set(pid, ord);
  };
  const pr = asRecord(doc?.promise_registry);
  for (const raw of asArr(pr?.beats)) {
    const b = asRecord(raw);
    bump(asStr(b?.promiseId), b ? resolveOrderForInfoEntry(b, h) : undefined);
  }
  for (const raw of asArr(pr?.promises)) {
    const p = asRecord(raw);
    for (const rm of asArr(p?.milestones)) {
      const m = asRecord(rm);
      if (m && m.track !== 'planned')
        bump(
          asStr(p?.id),
          h.orderByEpId.get(asStr(m.episodeId)) ??
            h.orderBySceneId.get(asStr(m.sceneId)) ??
            (typeof m.chapterIndex === 'number' ? m.chapterIndex + 1 : undefined),
        );
    }
  }
  const promises: MacroPromiseSignalInput[] = [];
  const seen = new Set<string>();
  const fsSql = `SELECT item_id,kind,title,summary,planted_chapter_order,resolved_chapter_order,deadline_chapter_order,holder_character,secret_from_characters_json,status,rating_scope FROM project_foreshadow_items WHERE project_id=? AND ${scopeClause}`;
  for (const r of queryRows(db, 'project_foreshadow_items', fsSql, projectId)) {
    const [itemId, rk, rs, title, pOrd] = [
      String(r.item_id),
      String(r.kind ?? 'foreshadow'),
      String(r.status ?? 'planted'),
      String(r.title ?? ''),
      Number(r.planted_chapter_order ?? 0),
    ];
    const isGap = rk === 'info_gap' || rk === 'mystery';
    const [lastAdv, learned] = [
      lastBeat.get(itemId),
      (r.resolved_chapter_order == null ? undefined : Number(r.resolved_chapter_order)) ??
        (isGap ? findLearnedOrderInEvents(knowledgeEvents, [title, itemId], pOrd) : undefined),
    ];
    const known =
      isGap && pOrd > 0 && (r.secret_from_characters_json !== '[]' || Boolean(r.holder_character))
        ? pOrd
        : undefined;
    seen.add(itemId);
    promises.push({
      itemId,
      title,
      summary: String(r.summary ?? ''),
      plantedOrder: pOrd,
      kind: isGap ? 'info_gap' : rk === 'promise' ? 'promise' : 'foreshadow',
      status: rs === 'resolved' || rs === 'overdue' || rs === 'abandoned' ? rs : 'open',
      deadlineOrder: r.deadline_chapter_order == null ? null : Number(r.deadline_chapter_order),
      ratingScope: (r.rating_scope === 'adult_only' ? 'adult_only' : 'general') as RatingScopeTag,
      lastAdvancedOrder: lastAdv,
      readerKnownOrder: known,
      protagonistLearnedOrder: learned,
    });
  }
  for (const raw of asArr(asRecord(doc?.info_release_map)?.entries)) {
    const e = asRecord(raw);
    const id = asStr(e?.id);
    if (!e || !id || seen.has(id)) continue;
    const legEp = extractLegacyEpisodeId(asStr(e.sceneRef));
    if (
      !allowAdult &&
      (h.adultEpisodeIds.has(asStr(e.episodeId)) ||
        (legEp ? h.adultEpisodeIds.has(legEp) : false) ||
        h.adultSceneIds.has(asStr(e.sceneRef)) ||
        isRestrictedJsonRecord(e, ADULT_PRUNE) ||
        valueContainsAdultSignal(e))
    )
      continue;
    const d = asRecord(e.directive);
    const rev = asArr(e.reveal).filter((x): x is string => typeof x === 'string');
    const iron = asArr(e.dramaticIrony).filter((x): x is string => typeof x === 'string');
    if (
      !(
        rev.length ||
        iron.length ||
        READER_KNOWN_MODES.has(String(d?.mode ?? '')) ||
        asArr(d?.actions).some((a) => a === 'release' || a === 'dramatic_irony')
      )
    )
      continue;
    const ord = resolveOrderForInfoEntry(e, h) ?? 1;
    const learned = findLearnedOrderInEvents(
      knowledgeEvents,
      [asStr(d?.target), ...rev, ...iron],
      ord,
    );
    promises.push({
      itemId: `irm:${id}`,
      title: asStr(d?.target) || rev[0] || iron[0] || id,
      kind: 'info_gap',
      status: learned !== undefined ? 'resolved' : 'open',
      plantedOrder: ord,
      readerKnownOrder: ord,
      summary: [...rev, ...iron].join('；'),
      ratingScope: 'general',
      ...(learned !== undefined ? { protagonistLearnedOrder: learned } : {}),
    });
  }
  return promises;
}
