import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  PRELOAD_BLOCK_CHAR_QUOTAS,
  WORKSPACE_DIRECTORY_NAME,
  truncateCompactText,
  type AssetCard,
  type ChapterBrief,
  type NativeReadContext,
  type SceneNode,
  type WorldPatch,
} from '@closure/shared-contracts';
import {
  compileEnsembleEpistemicPartition,
  computeTemporalCognitionLag,
  conflictRumorEntrySchema,
  containsEpistemicAdultSignal,
  temporalFactLagRecordSchema,
  type BeliefStatus,
  type CharacterFactBelief,
  type CognitionSnapshot,
  type ConflictRumorEntry,
  type EnsembleEpistemicPartition,
  type EpistemicAcquisitionTier,
  type TemporalCognitionLagItem,
  type TemporalFactLagRecord,
} from '@closure/shared-contracts/agent-tools';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import {
  extractOrderedIdsFromArtifact,
  loadDirectorFallbackWorldPatches,
} from './epistemicWorldPatchFallback';
export { ensureClosedPrivateCognitionTags } from './epistemicWorldPatchFallback';

type ReadonlySqliteDb = import('better-sqlite3').Database;
type Rec = Record<string, unknown>;
const VALID_STATUS = new Set(['candidate', 'confirmed', 'superseded']);
const BUCKETS = new Set(['knows', 'believes', 'suspects', 'misunderstands']);
const FALSE_STATUS = new Set(['believes_false', 'false_belief', 'deceived', 'misled']);
const isObj = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const asStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const safe = (allowAdult: boolean, val: unknown): boolean =>
  allowAdult || !containsEpistemicAdultSignal(val);
const stripBucket = (p: string): string => {
  const segs = p.replace(/^\/+/, '').split('/').filter(Boolean);
  return segs.length >= 2 && BUCKETS.has(segs[0]!) ? segs.slice(1).join('/') : segs.join('/') || p;
};
function fmtVal(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (!isObj(v)) return '';
  const inner = asStr(v.objective) || asStr(v.value) || asStr(v.summary);
  if (inner) return inner;
  try {
    return formatCompactPromptKv(v);
  } catch {
    return '';
  }
}
function unwrapVal(raw: unknown): string {
  const s = asStr(raw);
  if (!s || (s[0] !== '"' && s[0] !== '{')) return s;
  try {
    const p = JSON.parse(s) as unknown;
    return typeof p === 'string' ? p.trim() : fmtVal(p) || s;
  } catch {
    return s;
  }
}

function filterRecords(
  records: readonly TemporalFactLagRecord[],
  allowAdult: boolean,
  targetOrd: number | undefined,
  ordByCh: ReadonlyMap<string, number>,
): TemporalFactLagRecord[] {
  return records.flatMap((r) => {
    const bad =
      !allowAdult &&
      (r.ratingScope === 'adult_only' ||
        !safe(false, [r.subjectKey, r.subjectName, r.predicate, r.value]));
    const ord =
      r.validFromOrdinal ?? (r.validFromChapterId ? ordByCh.get(r.validFromChapterId) : undefined);
    if (bad || (targetOrd !== undefined && ord !== undefined && ord > targetOrd)) return [];
    return [
      ord !== undefined && r.validFromOrdinal === undefined ? { ...r, validFromOrdinal: ord } : r,
    ];
  });
}

function queryReadonlySqlite(
  projectPath: string,
  allowAdult: boolean,
  targetOrd: number | undefined,
  ordByCh: ReadonlyMap<string, number>,
): TemporalFactLagRecord[] {
  const wsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME);
  const dbPath = ['workspace.sqlite', 'project.sqlite']
    .map((f) => path.join(wsDir, f))
    .find((p) => existsSync(p));
  // 00000 sandbox invariant: never create a missing database file or write to disk.
  if (!dbPath) return [];
  try {
    const BetterSqlite3 = createRequire(import.meta.url)(
      'better-sqlite3',
    ) as typeof import('better-sqlite3');
    const db: ReadonlySqliteDb = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    try {
      const tblSql =
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_temporal_facts'";
      if (!db.prepare(tblSql).get()) return [];
      const tblCols = db.pragma('table_info("project_temporal_facts")') as Array<{ name?: string }>;
      const hasScope = tblCols.some((c) => c.name === 'rating_scope');
      const scopeSql = hasScope
        ? allowAdult
          ? " AND rating_scope IN ('general', 'adult_only')"
          : " AND rating_scope = 'general'"
        : '';
      const cols = `fact_id, subject_key, subject_name, predicate, value, status, supersedes_fact_id, valid_from_chapter_id${hasScope ? ', rating_scope' : ''}`;
      const sql = `SELECT ${cols} FROM project_temporal_facts WHERE status IN ('candidate', 'confirmed', 'superseded')${scopeSql} ORDER BY created_at_ms ASC, fact_id ASC`;
      const parsed = (db.prepare(sql).all() as Rec[]).flatMap<TemporalFactLagRecord>((r) => {
        const [factId, subjectKey, predicate, value, status] = [
          asStr(r.fact_id),
          asStr(r.subject_key),
          asStr(r.predicate),
          unwrapVal(r.value),
          asStr(r.status),
        ];
        const isAdult = asStr(r.rating_scope).toLowerCase() === 'adult_only';
        if (!factId || !subjectKey || !predicate || !value || !VALID_STATUS.has(status)) return [];
        if (!allowAdult && isAdult) return [];
        const [sup, chId] = [asStr(r.supersedes_fact_id), asStr(r.valid_from_chapter_id)];
        const ord = chId ? ordByCh.get(chId) : undefined;
        return [
          {
            factId,
            subjectKey,
            subjectName: asStr(r.subject_name) || subjectKey,
            predicate,
            value,
            status: status as TemporalFactLagRecord['status'],
            ratingScope: isAdult ? 'adult_only' : 'general',
            ...(sup ? { supersedesFactId: sup } : {}),
            ...(chId ? { validFromChapterId: chId } : {}),
            ...(ord !== undefined ? { validFromOrdinal: ord } : {}),
          },
        ];
      });
      return filterRecords(parsed, allowAdult, targetOrd, ordByCh);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** 写前只读加载时态事实：优先读 artifact 快照，缺失时经 existsSync + 纯只读 SQLite 零写盘兜底。 */
export function loadTemporalFactsForPreload(input: {
  artifacts?: Readonly<Record<string, unknown>>;
  projectPath?: string;
  allowAdult: boolean;
  targetOrdinal?: number;
  orderedChapterIds?: readonly string[];
}): TemporalFactLagRecord[] {
  const ordByCh = new Map<string, number>();
  (input.orderedChapterIds ?? []).forEach((id, i) => {
    const clean = id.trim();
    if (clean && !ordByCh.has(clean)) ordByCh.set(clean, i);
  });
  const raw = input.artifacts?.['temporal_facts_snapshot'];
  if (Array.isArray(raw)) {
    const ok = raw.flatMap((e) => {
      const p = temporalFactLagRecordSchema.safeParse(e);
      return p.success ? [p.data] : [];
    });
    return filterRecords(ok, input.allowAdult, input.targetOrdinal, ordByCh);
  }
  const dir = input.projectPath?.trim();
  return dir ? queryReadonlySqlite(dir, input.allowAdult, input.targetOrdinal, ordByCh) : [];
}

function normStatus(raw: unknown): BeliefStatus | undefined {
  const s = asStr(raw).toLowerCase();
  if (s === 'believes_true' || s === 'true') return 'believes_true';
  if (FALSE_STATUS.has(s)) return 'believes_false';
  return s === 'suspects' || s === 'suspecting'
    ? 'suspects'
    : s === 'unaware' || s === 'unknown'
      ? 'unaware'
      : undefined;
}
const rumorClaim = (r: ConflictRumorEntry, max: number) =>
  truncateCompactText(r.summary?.trim() || fmtVal(r.claimedValue) || '相悖流言', max);
const parseRumors = (raw: unknown, allowAdult: boolean): ConflictRumorEntry[] =>
  Array.isArray(raw)
    ? raw.flatMap((item) => {
        const p = conflictRumorEntrySchema.safeParse(item);
        return p.success && safe(allowAdult, [p.data.factPath, p.data.claimedValue, p.data.summary])
          ? [p.data]
          : [];
      })
    : [];

function normalizeCog(raw: unknown, allowAdult: boolean): CognitionSnapshot | undefined {
  if (!isObj(raw) || !Array.isArray(raw.characters)) return undefined;
  const characters = raw.characters.flatMap((ch) => {
    const id = isObj(ch) ? asStr(ch.characterSubjectId) || asStr(ch.characterId) : '';
    if (!id || !isObj(ch) || !Array.isArray(ch.facts)) return [];
    const facts = ch.facts.flatMap<CharacterFactBelief>((f) => {
      if (!isObj(f)) return [];
      const factPath = asStr(f.path);
      const status = normStatus(f.status);
      if (!factPath || !status || !safe(allowAdult, [factPath, f.value])) return [];
      const rumors = parseRumors(f.conflictRumors, allowAdult);
      const tier = asStr(f.acquisitionTier) as EpistemicAcquisitionTier | '';
      return [
        {
          path: factPath,
          status,
          value: f.value,
          hasReaderPerceivedLayer: Boolean(f.hasReaderPerceivedLayer),
          ...(tier ? { acquisitionTier: tier } : {}),
          ...(rumors.length ? { conflictRumors: rumors } : {}),
        },
      ];
    });
    return facts.length ? [{ characterSubjectId: id, facts }] : [];
  });
  return characters.length ? { characters } : undefined;
}

/** 提取指定角色的「亲历真相 vs 冲突谣言」潜台词提示。 */
export function extractConflictRumorSubtextCues(
  actorId: string,
  cognitionSnapshot: unknown,
  allowAdult = false,
): string[] {
  const view = normalizeCog(cognitionSnapshot, allowAdult)?.characters.find(
    (c) => c.characterSubjectId === actorId,
  );
  if (!view) return [];
  const cues = view.facts.flatMap((fact) =>
    (fact.conflictRumors ?? []).map(
      (r) =>
        `真伪冲突:${stripBucket(fact.path)}(听闻${r.sourceSubjectId ? `@${r.sourceSubjectId}` : ''}「${rumorClaim(r, 36)}」)`,
    ),
  );
  return [...new Set(cues)].slice(0, 3);
}

/** 汇算认知孤岛、mustHide、操控指令与冲突谣言张力（全龄轨物理剥离成人信号）。 */
export function summarizeCognitionIsolationForGate(input: {
  brief: ChapterBrief;
  readContext?: NativeReadContext;
  cognitionSnapshot?: unknown;
  presenceSignals?: readonly unknown[];
  allowAdult?: boolean;
}): string[] {
  const allowAdult = input.allowAdult === true;
  const out: string[] = [];
  if (input.brief.mustHide?.trim() && safe(allowAdult, input.brief.mustHide)) {
    out.push(`禁透露（mustHide）：${truncateCompactText(input.brief.mustHide.trim(), 220)}`);
  }
  for (const d of (input.brief.manipulationDirectives ?? []).slice(0, 5)) {
    if (!safe(allowAdult, [d.target, d.actions, d.forbiddenMoves])) continue;
    const forb = d.forbiddenMoves?.length ? `（禁写=${d.forbiddenMoves.join('、')}）` : '';
    out.push(
      `操控指令[${d.mode}]${d.target ? ` 目标=${d.target}` : ''}：${d.actions.join('/')}${forb}`,
    );
  }
  if (input.readContext?.t.kind === 'unknown') return out;
  const cog = isObj(input.cognitionSnapshot) ? input.cognitionSnapshot : undefined;
  const chars = Array.isArray(cog?.characters) ? (cog.characters as Rec[]).slice(0, 5) : [];
  for (const ch of chars) {
    const id = asStr(ch.characterSubjectId) || asStr(ch.characterId);
    const safeFacts = (Array.isArray(ch.facts) ? (ch.facts as Rec[]) : []).filter((f) =>
      safe(allowAdult, [f.path, f.value]),
    );
    if (!id || !safeFacts.length) continue;
    out.push(
      `${id} 认知基线[${safeFacts
        .slice(0, 4)
        .map((f) => `${asStr(f.path)}:${asStr(f.status)}`)
        .join('、')}]`,
    );
    for (const [p, r] of safeFacts
      .flatMap((f) =>
        parseRumors(f.conflictRumors, allowAdult).map((x) => [asStr(f.path), x] as const),
      )
      .slice(0, 3)) {
      const src = r.sourceSubjectId ? `（来自:${r.sourceSubjectId}）` : '';
      out.push(
        `${id} 真伪冲突张力：亲历「${stripBucket(p || r.factPath)}」但听闻流言「${rumorClaim(r, 48)}」${src}`,
      );
    }
  }
  const ns = isObj(cog?.narrativeState) ? cog.narrativeState : undefined;
  if (!chars.length && Array.isArray(ns?.knowledge)) {
    for (const item of (ns.knowledge as unknown[]).slice(0, 5)) {
      if (isObj(item) && safe(allowAdult, item.claim)) {
        out.push(
          `${String(item.characterCardId ?? 'unknown')} 认知记录：${truncateCompactText(formatCompactPromptKv(item.claim ?? {}), 100)}`,
        );
      }
    }
  }
  for (const s of Array.isArray(input.presenceSignals) ? input.presenceSignals.slice(0, 4) : []) {
    if (isObj(s) && safe(allowAdult, [s.factPath, s.presenceSceneId, s.evidenceSceneId])) {
      out.push(
        `在场取证差：${String(s.characterSubjectId ?? '')} @${String(s.presenceSceneId ?? '')} vs 取证@${String(s.evidenceSceneId ?? '')}`,
      );
    }
  }
  return out;
}

/** 统一编排写前时态认知滞后与群像公/私认知分舱，供双链共用。 */
export function compileEpistemicPartitionForGate(input: {
  readContext?: NativeReadContext;
  assetCards?: readonly AssetCard[];
  onStageCharacterIds: ReadonlySet<string>;
  chapterScenes?: readonly SceneNode[];
  cognitionSnapshot?: unknown;
  temporalFacts?: readonly TemporalFactLagRecord[];
  worldPatches?: readonly WorldPatch[];
  allowAdult?: boolean;
  targetOrdinal?: number;
  maxChars?: number;
}): {
  outdatedLagItems?: TemporalCognitionLagItem[];
  outdatedNpcAwareness?: string[];
  epistemicPartition?: EnsembleEpistemicPartition;
} {
  if (input.readContext?.t.kind === 'unknown') return {};
  const allowAdult = input.allowAdult === true;
  const cog = normalizeCog(input.cognitionSnapshot, allowAdult);
  const names = new Map(
    (input.assetCards ?? []).filter((c) => c?.id && c.name).map((c) => [c.id, c.name]),
  );
  const ids = [...new Set([...input.onStageCharacterIds].map((x) => x.trim()).filter(Boolean))];
  if (!ids.length && cog && input.chapterScenes?.length) {
    const cogIds = new Set(cog.characters.map((c) => c.characterSubjectId));
    for (const ref of input.chapterScenes.flatMap((s) => s.assetRefs ?? [])) {
      const c = ref.trim();
      if (cogIds.has(c) && !ids.includes(c)) ids.push(c);
    }
  }
  if (!ids.length) return {};
  const onStageCharacters = ids.map((id) => ({ id, name: names.get(id) ?? id }));
  const outdatedLagItems = computeTemporalCognitionLag({
    characters: onStageCharacters,
    cognitionSnapshot: cog,
    temporalFacts: input.temporalFacts,
    worldPatches: input.worldPatches,
    allowAdult,
    targetOrdinal: input.targetOrdinal,
  });
  const outdatedNpcAwareness = [
    ...new Set(
      outdatedLagItems
        .filter((l) =>
          safe(allowAdult, [l.subjectKey, l.predicate, l.staleBeliefValue, l.currentWorldValue]),
        )
        .map(
          (l) =>
            `${l.characterName} 仍以为「${l.predicate}=${l.staleBeliefValue}」，不知世界已变更为「${l.predicate}=${l.currentWorldValue}」`,
        ),
    ),
  ];
  const epistemicPartition = compileEnsembleEpistemicPartition({
    onStageCharacters,
    cognitionSnapshot: cog,
    outdatedLagItems,
    allowAdult,
    maxChars: input.maxChars ?? PRELOAD_BLOCK_CHAR_QUOTAS.epistemicPartition,
  });
  return {
    ...(outdatedLagItems.length ? { outdatedLagItems } : {}),
    ...(outdatedNpcAwareness.length ? { outdatedNpcAwareness } : {}),
    ...(epistemicPartition ? { epistemicPartition } : {}),
  };
}

/** 为导演视界解析群像认知分舱与滞后预警。 */
export function resolveDirectorEpistemicContext(input: {
  projectPath: string;
  initialArtifacts: Readonly<Record<string, unknown>>;
  leaderBrief?: ChapterBrief;
  assetCards: readonly AssetCard[];
  chapterNodes: readonly SceneNode[];
  onStageCharIds: ReadonlySet<string>;
  readContext?: NativeReadContext;
  allowAdult: boolean;
}): { epistemicPartitionMarkdown?: string; outdatedNpcAwareness?: string[] } {
  const { allowAdult, initialArtifacts: art, leaderBrief } = input;
  const pack = (md?: string, lag?: string[]) => ({
    ...(md ? { epistemicPartitionMarkdown: md } : {}),
    ...(lag?.length ? { outdatedNpcAwareness: lag } : {}),
  });
  const lb = (leaderBrief as { worldSimulationSheet?: unknown } | undefined)?.worldSimulationSheet;
  const sheet = isObj(art['world_simulation_sheet'])
    ? art['world_simulation_sheet']
    : isObj(lb)
      ? lb
      : undefined;
  if (sheet) {
    const rawMd = isObj(sheet.epistemicPartition)
      ? asStr(sheet.epistemicPartition.renderedMarkdown)
      : '';
    const md = rawMd && safe(allowAdult, rawMd) ? rawMd : undefined;
    const rawLag = Array.isArray(sheet.outdatedNpcAwareness) ? sheet.outdatedNpcAwareness : [];
    const lag = rawLag.filter((x): x is string => Boolean(asStr(x)) && safe(allowAdult, x));
    if (md || lag.length) return pack(md, lag);
  }
  const hasSrc =
    art['cognition_snapshot'] ||
    art['temporal_facts_snapshot'] ||
    art['world_patches_snapshot'] ||
    art['world_patches'];
  if (!hasSrc) return {};
  const ord = input.readContext?.target?.targetOrdinal;
  const targetOrdinal = typeof ord === 'number' ? ord : undefined;
  const chIds = extractOrderedIdsFromArtifact(art['novel_chapters'] ?? art['chapters']);
  const temporalFacts = loadTemporalFactsForPreload({
    artifacts: art,
    projectPath: input.projectPath,
    allowAdult,
    targetOrdinal,
    orderedChapterIds: chIds,
  });
  const worldPatches = temporalFacts.length
    ? undefined
    : loadDirectorFallbackWorldPatches(art, allowAdult, targetOrdinal, chIds, input.readContext);
  const res = compileEpistemicPartitionForGate({
    readContext: input.readContext,
    assetCards: input.assetCards,
    onStageCharacterIds: input.onStageCharIds,
    chapterScenes: input.chapterNodes,
    cognitionSnapshot: art['cognition_snapshot'],
    allowAdult,
    targetOrdinal,
    temporalFacts,
    ...(worldPatches?.length ? { worldPatches } : {}),
  });
  return pack(res.epistemicPartition?.renderedMarkdown, res.outdatedNpcAwareness);
}
