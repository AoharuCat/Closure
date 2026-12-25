import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { isAdultOnlyAssetCard, type CardSchemaSpec } from '@closure/shared-contracts';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
} from '../../core/restrictedBlockSanitizer';

export const STORY_SYNC_ADULT_PRUNE_OPTS = {
  stripAuthorOnly: false,
  stripAdultOnly: true,
} as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export const isExistingAdultCard = (
  rec: Record<string, unknown>,
  cardSchema: CardSchemaSpec | null,
) =>
  isAdultOnlyAssetCard(rec, cardSchema) || isRestrictedJsonRecord(rec, STORY_SYNC_ADULT_PRUNE_OPTS);

export function hasRestrictedAdultTextInValue(value: unknown, depth = 0): boolean {
  if (depth > 8 || value == null) return false;
  if (typeof value === 'string') return hasAdultRestrictedTextContent(value);
  if (Array.isArray(value))
    return value.some((item) => hasRestrictedAdultTextInValue(item, depth + 1));
  if (typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    isRestrictedJsonRecord(rec, STORY_SYNC_ADULT_PRUNE_OPTS) ||
    Object.values(rec).some((v) => hasRestrictedAdultTextInValue(v, depth + 1))
  );
}

const isNonEmptyAdultFieldVal = (v: unknown) =>
  v != null && v !== '' && !(Array.isArray(v) && !v.length);

function hasAdultCustomFieldInContainers(
  rec: Record<string, unknown>,
  adultKeys: readonly string[],
): boolean {
  const buckets: unknown[] = [rec.details, rec.customDetailOverrides, rec.fieldOverrides];
  if (Array.isArray(rec.evolutionStages)) {
    for (const st of rec.evolutionStages) {
      if (isPlainObject(st)) {
        buckets.push(st.details, st.customDetailOverrides, st.fieldOverrides);
      }
    }
  }
  for (const raw of buckets) {
    if (!isPlainObject(raw)) continue;
    const nested = isPlainObject(raw.details) ? raw.details : undefined;
    for (const k of adultKeys) {
      if (
        isNonEmptyAdultFieldVal(raw[k]) ||
        isNonEmptyAdultFieldVal(raw[`details.${k}`]) ||
        (nested && isNonEmptyAdultFieldVal(nested[k]))
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isAdultCardOrPayload(value: unknown, cardSchema: CardSchemaSpec | null): boolean {
  if (!isPlainObject(value)) return false;
  if (isExistingAdultCard(value, cardSchema)) return true;
  const adultKeys = Array.isArray(cardSchema?.customFields)
    ? cardSchema.customFields
        .filter((d) => d.adultOnly === true && typeof d.key === 'string' && d.key)
        .map((d) => d.key)
    : [];
  if (adultKeys.length > 0 && hasAdultCustomFieldInContainers(value, adultKeys)) return true;
  return hasRestrictedAdultTextInValue(value);
}

export function collectRawYamlHiddenAdultCardIds(
  projectDir: string,
  cardSchema: CardSchemaSpec | null,
): Set<string> {
  const ids = new Set<string>();
  try {
    const yamlPath = path.resolve(projectDir, 'project.yaml');
    if (!existsSync(yamlPath)) return ids;
    const rawDoc = yaml.parse(readFileSync(yamlPath, 'utf-8').replace(/^\uFEFF/, '')) as Record<
      string,
      unknown
    > | null;
    for (const raw of Array.isArray(rawDoc?.asset_cards) ? rawDoc.asset_cards : []) {
      if (!isPlainObject(raw)) continue;
      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      if (id && isExistingAdultCard(raw, cardSchema)) ids.add(id);
    }
  } catch {
    /* unreadable/mocked project */
  }
  return ids;
}
