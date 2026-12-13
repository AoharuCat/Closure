import {
  deconCanonEntrySchema,
  type DeconCanonDomain,
  type DeconCanonEntry,
} from '@closure/shared-contracts';
import type Database from 'better-sqlite3';
import { getDb } from './index';

// ── E10.3a（task 09-05）W1：closure_canon_entry repository（P2 canon 六域产物）──
//
// canon = 拆解产出的同人保真薄事实档案（六域：world/rule/character/tone/timeline/
// relationship——2026-09-05 拍板定稿）。做薄纪律：不复述情节，只存事实骨架；**不写自己
// 项目的 asset_cards**（C5 边界）。条目 PK(job_id, domain, name) 自然键；anchors 无锚不立行
// （zod min(1) 契约层守——DDL 无 JSON 形状可 CHECK）。
//
// 写路径 = per (job, domain) 全量替换（P2 域装配幂等整体重算——单 WAL 事务 DELETE+INSERT，
// mirror replaceDeconEntities / per-episode 全量替换哲学）。
//
// expected_downstream_consumers:
// - W5 P2 canon 装配（六域产物落库）。
// - W6 deconIpc（canon 浏览通道）+ materials:delete 级联（deleteDeconProductsByMaterial 调
//   deleteDeconCanonEntriesByMaterial）。
// - 同人-1 epic（未来——canon 消费面 C1-C9，接口形状见 shared-contracts 注释预留）。

interface DeconCanonSqlRow {
  job_id: string;
  domain: string;
  name: string;
  payload_json: string;
  anchors_json: string;
  provenance_json: string;
}

function rowToCanonEntry(r: DeconCanonSqlRow): DeconCanonEntry | null {
  // tolerant（mirror rowToLedger）：坏 JSON/坏行跳过不崩调用方——canon 是 DERIVED 可重算面。
  try {
    return deconCanonEntrySchema.parse({
      jobId: r.job_id,
      domain: r.domain,
      name: r.name,
      payload: JSON.parse(r.payload_json),
      anchors: JSON.parse(r.anchors_json),
      provenance: JSON.parse(r.provenance_json),
    });
  } catch {
    return null;
  }
}

/**
 * canon 条目 per (job, domain) 全量替换（P2 域装配幂等——重跑该域不留 stale 条目；单事务）。
 */
export function replaceDeconCanonEntries(
  jobId: string,
  domain: DeconCanonDomain,
  entries: DeconCanonEntry[],
): void {
  const db = getDb();
  const insert = db.prepare(
    `INSERT INTO closure_canon_entry
       (job_id, domain, name, payload_json, anchors_json, provenance_json)
     VALUES (?,?,?,?,?,?)`,
  );
  db.transaction(() => {
    db.prepare('DELETE FROM closure_canon_entry WHERE job_id=? AND domain=?').run(jobId, domain);
    for (const e of entries) {
      insert.run(
        e.jobId,
        e.domain,
        e.name,
        JSON.stringify(e.payload),
        JSON.stringify(e.anchors),
        JSON.stringify(e.provenance),
      );
    }
  })();
}

/** canon 条目清单（六域浏览/同人消费取数面；省略 domain = 全域）。坏行跳过。 */
export function listDeconCanonEntries(jobId: string, domain?: DeconCanonDomain): DeconCanonEntry[] {
  const db = getDb();
  const rows =
    domain !== undefined
      ? (db
          .prepare(
            'SELECT * FROM closure_canon_entry WHERE job_id=? AND domain=? ORDER BY name ASC',
          )
          .all(jobId, domain) as DeconCanonSqlRow[])
      : (db
          .prepare('SELECT * FROM closure_canon_entry WHERE job_id=? ORDER BY domain ASC, name ASC')
          .all(jobId) as DeconCanonSqlRow[]);
  return rows.flatMap((r) => {
    const entry = rowToCanonEntry(r);
    return entry === null ? [] : [entry];
  });
}

/** 按 job 清 canon（decon:delete 拆解会话删除的级联面）。 */
export function deleteDeconCanonEntriesByJob(jobId: string): void {
  getDb().prepare('DELETE FROM closure_canon_entry WHERE job_id=?').run(jobId);
}

/**
 * 按材料清 canon（materials:delete 级联四清的 canon 段）。双谓词（CR-2）：
 * 1. provenance 的 materialId（json_extract——provenance 由 P2 装配单点写入，恒含
 *    source='decon' + materialId；**生产写点值域**，勿按形状缺省猜）。json_valid 守卫：
 *    malformed provenance 行 json_extract 会**抛错**炸整条级联事务（NULL 兜底缺失的根因）
 *    ——坏行跳过 json 路径走谓词 2。
 * 2. `job_id IN (SELECT … WHERE material_ref 尾缀=?)` 兜底：malformed/缺 provenance 的行
 *    经 job 反查同样清掉（保清理可重入——级联失败可经重删/补偿后 per-job decon:delete 收尾）。
 */
export function deleteDeconCanonEntriesByMaterial(materialId: string): void {
  getDb()
    .prepare(
      `DELETE FROM closure_canon_entry
       WHERE (json_valid(provenance_json) AND json_extract(provenance_json, '$.materialId') = ?)
          OR job_id IN (SELECT job_id FROM closure_decon_job WHERE substr(material_ref, -16) = ?)`,
    )
    .run(materialId, materialId);
}

export interface DeconJobScopeMeta {
  jobId: string;
  materialRef: string;
  scope: 'global' | 'project';
  projectId?: string;
  materialId?: string;
  isAdultOnly: boolean;
}

function tableColumnsSet(db: Database.Database, tableName: string): Set<string> {
  try {
    const rows = db.pragma(`table_info(${tableName})`) as Array<{ name?: string }>;
    return new Set(rows.map((r) => r.name).filter((n): n is string => typeof n === 'string'));
  } catch {
    return new Set();
  }
}

function safeParseJsonField<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function isJsonAdultOnly(rawJson: string | null | undefined): boolean {
  if (!rawJson) return false;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    if (rec.rating_scope === 'adult_only' || rec.ratingScope === 'adult_only') return true;
    if (rec.adultOnly === true || rec.r18 === true || rec.content_rating === 'r18') return true;
    return false;
  } catch {
    return false;
  }
}

function extractProjectAndMaterialFromRef(materialRef: string): {
  scope?: 'project' | 'global';
  projectId?: string;
  materialId?: string;
} {
  const projMatch = /^project:([^:]+):([^:]+)$/.exec(materialRef);
  if (projMatch) return { scope: 'project', projectId: projMatch[1], materialId: projMatch[2] };
  const globalMatch = /^global:([^:]+)$/.exec(materialRef);
  if (globalMatch) return { scope: 'global', materialId: globalMatch[1] };
  return {};
}

/** 解析 `closure_decon_job` + `closure_material` 的关联项目、来源材料与 `rating_scope` 隔离标记（单源供 canon + report 复用）。 */
export function resolveDeconJobScopeMap(
  db: Database.Database = getDb(),
): Map<string, DeconJobScopeMeta> {
  const out = new Map<string, DeconJobScopeMeta>();
  const jobCols = tableColumnsSet(db, 'closure_decon_job');
  if (!jobCols.has('job_id')) return out;

  const matCols = tableColumnsSet(db, 'closure_material');
  const materialMeta = new Map<
    string,
    { scope?: 'global' | 'project'; projectId?: string; isAdultOnly: boolean }
  >();
  if (matCols.has('material_id')) {
    const matSelect = [
      'material_id',
      ...(matCols.has('scope') ? ['scope'] : []),
      'project_id',
      'provenance_json',
      'source_path',
      ...(matCols.has('rating_scope') ? ['rating_scope'] : []),
    ].join(', ');
    const mats = db.prepare(`SELECT ${matSelect} FROM closure_material`).all() as Array<{
      material_id: string;
      scope?: string | null;
      project_id: string | null;
      provenance_json: string | null;
      source_path: string;
      rating_scope?: string | null;
    }>;
    for (const m of mats) {
      const adult =
        m.rating_scope === 'adult_only' ||
        isJsonAdultOnly(m.provenance_json) ||
        /(?:^|[\\/])r18-/i.test(m.source_path) ||
        /^r18-/i.test(m.material_id);
      materialMeta.set(m.material_id, {
        scope: m.scope === 'global' || m.scope === 'project' ? m.scope : undefined,
        projectId: m.project_id ?? undefined,
        isAdultOnly: adult,
      });
    }
  }

  const adultCraftSources = new Set<string>();
  const craftCols = tableColumnsSet(db, 'closure_craft_entry');
  if (craftCols.has('source') && craftCols.has('rating_scope')) {
    const craftRows = db
      .prepare(
        `SELECT source FROM closure_craft_entry WHERE rating_scope = 'adult_only' AND source IS NOT NULL`,
      )
      .all() as Array<{ source: string }>;
    for (const r of craftRows) adultCraftSources.add(r.source);
  }

  const jobSelect = [
    'job_id',
    'material_ref',
    ...(jobCols.has('rating_scope') ? ['rating_scope'] : []),
  ].join(', ');
  const jobs = db.prepare(`SELECT ${jobSelect} FROM closure_decon_job`).all() as Array<{
    job_id: string;
    material_ref: string;
    rating_scope?: string | null;
  }>;

  for (const j of jobs) {
    const parsedRef = extractProjectAndMaterialFromRef(j.material_ref);
    const mat = parsedRef.materialId ? materialMeta.get(parsedRef.materialId) : undefined;
    const isAdultOnly =
      j.rating_scope === 'adult_only' ||
      Boolean(mat?.isAdultOnly) ||
      /(?:^|:)r18-/i.test(j.material_ref) ||
      /^r18-/i.test(j.job_id) ||
      adultCraftSources.has(j.job_id) ||
      adultCraftSources.has(j.material_ref);
    const effProjectId = parsedRef.projectId ?? mat?.projectId;
    const scope: 'global' | 'project' = effProjectId
      ? 'project'
      : parsedRef.scope === 'global' || mat?.scope === 'global'
        ? 'global'
        : 'project';
    out.set(j.job_id, {
      jobId: j.job_id,
      materialRef: j.material_ref,
      scope,
      projectId: effProjectId,
      materialId: parsedRef.materialId,
      isAdultOnly,
    });
  }
  return out;
}

export function matchesDeconJobAndScopeFilter(
  meta: DeconJobScopeMeta | undefined,
  rowJobId: string,
  filter: {
    projectId?: string;
    allowedProjectId?: string | null;
    scope?: 'global' | 'project' | 'all';
    sourceId?: string;
    jobId?: string;
    allowAdult: boolean;
    provenanceProjectId?: string;
    provenanceMaterialId?: string;
    rowIsAdultOnly?: boolean;
  },
): boolean {
  if (!filter.allowAdult && (meta?.isAdultOnly || filter.rowIsAdultOnly)) return false;
  if (filter.jobId && rowJobId !== filter.jobId) return false;
  const effProjectId = meta?.projectId ?? filter.provenanceProjectId;
  const isGlobal = !effProjectId && meta?.scope === 'global';
  if (filter.scope === 'global' && !isGlobal) return false;
  if (filter.scope === 'project' && isGlobal) return false;
  if (filter.allowedProjectId !== undefined) {
    if (
      !isGlobal &&
      (filter.allowedProjectId === null || effProjectId !== filter.allowedProjectId)
    ) {
      return false;
    }
  } else if (!filter.projectId && !filter.jobId) {
    // 未绑定项目且未指定 jobId/projectId 时，Fail-Closed 仅放行全局拆书，绝不倾倒他书私有拆书。
    if (!isGlobal) return false;
  }
  if (filter.projectId && effProjectId !== filter.projectId) return false;
  if (filter.sourceId) {
    const sid = filter.sourceId;
    const matches =
      rowJobId === sid ||
      meta?.materialRef === sid ||
      meta?.materialId === sid ||
      filter.provenanceMaterialId === sid;
    if (!matches) return false;
  }
  return true;
}

export interface DeconCanonQueryOptions {
  projectId?: string;
  allowedProjectId?: string | null;
  scope?: 'global' | 'project' | 'all';
  sourceId?: string;
  jobId?: string;
  domain?: DeconCanonDomain;
  query?: string;
  allowAdult?: boolean;
  limit?: number;
}

export interface DeconCanonQueryItem extends DeconCanonEntry {
  jobId: string;
  materialRef?: string;
  projectId?: string;
}

export interface DeconCanonQueryResult {
  entries: DeconCanonQueryItem[];
  totalMatched: number;
  allowAdult: boolean;
}

/**
 * 查询 SQLite `closure_canon_entry` 拆解设定条目，支持 `projectId` / `sourceId` / `domain` / 关键词检索与严格 `rating_scope` 隔离。
 */
export function queryDeconCanonEntries(
  options: DeconCanonQueryOptions = {},
): DeconCanonQueryResult {
  const db = getDb();
  const allowAdult = options.allowAdult === true;
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 30)));
  const normalizedQuery = options.query?.trim().toLowerCase() ?? '';

  const entryCols = tableColumnsSet(db, 'closure_canon_entry');
  if (!entryCols.has('job_id')) {
    return { entries: [], totalMatched: 0, allowAdult };
  }
  const hasRatingCol = entryCols.has('rating_scope');
  const selectCols = hasRatingCol
    ? 'job_id, domain, name, payload_json, anchors_json, provenance_json, rating_scope'
    : 'job_id, domain, name, payload_json, anchors_json, provenance_json';

  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options.domain !== undefined) {
    clauses.push('domain = ?');
    params.push(options.domain);
  }
  if (options.jobId !== undefined) {
    clauses.push('job_id = ?');
    params.push(options.jobId);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT ${selectCols} FROM closure_canon_entry ${whereSql} ORDER BY job_id ASC, domain ASC, name ASC`,
    )
    .all(...params) as Array<DeconCanonSqlRow & { rating_scope?: string | null }>;

  const scopeMap = resolveDeconJobScopeMap(db);
  const matched: DeconCanonQueryItem[] = [];
  for (const r of rows) {
    const scopeMeta = scopeMap.get(r.job_id);
    let provObj: Record<string, unknown> | undefined;
    try {
      const p = JSON.parse(r.provenance_json) as unknown;
      if (p && typeof p === 'object' && !Array.isArray(p)) provObj = p as Record<string, unknown>;
    } catch {
      provObj = undefined;
    }
    const rowAdult =
      r.rating_scope === 'adult_only' ||
      isJsonAdultOnly(r.provenance_json) ||
      isJsonAdultOnly(r.payload_json) ||
      /^r18-/i.test(r.job_id);
    const ok = matchesDeconJobAndScopeFilter(scopeMeta, r.job_id, {
      projectId: options.projectId,
      allowedProjectId: options.allowedProjectId,
      scope: options.scope,
      sourceId: options.sourceId,
      jobId: options.jobId,
      allowAdult,
      provenanceProjectId: typeof provObj?.projectId === 'string' ? provObj.projectId : undefined,
      provenanceMaterialId:
        typeof provObj?.materialId === 'string' ? provObj.materialId : undefined,
      rowIsAdultOnly: rowAdult,
    });
    if (!ok) continue;

    if (normalizedQuery) {
      const hay = `${r.domain}\n${r.name}\n${r.payload_json}\n${r.provenance_json}`.toLowerCase();
      if (!hay.includes(normalizedQuery)) continue;
    }

    let payload: DeconCanonQueryItem['payload'];
    let anchors: DeconCanonQueryItem['anchors'];
    let provenance: DeconCanonQueryItem['provenance'];
    try {
      payload = JSON.parse(r.payload_json) as DeconCanonQueryItem['payload'];
      anchors = JSON.parse(r.anchors_json) as DeconCanonQueryItem['anchors'];
      provenance = JSON.parse(r.provenance_json) as DeconCanonQueryItem['provenance'];
    } catch {
      continue;
    }

    matched.push({
      jobId: r.job_id,
      ...(scopeMeta?.materialRef ? { materialRef: scopeMeta.materialRef } : {}),
      ...(scopeMeta?.projectId ? { projectId: scopeMeta.projectId } : {}),
      domain: r.domain as DeconCanonDomain,
      name: r.name,
      payload,
      anchors,
      provenance,
    });
  }

  return {
    entries: matched.slice(0, limit),
    totalMatched: matched.length,
    allowAdult,
  };
}
