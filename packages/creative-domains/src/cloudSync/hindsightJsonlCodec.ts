import type Database from 'better-sqlite3';
import type { HindsightRatingScope } from '@closure/shared-contracts';
import {
  markMentalModelsDirty,
  type HsDirectiveRow,
  type HsMemoryLinkRow,
  type HsMemoryUnitRow,
} from '@closure/storage-engine/runtime/hindsight/store';
import {
  ALL_HINDSIGHT_MENTAL_MODEL_KEYS,
  HINDSIGHT_JSONL_FORMAT_VERSION,
  isAdultHindsightPayload,
  mergeDirective,
  mergeMemoryUnit,
  normalizeHindsightDomain,
  resolveAllowAdultForDb,
  type HindsightJsonlRecord,
  type HindsightSyncRatingOptions,
  type HsRetractedFingerprintRow,
} from './hindsightJsonlHelpers';
import { CloudSyncError } from './types';

export {
  ALL_HINDSIGHT_MENTAL_MODEL_KEYS,
  HINDSIGHT_JSONL_FORMAT_VERSION,
  type HindsightJsonlRecord,
  type HindsightSyncRatingOptions,
  type HsRetractedFingerprintRow,
};

/**
 * Exports portable logical Hindsight tables as deterministic JSONL.
 * Excludes `hs_memory_vectors` and `hs_memory_units_fts` (derived per device).
 */
const UNIT_SELECT_COLS =
  'unit_id, fact_type, source, domain, scope, rating_scope, chapter_id, entity_refs_json, canonical_key, content, positive_replacement, status, proof_count, confidence, evidence_ids_json, superseded_by, locked, pattern_signature, avg_counterfactual_delta, created_at_ms, updated_at_ms';
const DIRECTIVE_SELECT_COLS =
  'directive_id, unit_id, domain, scope, rating_scope, chapter_id, entity_refs_json, canonical_key, content, positive_replacement, source, priority, status, superseded_by, locked, created_at_ms, updated_at_ms';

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
      `SELECT link_id, from_unit_id, to_unit_id, link_type, weight, entity_ref, metadata_json, created_at_ms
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
  for (const data of units)
    lines.push(
      JSON.stringify({ format_version: HINDSIGHT_JSONL_FORMAT_VERSION, type: 'unit', data }),
    );
  for (const data of links)
    lines.push(
      JSON.stringify({ format_version: HINDSIGHT_JSONL_FORMAT_VERSION, type: 'link', data }),
    );
  for (const data of directives)
    lines.push(
      JSON.stringify({ format_version: HINDSIGHT_JSONL_FORMAT_VERSION, type: 'directive', data }),
    );
  for (const data of retracted)
    lines.push(
      JSON.stringify({ format_version: HINDSIGHT_JSONL_FORMAT_VERSION, type: 'retracted', data }),
    );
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
    if (rec.type === 'unit' || rec.type === 'directive') {
      const data = rec.data as { domain?: unknown };
      const isFutureFormat =
        typeof rec.format_version === 'number' &&
        rec.format_version > HINDSIGHT_JSONL_FORMAT_VERSION;
      const domain = normalizeHindsightDomain(data.domain);
      const nextFormatVersion =
        typeof rec.format_version === 'number'
          ? rec.format_version
          : HINDSIGHT_JSONL_FORMAT_VERSION;
      records.push(
        domain === data.domain && !isFutureFormat && rec.format_version === nextFormatVersion
          ? (rec as HindsightJsonlRecord)
          : ({
              format_version: nextFormatVersion,
              type: rec.type,
              data: { ...rec.data, domain },
            } as HindsightJsonlRecord),
      );
      continue;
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
    lines.push(
      JSON.stringify({
        format_version: HINDSIGHT_JSONL_FORMAT_VERSION,
        type: 'unit',
        data: units.get(k)!,
      }),
    );
  }
  for (const k of [...links.keys()].sort()) {
    lines.push(
      JSON.stringify({
        format_version: HINDSIGHT_JSONL_FORMAT_VERSION,
        type: 'link',
        data: links.get(k)!,
      }),
    );
  }
  for (const k of [...directives.keys()].sort()) {
    lines.push(
      JSON.stringify({
        format_version: HINDSIGHT_JSONL_FORMAT_VERSION,
        type: 'directive',
        data: directives.get(k)!,
      }),
    );
  }
  for (const k of [...retracted.keys()].sort()) {
    lines.push(
      JSON.stringify({
        format_version: HINDSIGHT_JSONL_FORMAT_VERSION,
        type: 'retracted',
        data: retracted.get(k)!,
      }),
    );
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
      const u = finalRow;
      upsertUnit.run(
        ...[
          u.unit_id,
          u.fact_type,
          u.source,
          u.domain,
          u.scope,
          u.rating_scope,
          u.chapter_id,
          u.entity_refs_json,
          u.canonical_key,
          u.content,
          u.positive_replacement,
          u.status,
          u.proof_count,
          u.confidence,
          u.evidence_ids_json,
          u.superseded_by,
          u.locked,
          u.pattern_signature,
          u.avg_counterfactual_delta,
          u.created_at_ms,
          u.updated_at_ms,
        ],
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
      const d = finalRow;
      upsertDirective.run(
        ...[
          d.directive_id,
          d.unit_id,
          d.domain,
          d.scope,
          d.rating_scope,
          d.chapter_id,
          d.entity_refs_json,
          d.canonical_key,
          d.content,
          d.positive_replacement,
          d.source,
          d.priority,
          d.status,
          d.superseded_by,
          d.locked,
          d.created_at_ms,
          d.updated_at_ms,
        ],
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
