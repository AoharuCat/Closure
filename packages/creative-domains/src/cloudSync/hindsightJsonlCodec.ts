import type Database from 'better-sqlite3';
import {
  detectConservativeRatingScope,
  type HindsightMentalModelKey,
  type HindsightRatingScope,
} from '@closure/shared-contracts';
import {
  markMentalModelsDirty,
  type HsDirectiveRow,
  type HsMemoryLinkRow,
  type HsMemoryUnitRow,
} from '@closure/storage-engine/runtime/hindsight/store';
import { CloudSyncError } from './types';

export interface HsRetractedFingerprintRow {
  readonly fingerprint: string;
  readonly source_unit_id: string | null;
  readonly reason: string | null;
  readonly created_at_ms: number;
}

export type HindsightJsonlRecord =
  | { readonly type: 'unit'; readonly data: HsMemoryUnitRow }
  | { readonly type: 'link'; readonly data: HsMemoryLinkRow }
  | { readonly type: 'directive'; readonly data: HsDirectiveRow }
  | { readonly type: 'retracted'; readonly data: HsRetractedFingerprintRow };

export const ALL_HINDSIGHT_MENTAL_MODEL_KEYS: readonly HindsightMentalModelKey[] = Object.freeze([
  'prose_charter',
  'narrative_craft_charter',
  'character_voice_charter',
  'craft_evolution_ledger',
]);

function upgradeRatingScope(
  a: HindsightRatingScope,
  b: HindsightRatingScope,
): HindsightRatingScope {
  return a === 'adult_only' || b === 'adult_only' ? 'adult_only' : 'general';
}

function mergeMemoryUnit(a: HsMemoryUnitRow, b: HsMemoryUnitRow): HsMemoryUnitRow {
  const ratingScope = upgradeRatingScope(a.rating_scope, b.rating_scope);
  const locked = a.locked === 1 || b.locked === 1 ? 1 : 0;
  let winner: HsMemoryUnitRow;
  if (a.status === 'retracted' && b.status !== 'retracted') winner = a;
  else if (b.status === 'retracted' && a.status !== 'retracted') winner = b;
  else if (a.updated_at_ms !== b.updated_at_ms) winner = a.updated_at_ms > b.updated_at_ms ? a : b;
  else if (a.proof_count !== b.proof_count) winner = a.proof_count > b.proof_count ? a : b;
  else winner = a.content >= b.content ? a : b;
  return {
    ...winner,
    rating_scope: ratingScope,
    locked,
    proof_count: Math.max(a.proof_count, b.proof_count),
    created_at_ms: Math.min(a.created_at_ms, b.created_at_ms),
    updated_at_ms: Math.max(a.updated_at_ms, b.updated_at_ms),
  };
}

function mergeDirective(a: HsDirectiveRow, b: HsDirectiveRow): HsDirectiveRow {
  const ratingScope = upgradeRatingScope(a.rating_scope, b.rating_scope);
  const locked = a.locked === 1 || b.locked === 1 ? 1 : 0;
  let winner: HsDirectiveRow;
  if (a.status === 'retracted' && b.status !== 'retracted') winner = a;
  else if (b.status === 'retracted' && a.status !== 'retracted') winner = b;
  else if (a.updated_at_ms !== b.updated_at_ms) winner = a.updated_at_ms > b.updated_at_ms ? a : b;
  else winner = a.content >= b.content ? a : b;
  return {
    ...winner,
    rating_scope: ratingScope,
    locked,
    priority: Math.max(a.priority, b.priority),
    created_at_ms: Math.min(a.created_at_ms, b.created_at_ms),
    updated_at_ms: Math.max(a.updated_at_ms, b.updated_at_ms),
  };
}

/**
 * Exports portable logical Hindsight tables as deterministic JSONL.
 * Excludes `hs_memory_vectors` and `hs_memory_units_fts` (derived per device).
 */
const UNIT_SELECT_COLS =
  'unit_id, fact_type, source, domain, scope, rating_scope, chapter_id, entity_refs_json, canonical_key, content, positive_replacement, status, proof_count, confidence, evidence_ids_json, superseded_by, locked, pattern_signature, avg_counterfactual_delta, created_at_ms, updated_at_ms';
const DIRECTIVE_SELECT_COLS =
  'directive_id, unit_id, domain, scope, rating_scope, chapter_id, entity_refs_json, canonical_key, content, positive_replacement, source, priority, status, superseded_by, locked, created_at_ms, updated_at_ms';

export interface HindsightSyncRatingOptions {
  readonly allowAdult?: boolean;
}

function readHindsightBankKind(db: Database.Database): 'project' | 'global' | null {
  try {
    const row = db.prepare('SELECT bank_kind FROM hs_meta WHERE singleton = 1 LIMIT 1').get() as
      | { bank_kind?: string }
      | undefined;
    if (row?.bank_kind === 'global' || row?.bank_kind === 'project') return row.bank_kind;
  } catch {
    /* table may not exist in synthetic unit test DBs */
  }
  return null;
}

function resolveAllowAdultForDb(db: Database.Database, opts?: HindsightSyncRatingOptions): boolean {
  if (readHindsightBankKind(db) === 'global') return false;
  return opts?.allowAdult === true;
}

function isAdultHindsightPayload(row: {
  readonly rating_scope: HindsightRatingScope;
  readonly canonical_key?: string | null;
  readonly content: string;
  readonly positive_replacement?: string | null;
}): boolean {
  if (row.rating_scope === 'adult_only') return true;
  const text = row.positive_replacement
    ? `${row.content}\n${row.positive_replacement}`
    : row.content;
  return (
    detectConservativeRatingScope({
      explicitScope: row.rating_scope,
      name: row.canonical_key ?? undefined,
      text,
    }) === 'adult_only'
  );
}

export function exportHindsightToJsonl(
  db: Database.Database,
  opts?: HindsightSyncRatingOptions,
): string {
  const allowAdult = resolveAllowAdultForDb(db, opts);
  const rawUnits = db
    .prepare(`SELECT ${UNIT_SELECT_COLS} FROM hs_memory_units ORDER BY unit_id ASC`)
    .all() as HsMemoryUnitRow[];
  const units = allowAdult ? rawUnits : rawUnits.filter((u) => !isAdultHindsightPayload(u));
  const exportedUnitIds = new Set(units.map((u) => u.unit_id));
  const rawLinks = db
    .prepare(
      `SELECT link_id, from_unit_id, to_unit_id, link_type, weight, entity_ref,
              metadata_json, created_at_ms
       FROM hs_memory_links ORDER BY link_id ASC`,
    )
    .all() as HsMemoryLinkRow[];
  const links = allowAdult
    ? rawLinks
    : rawLinks.filter(
        (l) => exportedUnitIds.has(l.from_unit_id) && exportedUnitIds.has(l.to_unit_id),
      );
  const rawDirectives = db
    .prepare(`SELECT ${DIRECTIVE_SELECT_COLS} FROM hs_directives ORDER BY directive_id ASC`)
    .all() as HsDirectiveRow[];
  const directives = allowAdult
    ? rawDirectives
    : rawDirectives.filter((d) => !isAdultHindsightPayload(d));
  const retracted = db
    .prepare(
      `SELECT fingerprint, source_unit_id, reason, created_at_ms
       FROM hs_retracted_fingerprints ORDER BY fingerprint ASC`,
    )
    .all() as HsRetractedFingerprintRow[];

  const lines: string[] = [];
  for (const data of units) lines.push(JSON.stringify({ type: 'unit', data }));
  for (const data of links) lines.push(JSON.stringify({ type: 'link', data }));
  for (const data of directives) lines.push(JSON.stringify({ type: 'directive', data }));
  for (const data of retracted) lines.push(JSON.stringify({ type: 'retracted', data }));
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function parseHindsightJsonl(jsonl: string): HindsightJsonlRecord[] {
  const records: HindsightJsonlRecord[] = [];
  if (!jsonl.trim()) return records;
  const lines = jsonl.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (cause) {
      throw new CloudSyncError('integrity-mismatch', `Invalid hindsight JSONL at line ${i + 1}`, {
        cause,
      });
    }
    const rec = parsed as Partial<HindsightJsonlRecord> | null;
    if (!rec || !rec.data || typeof rec.data !== 'object') {
      throw new CloudSyncError('integrity-mismatch', `Malformed hindsight record at line ${i + 1}`);
    }
    if (
      rec.type !== 'unit' &&
      rec.type !== 'link' &&
      rec.type !== 'directive' &&
      rec.type !== 'retracted'
    ) {
      throw new CloudSyncError(
        'integrity-mismatch',
        `Unknown hindsight record type "${String(rec.type)}" at line ${i + 1}`,
      );
    }
    records.push(rec as HindsightJsonlRecord);
  }
  return records;
}

export function serializeHindsightRecords(records: readonly HindsightJsonlRecord[]): string {
  const units = new Map<string, HsMemoryUnitRow>();
  const links = new Map<string, HsMemoryLinkRow>();
  const directives = new Map<string, HsDirectiveRow>();
  const retracted = new Map<string, HsRetractedFingerprintRow>();

  for (const rec of records) {
    if (rec.type === 'unit') {
      const existing = units.get(rec.data.unit_id);
      units.set(rec.data.unit_id, existing ? mergeMemoryUnit(existing, rec.data) : rec.data);
    } else if (rec.type === 'link') {
      const existing = links.get(rec.data.link_id);
      if (!existing || rec.data.created_at_ms >= existing.created_at_ms) {
        links.set(rec.data.link_id, rec.data);
      }
    } else if (rec.type === 'directive') {
      const existing = directives.get(rec.data.directive_id);
      directives.set(
        rec.data.directive_id,
        existing ? mergeDirective(existing, rec.data) : rec.data,
      );
    } else if (rec.type === 'retracted') {
      const existing = retracted.get(rec.data.fingerprint);
      if (!existing || rec.data.created_at_ms < existing.created_at_ms) {
        retracted.set(rec.data.fingerprint, rec.data);
      }
    }
  }

  const lines: string[] = [];
  for (const k of [...units.keys()].sort()) {
    lines.push(JSON.stringify({ type: 'unit', data: units.get(k)! }));
  }
  for (const k of [...links.keys()].sort()) {
    lines.push(JSON.stringify({ type: 'link', data: links.get(k)! }));
  }
  for (const k of [...directives.keys()].sort()) {
    lines.push(JSON.stringify({ type: 'directive', data: directives.get(k)! }));
  }
  for (const k of [...retracted.keys()].sort()) {
    lines.push(JSON.stringify({ type: 'retracted', data: retracted.get(k)! }));
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function mergeHindsightJsonl(localJsonl: string, remoteJsonl: string): string {
  const combined = [...parseHindsightJsonl(localJsonl), ...parseHindsightJsonl(remoteJsonl)];
  return serializeHindsightRecords(combined);
}

export interface HindsightImportSummary {
  readonly unitsUpserted: number;
  readonly linksUpserted: number;
  readonly directivesUpserted: number;
  readonly retractedUpserted: number;
  readonly dirtyScopes: HindsightRatingScope[];
}

/**
 * Merges incoming logical Hindsight JSONL into an open Hindsight SQLite DB.
 * Never downgrades `rating_scope`, never resurrects retracted entries/fingerprints,
 * leaves vector rows untouched, and marks affected mental models dirty.
 */
export function importHindsightFromJsonl(
  db: Database.Database,
  jsonl: string,
  opts?: HindsightSyncRatingOptions,
): HindsightImportSummary {
  const allowAdult = resolveAllowAdultForDb(db, opts);
  const records = parseHindsightJsonl(jsonl);
  if (records.length === 0) {
    return {
      unitsUpserted: 0,
      linksUpserted: 0,
      directivesUpserted: 0,
      retractedUpserted: 0,
      dirtyScopes: [],
    };
  }

  const retractedRows = records
    .filter(
      (r): r is { type: 'retracted'; data: HsRetractedFingerprintRow } => r.type === 'retracted',
    )
    .map((r) => r.data);
  const unitRows = records
    .filter((r): r is { type: 'unit'; data: HsMemoryUnitRow } => r.type === 'unit')
    .map((r) => r.data);
  const linkRows = records
    .filter((r): r is { type: 'link'; data: HsMemoryLinkRow } => r.type === 'link')
    .map((r) => r.data);
  const directiveRows = records
    .filter((r): r is { type: 'directive'; data: HsDirectiveRow } => r.type === 'directive')
    .map((r) => r.data);

  const dirtyScopes = new Set<HindsightRatingScope>();
  let unitsUpserted = 0;
  let linksUpserted = 0;
  let directivesUpserted = 0;
  let retractedUpserted = 0;

  const tx = db.transaction(() => {
    const insertRetracted = db.prepare(
      `INSERT INTO hs_retracted_fingerprints (fingerprint, source_unit_id, reason, created_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(fingerprint) DO UPDATE SET
         source_unit_id = COALESCE(hs_retracted_fingerprints.source_unit_id, excluded.source_unit_id),
         reason = COALESCE(hs_retracted_fingerprints.reason, excluded.reason),
         created_at_ms = MIN(hs_retracted_fingerprints.created_at_ms, excluded.created_at_ms)`,
    );
    for (const row of retractedRows) {
      insertRetracted.run(row.fingerprint, row.source_unit_id, row.reason, row.created_at_ms);
      retractedUpserted += 1;
    }

    const selectUnit = db.prepare(
      `SELECT ${UNIT_SELECT_COLS} FROM hs_memory_units WHERE unit_id = ?`,
    );
    const upsertUnit = db.prepare(
      `INSERT INTO hs_memory_units (${UNIT_SELECT_COLS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(unit_id) DO UPDATE SET
         fact_type = excluded.fact_type, source = excluded.source, domain = excluded.domain,
         scope = excluded.scope, rating_scope = excluded.rating_scope, chapter_id = excluded.chapter_id,
         entity_refs_json = excluded.entity_refs_json, canonical_key = excluded.canonical_key,
         content = excluded.content, positive_replacement = excluded.positive_replacement,
         status = excluded.status, proof_count = excluded.proof_count, confidence = excluded.confidence,
         evidence_ids_json = excluded.evidence_ids_json, superseded_by = excluded.superseded_by,
         locked = excluded.locked, pattern_signature = excluded.pattern_signature,
         avg_counterfactual_delta = excluded.avg_counterfactual_delta,
         created_at_ms = excluded.created_at_ms, updated_at_ms = excluded.updated_at_ms`,
    );

    const retractedUnitIds = new Set(
      (
        db
          .prepare(
            'SELECT source_unit_id FROM hs_retracted_fingerprints WHERE source_unit_id IS NOT NULL',
          )
          .all() as Array<{ source_unit_id: string }>
      ).map((r) => r.source_unit_id),
    );

    for (const incoming of unitRows) {
      const isAdult = isAdultHindsightPayload(incoming);
      if (!allowAdult && isAdult) continue;
      const safeIncoming: HsMemoryUnitRow =
        allowAdult && isAdult && incoming.rating_scope !== 'adult_only'
          ? { ...incoming, rating_scope: 'adult_only' }
          : incoming;
      const existing = selectUnit.get(safeIncoming.unit_id) as HsMemoryUnitRow | undefined;
      if (!allowAdult && existing && existing.rating_scope === 'adult_only') continue;
      const merged = existing ? mergeMemoryUnit(existing, safeIncoming) : safeIncoming;
      if (!allowAdult && merged.rating_scope === 'adult_only') continue;
      const finalRow: HsMemoryUnitRow = retractedUnitIds.has(merged.unit_id)
        ? { ...merged, status: 'retracted' }
        : merged;
      upsertUnit.run(
        finalRow.unit_id,
        finalRow.fact_type,
        finalRow.source,
        finalRow.domain,
        finalRow.scope,
        finalRow.rating_scope,
        finalRow.chapter_id,
        finalRow.entity_refs_json,
        finalRow.canonical_key,
        finalRow.content,
        finalRow.positive_replacement,
        finalRow.status,
        finalRow.proof_count,
        finalRow.confidence,
        finalRow.evidence_ids_json,
        finalRow.superseded_by,
        finalRow.locked,
        finalRow.pattern_signature,
        finalRow.avg_counterfactual_delta,
        finalRow.created_at_ms,
        finalRow.updated_at_ms,
      );
      dirtyScopes.add(finalRow.rating_scope);
      unitsUpserted += 1;
    }

    const existingUnitExists = db.prepare('SELECT 1 FROM hs_memory_units WHERE unit_id = ?');
    const upsertLink = db.prepare(
      `INSERT INTO hs_memory_links (
         link_id, from_unit_id, to_unit_id, link_type, weight, entity_ref,
         metadata_json, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(link_id) DO UPDATE SET
         weight = excluded.weight,
         entity_ref = excluded.entity_ref,
         metadata_json = excluded.metadata_json`,
    );
    for (const row of linkRows) {
      if (!existingUnitExists.get(row.from_unit_id) || !existingUnitExists.get(row.to_unit_id)) {
        continue;
      }
      upsertLink.run(
        row.link_id,
        row.from_unit_id,
        row.to_unit_id,
        row.link_type,
        row.weight,
        row.entity_ref,
        row.metadata_json,
        row.created_at_ms,
      );
      linksUpserted += 1;
    }

    const selectDirective = db.prepare(
      `SELECT ${DIRECTIVE_SELECT_COLS} FROM hs_directives WHERE directive_id = ?`,
    );
    const upsertDirective = db.prepare(
      `INSERT INTO hs_directives (${DIRECTIVE_SELECT_COLS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(directive_id) DO UPDATE SET
         unit_id = excluded.unit_id, domain = excluded.domain, scope = excluded.scope,
         rating_scope = excluded.rating_scope, chapter_id = excluded.chapter_id,
         entity_refs_json = excluded.entity_refs_json, canonical_key = excluded.canonical_key,
         content = excluded.content, positive_replacement = excluded.positive_replacement,
         source = excluded.source, priority = excluded.priority, status = excluded.status,
         superseded_by = excluded.superseded_by, locked = excluded.locked,
         created_at_ms = excluded.created_at_ms, updated_at_ms = excluded.updated_at_ms`,
    );

    for (const incoming of directiveRows) {
      const isAdult = isAdultHindsightPayload(incoming);
      if (!allowAdult && isAdult) continue;
      const safeIncoming: HsDirectiveRow =
        allowAdult && isAdult && incoming.rating_scope !== 'adult_only'
          ? { ...incoming, rating_scope: 'adult_only' }
          : incoming;
      const existing = selectDirective.get(safeIncoming.directive_id) as HsDirectiveRow | undefined;
      if (!allowAdult && existing && existing.rating_scope === 'adult_only') continue;
      const merged = existing ? mergeDirective(existing, safeIncoming) : safeIncoming;
      if (!allowAdult && merged.rating_scope === 'adult_only') continue;
      const safeUnitId =
        merged.unit_id && existingUnitExists.get(merged.unit_id) ? merged.unit_id : null;
      const finalRow: HsDirectiveRow =
        merged.unit_id && retractedUnitIds.has(merged.unit_id)
          ? { ...merged, status: 'retracted', unit_id: safeUnitId }
          : { ...merged, unit_id: safeUnitId };
      upsertDirective.run(
        finalRow.directive_id,
        finalRow.unit_id,
        finalRow.domain,
        finalRow.scope,
        finalRow.rating_scope,
        finalRow.chapter_id,
        finalRow.entity_refs_json,
        finalRow.canonical_key,
        finalRow.content,
        finalRow.positive_replacement,
        finalRow.source,
        finalRow.priority,
        finalRow.status,
        finalRow.superseded_by,
        finalRow.locked,
        finalRow.created_at_ms,
        finalRow.updated_at_ms,
      );
      dirtyScopes.add(finalRow.rating_scope);
      directivesUpserted += 1;
    }

    for (const scope of dirtyScopes) {
      if (!allowAdult && scope === 'adult_only') continue;
      markMentalModelsDirty(db, ALL_HINDSIGHT_MENTAL_MODEL_KEYS, scope);
    }
  });

  tx.immediate();
  return {
    unitsUpserted,
    linksUpserted,
    directivesUpserted,
    retractedUpserted,
    dirtyScopes: [...dirtyScopes].sort(),
  };
}
