import type Database from 'better-sqlite3';
import {
  CHAPTER_WORK_MODES,
  type AuthorPulse,
  type ChapterWorkMode,
} from '@closure/shared-contracts';
import type {
  MacroChapterInput,
  MacroConflictStructure,
  MacroLedgerSignals,
} from '@closure/creative-domains';

export const AUTHOR_PRUNE = { stripAuthorOnly: true, stripAdultOnly: false } as const;
export const ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export const parseNum = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
};

export const isPulse = (v: unknown): v is AuthorPulse =>
  v === 'craft' || v === 'fond' || v === 'obsessed' || v === 'skip';

const CHAPTER_WORK_MODE_SET = new Set<string>(CHAPTER_WORK_MODES);
export const isWorkMode = (v: unknown): v is ChapterWorkMode =>
  typeof v === 'string' && CHAPTER_WORK_MODE_SET.has(v);

export const hasTable = (db: Database.Database, name: string): boolean => {
  try {
    return Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('table','view') AND name = ? LIMIT 1")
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
): number => {
  const clean = terms.map((t) => t.trim()).filter((t) => t.length >= 2);
  if (!clean.length) return 0;
  let hits = 0;
  for (const ch of chapters)
    if (ch.order > afterOrder && ch.text && clean.some((t) => ch.text.includes(t))) hits += 1;
  return hits;
};

export const readConflict = (raw: unknown): MacroConflictStructure | undefined => {
  const r = asRecord(raw);
  if (!r) return undefined;
  const pick = (k: string) =>
    typeof r[k] === 'string' && (r[k] as string).trim() ? (r[k] as string).trim() : undefined;
  const [opener, obstacle, solution, landing] = [
    pick('opener'),
    pick('obstacle'),
    pick('solution'),
    pick('landing'),
  ];
  return opener || obstacle || solution || landing
    ? { opener, obstacle, solution, landing }
    : undefined;
};

export function loadMonotonyConfig(
  db: Database.Database,
  projectId: string,
  scopeClause: string,
): MacroLedgerSignals['monotonyVectorConfig'] | undefined {
  if (!hasTable(db, 'project_meta') || !hasTable(db, 'derived_index_chunks')) return undefined;
  try {
    const meta = db
      .prepare('SELECT active_generation FROM project_meta WHERE singleton = 1 LIMIT 1')
      .get() as { active_generation?: number } | undefined;
    const genId = Number(meta?.active_generation ?? 0);
    if (genId <= 0) return undefined;
    const row = db
      .prepare(
        `SELECT model_sig, embedding_dim FROM derived_index_chunks WHERE project_id = ? AND generation_id = ? AND ${scopeClause} AND embedding_blob IS NOT NULL AND embedding_dim > 0 LIMIT 1`,
      )
      .get(projectId, genId) as { model_sig?: string; embedding_dim?: number } | undefined;
    return row?.model_sig && row.embedding_dim && row.embedding_dim > 0
      ? {
          modelSig: String(row.model_sig),
          embeddingDim: Number(row.embedding_dim),
          generationId: genId,
          minCosine: 0.78,
        }
      : undefined;
  } catch {
    return undefined;
  }
}
