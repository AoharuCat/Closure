import { randomBytes } from 'node:crypto';
import {
  DECON_ENTITY_TYPES,
  deconDictionarySchema,
  deconEntitySchema,
  type DeconDictionary,
  type DeconEntity,
  type DeconEntityType,
} from '@closure/shared-contracts';
import { getDb, isDbOpen } from './index';
import { getLogger } from '@closure/shell-core/logger';
import {
  DECON_ENTITY_OVERRIDE_OPS,
  applyDeconDictionaryOverrides,
  applyDeconEntityOverrides,
  validateEntityMergeNoCycle,
  type ApplyDeconEntityOverridesResult,
  type DeconEntityOverride,
  type DeconEntityOverrideOp,
  type EffectiveDeconEntity,
} from '../decon/deconEntityOverlay';

export interface UpsertDeconEntityOverrideInput {
  overrideId?: string;
  materialRef: string;
  sourceCanonical: string;
  op: DeconEntityOverrideOp;
  targetName?: string | null;
  targetType?: DeconEntityType | null;
  addAliases?: readonly string[];
  removeAliases?: readonly string[];
  note?: string | null;
  updatedAt?: string;
}

interface DeconEntityOverrideSqlRow {
  override_id: string;
  material_ref: string;
  source_canonical: string;
  op: string;
  target_name: string | null;
  target_type: string | null;
  add_aliases_json: string;
  remove_aliases_json: string;
  note: string | null;
  updated_at: string;
}

function parseStringArrayJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function rowToOverride(r: DeconEntityOverrideSqlRow): DeconEntityOverride | null {
  if (!(DECON_ENTITY_OVERRIDE_OPS as readonly string[]).includes(r.op)) return null;
  if (
    r.target_type !== null &&
    !(DECON_ENTITY_TYPES as readonly string[]).includes(r.target_type)
  ) {
    return null;
  }
  return {
    overrideId: r.override_id,
    materialRef: r.material_ref,
    sourceCanonical: r.source_canonical,
    op: r.op as DeconEntityOverrideOp,
    targetName: r.target_name,
    targetType: r.target_type as DeconEntityType | null,
    addAliases: parseStringArrayJson(r.add_aliases_json),
    removeAliases: parseStringArrayJson(r.remove_aliases_json),
    note: r.note,
    updatedAt: r.updated_at,
  };
}

export function listDeconEntityOverrides(materialRef: string): DeconEntityOverride[] {
  const rows = getDb()
    .prepare(
      'SELECT * FROM closure_decon_entity_override WHERE material_ref = ? ORDER BY source_canonical ASC, override_id ASC',
    )
    .all(materialRef) as DeconEntityOverrideSqlRow[];
  return rows.flatMap((row) => {
    const parsed = rowToOverride(row);
    return parsed === null ? [] : [parsed];
  });
}

export function upsertDeconEntityOverride(
  input: UpsertDeconEntityOverrideInput,
): DeconEntityOverride {
  const materialRef = input.materialRef.trim();
  const sourceCanonical = input.sourceCanonical.trim();
  if (!materialRef || !sourceCanonical) throw new Error('entity-override-invalid-key');
  if (!(DECON_ENTITY_OVERRIDE_OPS as readonly string[]).includes(input.op)) {
    throw new Error(`entity-override-invalid-op:${String(input.op)}`);
  }
  const targetName = input.targetName?.trim() ? input.targetName.trim() : null;
  const targetType = input.targetType ?? null;
  if (targetType !== null && !(DECON_ENTITY_TYPES as readonly string[]).includes(targetType)) {
    throw new Error(`entity-override-invalid-type:${String(targetType)}`);
  }
  if ((input.op === 'rename' || input.op === 'merge_into') && !targetName) {
    throw new Error('entity-override-target-required');
  }

  const existing = listDeconEntityOverrides(materialRef);
  if (input.op === 'merge_into' || (input.op === 'rename' && sourceCanonical !== targetName)) {
    const check = validateEntityMergeNoCycle(existing, sourceCanonical, targetName!);
    if (!check.ok) {
      const prefix = input.op === 'merge_into' ? 'merge' : 'rename';
      throw new Error(`entity-override-${prefix}-${check.reason}`);
    }
  }

  const prev = existing.find((item) => item.sourceCanonical === sourceCanonical);
  const overrideId =
    input.overrideId?.trim() || prev?.overrideId || `ovr-${randomBytes(6).toString('hex')}`;
  const addAliases = [...new Set((input.addAliases ?? []).map((s) => s.trim()).filter(Boolean))];
  const removeAliases = [
    ...new Set((input.removeAliases ?? []).map((s) => s.trim()).filter(Boolean)),
  ];
  const note = input.note !== undefined ? input.note : null;
  const updatedAt = input.updatedAt ?? new Date().toISOString();

  getDb()
    .prepare(
      `INSERT INTO closure_decon_entity_override
         (override_id, material_ref, source_canonical, op, target_name, target_type,
          add_aliases_json, remove_aliases_json, note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(material_ref, source_canonical) DO UPDATE SET
         op = excluded.op, target_name = excluded.target_name, target_type = excluded.target_type,
         add_aliases_json = excluded.add_aliases_json, remove_aliases_json = excluded.remove_aliases_json,
         note = excluded.note, updated_at = excluded.updated_at`,
    )
    .run(
      overrideId,
      materialRef,
      sourceCanonical,
      input.op,
      targetName,
      targetType,
      JSON.stringify(addAliases),
      JSON.stringify(removeAliases),
      note,
      updatedAt,
    );

  return {
    overrideId,
    materialRef,
    sourceCanonical,
    op: input.op,
    targetName,
    targetType,
    addAliases,
    removeAliases,
    note,
    updatedAt,
  };
}

export function deleteDeconEntityOverride(materialRef: string, sourceCanonical: string): boolean {
  const matRef = materialRef.trim();
  const src = sourceCanonical.trim();
  if (!matRef || !src) return false;
  return (
    getDb()
      .prepare(
        'DELETE FROM closure_decon_entity_override WHERE material_ref = ? AND source_canonical = ?',
      )
      .run(matRef, src).changes > 0
  );
}

export function deleteAllDeconEntityOverrides(materialRef: string): number {
  const matRef = materialRef.trim();
  if (!matRef) return 0;
  return getDb()
    .prepare('DELETE FROM closure_decon_entity_override WHERE material_ref = ?')
    .run(matRef).changes;
}

function readRawEntities(materialRef: string, derivedHash: string): DeconEntity[] {
  const rows = getDb()
    .prepare(
      'SELECT * FROM closure_decon_entity WHERE material_ref = ? AND derived_hash = ? ORDER BY canonical_name ASC',
    )
    .all(materialRef, derivedHash) as Array<{
    material_ref: string;
    derived_hash: string;
    canonical_name: string;
    type: string;
    aliases_json: string;
    mentions_json: string;
    audit_json: string;
  }>;
  const out: DeconEntity[] = [];
  for (const r of rows) {
    try {
      out.push(
        deconEntitySchema.parse({
          materialRef: r.material_ref,
          derivedHash: r.derived_hash,
          canonicalName: r.canonical_name,
          type: r.type,
          aliases: JSON.parse(r.aliases_json),
          mentions: JSON.parse(r.mentions_json),
          audit: JSON.parse(r.audit_json),
        }),
      );
    } catch (err) {
      getLogger().warn(
        { table: 'closure_decon_entity', materialRef: r.material_ref, err },
        'closure-decon: malformed entity row skipped',
      );
    }
  }
  return out;
}

function readRawDictionary(materialRef: string, derivedHash: string): DeconDictionary | null {
  const row = getDb()
    .prepare('SELECT * FROM closure_decon_dictionary WHERE material_ref = ? AND derived_hash = ?')
    .get(materialRef, derivedHash) as
    | { material_ref: string; derived_hash: string; entries_json: string }
    | undefined;
  if (!row) return null;
  try {
    return deconDictionarySchema.parse({
      materialRef: row.material_ref,
      derivedHash: row.derived_hash,
      entries: JSON.parse(row.entries_json),
    });
  } catch (err) {
    getLogger().warn(
      { table: 'closure_decon_dictionary', materialRef: row.material_ref, err },
      'closure-decon: malformed dictionary row skipped',
    );
    return null;
  }
}

export function listEffectiveDeconEntitiesWithAudit(
  materialRef: string,
  derivedHash: string,
  rawEntitiesOverride?: readonly DeconEntity[],
): ApplyDeconEntityOverridesResult {
  const raw = rawEntitiesOverride ?? readRawEntities(materialRef, derivedHash);
  const overrides =
    rawEntitiesOverride !== undefined && !isDbOpen() ? [] : listDeconEntityOverrides(materialRef);
  return applyDeconEntityOverrides(raw, overrides);
}

export function listEffectiveDeconEntities(
  materialRef: string,
  derivedHash: string,
  rawEntitiesOverride?: readonly DeconEntity[],
): EffectiveDeconEntity[] {
  return listEffectiveDeconEntitiesWithAudit(materialRef, derivedHash, rawEntitiesOverride)
    .entities;
}

export function getEffectiveDeconDictionary(
  materialRef: string,
  derivedHash: string,
  rawDictionaryOverride?: DeconDictionary | null,
): DeconDictionary | null {
  const raw =
    rawDictionaryOverride !== undefined
      ? rawDictionaryOverride
      : readRawDictionary(materialRef, derivedHash);
  if (raw === null) return null;
  const overrides =
    rawDictionaryOverride !== undefined && !isDbOpen() ? [] : listDeconEntityOverrides(materialRef);
  return overrides.length === 0
    ? raw
    : { ...raw, entries: applyDeconDictionaryOverrides(raw.entries, overrides) };
}
