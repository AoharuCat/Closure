/**
 * Pure creative-field baseline & overview meta observation helpers.
 * Extracted from `runtime/researchAuthor/authorApplicationState.ts` and
 * `runtime/nativeChapterSourceReceipt.ts` so `db/`, `fs/`, and `runtime/` share
 * a single zero-upward-dep source.
 */
import { z } from 'zod';
import type { CreativeFieldKey, Json } from '@closure/shared-contracts';
import { canonicalJsonHash } from './storeRuntimeCore';

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

export const creativeSourceSchema = z
  .object({
    fieldVersion: z.number().int().nonnegative(),
    valueSha256: sha256Hex,
    locked: z.boolean(),
    present: z.boolean(),
  })
  .strict();

export type NativeChapterCreativeSource = z.infer<typeof creativeSourceSchema>;

export const CREATIVE_FIELD_DOC_KEY: Readonly<Record<CreativeFieldKey, string>> = {
  creative_brief: 'creative_brief',
  world_setting: 'world_setting',
  outline: 'outline_v2',
  episode_outlines: 'episode_outlines',
  growth_curve: 'growth_curve',
  pacing_curve: 'pacing_curve',
  emotion_curve: 'emotion_curve',
  asset_cards: 'asset_cards',
  relationship_graph: 'relationship_graph',
  promise_registry: 'promise_registry',
  info_release_map: 'info_release_map',
  scene_graph: 'scene_graph',
  arc_registry: 'arc_registry',
  creative_preferences: 'creative_preferences',
};

export interface CreativeFieldBaselineObserved {
  readonly fieldVersion: number;
  readonly valueSha256: string;
  readonly locked: boolean;
}

/**
 * Observes a creative field baseline from a fresh-loaded `project.yaml` document.
 */
export const observeCreativeFieldBaseline = (
  doc: Record<string, unknown>,
  field: string,
): CreativeFieldBaselineObserved | undefined => {
  const docKey = (CREATIVE_FIELD_DOC_KEY as Record<string, string | undefined>)[field];
  if (docKey === undefined) return undefined;
  const meta = (doc.field_metadata as Record<string, Record<string, unknown>> | undefined)?.[field];
  const value = doc[docKey] ?? null;
  return {
    fieldVersion: typeof meta?.version === 'number' ? meta.version : 0,
    valueSha256: canonicalJsonHash(value as unknown as Json),
    locked: meta?.locked === true,
  };
};

/**
 * Observes a creative field baseline including document own-key presence
 * (matches `runtime/nativeChapterSourceReceipt.ts` contract).
 */
export function observeNativeChapterCreativeSource(
  doc: Record<string, unknown>,
  field: string,
): NativeChapterCreativeSource {
  const observed = observeCreativeFieldBaseline(doc, field);
  if (observed === undefined) throw new Error('native-chapter-source-field-unsupported');
  const key = field === 'outline' ? 'outline_v2' : field;
  return creativeSourceSchema.parse({ ...observed, present: Object.hasOwn(doc, key) });
}

/** `project.yaml` `meta` bounded overview keys. */
export const OVERVIEW_META_KEYS = [
  'name',
  'logline',
  'synopsis',
  'genre',
  'theme',
  'tone',
] as const;

export interface OverviewBaselineObserved {
  readonly metaVersion: number;
  readonly subsetSha256: string;
  readonly presentKeys: readonly string[];
}

export const observeOverviewBaseline = (
  doc: Record<string, unknown>,
): OverviewBaselineObserved | undefined => {
  const meta = doc.meta as Record<string, unknown> | undefined;
  if (meta === null || typeof meta !== 'object') return undefined;
  const subset: Record<string, unknown> = {};
  const presentKeys: string[] = [];
  for (const key of OVERVIEW_META_KEYS) {
    const value = meta[key];
    if (value === undefined || value === null) continue;
    subset[key] = value;
    presentKeys.push(key);
  }
  return {
    metaVersion: typeof meta.version === 'number' ? meta.version : 0,
    subsetSha256: canonicalJsonHash(subset as unknown as Json),
    presentKeys,
  };
};
