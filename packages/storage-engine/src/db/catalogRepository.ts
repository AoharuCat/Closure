import { getDb } from './index';

// ── Story 8.7 S6：closure_entry 目录查询 repository（design §4.1 / catalog.ts 契约）──
//
// 实体目录的可穷举面查询（薄行 + 下钻全文）：先过滤（entry_type/status/visibility）后翻页
// （offset/limit），total 独立 COUNT 显式返回（绝不静默截断红线，catalog.ts JSDoc 单源）。
// mirror mentionLedgerRepository 模式：每函数 `const db = getDb()` → prepare → all/get →
// 返类型化 record；同步保持同步（db-repository.md 惯例）。纯读——零写路径（读工具零持久化
// 副作用红线，agent-tools.md「读工具零持久化副作用」Convention）。
//
// mention 聚合（章数/最后出场章）不在本 repository——handler 经 mentionLedgerRepository
// getMentionAggregates 单查询组装（聚合属 mention 账面，账本自管）。
//
// project_id = registry 5 位 id（handler 层解析后传入，mirror closure_entry 全家族）。

type AnyRow = Record<string, unknown>;

/** 目录薄行（closure_entry 投影；summaryLine 截断与 mention 聚合拼装归 handler）。 */
export interface CatalogEntryRow {
  entryId: string;
  entryType: string;
  name: string;
  /** 简述（frontmatter 策展 / 索引时生成）；NULL = 未生成（setting_md/craft 未跑简述层）。 */
  summaryText: string | null;
}

/** get_entry 下钻全文行。status：卡状态（draft/active/...）；设定散文/参考文档无状态概念 → null。 */
export interface CatalogEntryDetail extends CatalogEntryRow {
  bodyText: string;
  status: string | null;
  visibility: string;
}

/** 过滤条件（先过滤后翻页；全部 optional = 不过滤）。 */
export interface CatalogFilter {
  entryType?: string;
  status?: string;
  visibility?: string;
  /** 是否放行成人轨条目；默认 Fail-Closed（`false` 仅返回 `rating_scope = 'general'` 且排除 `r18` 设定路径）。 */
  allowAdult?: boolean;
  offset: number;
  limit: number;
}

const CATALOG_EXCLUDED_SOURCE_KINDS = ['chapter', 'chapter_summary', 'material'] as const;

function hasRatingScopeColumn(db: ReturnType<typeof getDb>): boolean {
  try {
    const cols = db.prepare('PRAGMA table_info(closure_entry)').all() as Array<{ name?: string }>;
    return cols.some((c) => c.name === 'rating_scope');
  } catch {
    return false;
  }
}

function appendDualTrackReadConditions(
  db: ReturnType<typeof getDb>,
  conditions: string[],
  allowAdult?: boolean,
): void {
  if (allowAdult === true) return;
  if (hasRatingScopeColumn(db)) {
    conditions.push("COALESCE(rating_scope, 'general') = 'general'");
  }
  conditions.push("LOWER(entry_id) NOT LIKE '%:r18/%'");
  conditions.push("LOWER(entry_id) NOT LIKE '%:r18'");
  conditions.push("LOWER(entry_id) NOT LIKE '%/r18/%'");
  conditions.push("LOWER(entry_id) NOT LIKE '%/r18'");
  conditions.push("LOWER(entry_id) NOT LIKE 'r18/%'");
  conditions.push("LOWER(entry_id) != 'r18'");
  conditions.push("LOWER(name) NOT LIKE '%[adult_only]%'");
  conditions.push("LOWER(name) NOT LIKE '%adult_only%'");
  conditions.push("LOWER(name) NOT LIKE '%internal_unlocked%'");
  conditions.push("LOWER(name) NOT LIKE '%尺度轨%r18%'");
}

function catalogConditions(
  db: ReturnType<typeof getDb>,
  projectId: string,
  filter: CatalogFilter,
): {
  where: string;
  params: unknown[];
} {
  const placeholders = CATALOG_EXCLUDED_SOURCE_KINDS.map(() => '?').join(', ');
  const conditions = ['project_id = ?', `source_kind NOT IN (${placeholders})`];
  const params: unknown[] = [projectId, ...CATALOG_EXCLUDED_SOURCE_KINDS];
  appendDualTrackReadConditions(db, conditions, filter.allowAdult);
  if (filter.entryType !== undefined) {
    conditions.push('entry_type = ?');
    params.push(filter.entryType);
  }
  if (filter.status !== undefined) {
    // status 过滤对 NULL 行（setting_md/craft 无状态概念）天然不命中——语义正确：过滤「该状态的卡」。
    conditions.push('status = ?');
    params.push(filter.status);
  }
  if (filter.visibility !== undefined) {
    conditions.push('visibility = ?');
    params.push(filter.visibility);
  }
  return { where: conditions.join(' AND '), params };
}

/**
 * 目录薄行分页查询 + **显式 total**（独立 COUNT，与 offset/limit 无关的过滤后完整计数——
 * catalogEntriesResultSchema.total 契约）。排序 entry_type → entry_id 升序（确定性 + 翻页稳定：
 * 同一过滤条件下后续页不漂移）。
 */
export function listCatalogEntries(
  projectId: string,
  filter: CatalogFilter,
): { total: number; rows: CatalogEntryRow[] } {
  const db = getDb();
  const { where, params } = catalogConditions(db, projectId, filter);

  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM closure_entry WHERE ${where}`).get(...params) as {
      n: number;
    }
  ).n;

  const rows = db
    .prepare(
      `SELECT entry_id, entry_type, name, summary_text
       FROM closure_entry
       WHERE ${where}
       ORDER BY entry_type ASC, entry_id ASC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, filter.limit, filter.offset) as AnyRow[];

  return {
    total,
    rows: rows.map((row) => ({
      entryId: row.entry_id as string,
      entryType: row.entry_type as string,
      name: row.name as string,
      summaryText: (row.summary_text as string | null) ?? null,
    })),
  };
}

/** 查询当前项目在 `closure_entry` 中标记为 `adult_only`、`r18` 路径或成人名标的条目 ID 集合（纯读）。 */
export function listAdultCatalogEntryIds(projectId: string): Set<string> {
  const db = getDb();
  const adultPredicates = [
    "LOWER(entry_id) LIKE '%:r18/%'",
    "LOWER(entry_id) LIKE '%:r18'",
    "LOWER(entry_id) LIKE '%/r18/%'",
    "LOWER(entry_id) LIKE '%/r18'",
    "LOWER(entry_id) LIKE 'r18/%'",
    "LOWER(entry_id) = 'r18'",
    "LOWER(name) LIKE '%[adult_only]%'",
    "LOWER(name) LIKE '%adult_only%'",
    "LOWER(name) LIKE '%internal_unlocked%'",
    "LOWER(name) LIKE '%尺度轨%r18%'",
  ];
  if (hasRatingScopeColumn(db)) {
    adultPredicates.unshift("rating_scope = 'adult_only'");
  }
  const rows = db
    .prepare(
      `SELECT entry_id FROM closure_entry WHERE project_id = ? AND (${adultPredicates.join(' OR ')})`,
    )
    .all(projectId) as AnyRow[];
  return new Set(
    rows.map((r) => r.entry_id as string).filter((id) => typeof id === 'string' && id.length > 0),
  );
}

/**
 * 单条目下钻全文（get_entry）。`project_id` 双条件 belt：entry_id 是全局 PK，但 2.7 起卡类
 * entry_id 用 raw card.id 存在跨项目碰撞 latent 风险——双条件确保只读本项目的行（碰撞行
 * 他项目读不到，诚实缺位好过串数据）。Story 8.3：章源排除与目录面一致——chunk/摘要行
 * 不是实体档案，排除后对 chunk entry_id 自然 miss（handler 出友好文案；正文核对走
 * chapter_read + 段级出处）。
 *
 * @returns 条目详情；不存在（他项目 id / 未入索引 / 章源段行 / 成人轨受限）→ undefined（handler 出友好 miss）。
 */
export function getCatalogEntry(
  projectId: string,
  entryId: string,
  options?: { allowAdult?: boolean },
): CatalogEntryDetail | undefined {
  const db = getDb();
  const placeholders = CATALOG_EXCLUDED_SOURCE_KINDS.map(() => '?').join(', ');
  const conditions = ['project_id = ?', 'entry_id = ?', `source_kind NOT IN (${placeholders})`];
  appendDualTrackReadConditions(db, conditions, options?.allowAdult);
  const row = db
    .prepare(
      `SELECT entry_id, entry_type, name, summary_text, body_text, status, visibility
       FROM closure_entry
       WHERE ${conditions.join(' AND ')}`,
    )
    .get(projectId, entryId, ...CATALOG_EXCLUDED_SOURCE_KINDS) as AnyRow | undefined;
  if (row === undefined) return undefined;
  return {
    entryId: row.entry_id as string,
    entryType: row.entry_type as string,
    name: row.name as string,
    summaryText: (row.summary_text as string | null) ?? null,
    bodyText: row.body_text as string,
    status: (row.status as string | null) ?? null,
    visibility: row.visibility as string,
  };
}
