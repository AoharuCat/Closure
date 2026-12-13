/**
 * V5 Full & V4.5 Precise Reference parameter builder & PNG metadata recovery.
 *
 * Aligned with LBEILC/NovelAIPromptStudio v2.0.10 (GPL-3.0-only):
 * - Supports `character` (with `keepOriginalOutfit`), `style`, `character&style`, and `outfit`/`costume`.
 * - Up to 16 references (`MAX_PRECISE = 16`).
 * - Strength bounds: 0..5 on V5 (`nai-diffusion-5-*`), 0..1 on V4.5 (`nai-diffusion-4-5-*`).
 * - V5 with Precise Reference forces `effort: 'High'` and disables inpaint precise refs.
 * - Each active precise reference adds `5 Anlas` per image (`PRECISE_COST = 5`).
 * - Restores precise reference metadata from NovelAI PNG `Comment` JSON even when reference pixels
 *   are omitted (marks `missingImage: true` so callers can prompt users to supply an image).
 */

import {
  MAX_PRECISE,
  MODEL_CAPS,
  PRECISE_COST,
  PRECISE_TYPES,
  keepsOutfit,
  preciseKind,
  preciseType,
  type ModelId,
  type PreciseCaps,
  type PreciseKind,
  type PreciseReference,
  type PreciseReferenceType,
} from '../shared/params';

export type PreciseReferenceUiKind =
  | 'character'
  | 'style'
  | 'character&style'
  | 'outfit'
  | 'costume';

export interface PreciseReferenceInput {
  readonly id?: string;
  readonly name?: string;
  /** UI kind (`character` | `style` | `character&style` | `outfit` | `costume`) or raw wire type. */
  readonly kind?: PreciseReferenceUiKind;
  readonly type?: PreciseReferenceType | 'outfit';
  /** Applies to `character` and `character&style` on V5 models. */
  readonly keepOriginalOutfit?: boolean;
  /** Reference strength: 0..5 on V5, 0..1 on V4.5. */
  readonly strength?: number;
  /** Reference fidelity: 0..1 (V4.5 sends `1 - fidelity`; V5 always sends secondary strength `0`). */
  readonly fidelity?: number;
  /** Optional relative path, asset ID, or data URL thumbnail; null when restored from PNG without pixels. */
  readonly thumbnail?: string | null;
  readonly assetId?: string | null;
  /** Optional pre-encoded base64 PNG image ready for API transmission. */
  readonly imageBase64?: string | null;
}

export interface NormalizedPreciseReference {
  readonly id: string;
  readonly name: string;
  readonly kind: PreciseKind;
  readonly uiKind: 'character' | 'style' | 'character&style' | 'outfit';
  readonly wireType: PreciseReferenceType;
  readonly keepOriginalOutfit: boolean;
  readonly strength: number;
  readonly fidelity: number;
  readonly thumbnail: string | null;
  readonly assetId: string | null;
  readonly imageBase64: string | null;
  readonly missingImage: boolean;
}

export interface BuiltPreciseReferenceWireParams {
  readonly activeCount: number;
  readonly skippedCount: number;
  readonly estimatedExtraAnlas: number;
  readonly forcedEffort: 'High' | null;
  readonly director_reference_images: string[];
  readonly director_reference_descriptions: Array<{
    caption: { base_caption: PreciseReferenceType; char_captions: [] };
    legacy_uc: false;
  }>;
  readonly director_reference_strength_values: number[];
  readonly director_reference_secondary_strength_values: number[];
  readonly director_reference_information_extracted: number[];
}

export interface RestoredPreciseReference extends PreciseReference {
  readonly kind: PreciseKind;
  readonly uiKind: 'character' | 'style' | 'character&style' | 'outfit';
  readonly keepOriginalOutfit: boolean;
  readonly missingImage: boolean;
}

export const MAX_PRECISE_REFERENCES = MAX_PRECISE;
export const V5_PRECISE_STRENGTH_MAX = 5;
export const V45_PRECISE_STRENGTH_MAX = 1;
export const PRECISE_REFERENCE_ANLAS_COST = PRECISE_COST;

export function getPreciseCapsForModel(modelId: string | null | undefined): PreciseCaps | null {
  if (!modelId) return null;
  const normalized = modelId.replace(/-medium$/, '').replace(/-inpainting$/, '') as ModelId;
  return MODEL_CAPS[normalized]?.precise ?? null;
}

export function normalizePreciseKind(
  kindOrType: PreciseReferenceUiKind | PreciseReferenceType | null | undefined,
): PreciseKind {
  if (kindOrType === 'outfit' || kindOrType === 'costume') return 'costume';
  if (kindOrType === 'character' || kindOrType === 'character_mainoutfit') return 'character';
  if (kindOrType === 'style') return 'style';
  if (kindOrType === 'character&style' || kindOrType === 'character&style_anyoutfit') {
    return 'character&style';
  }
  return 'character&style';
}

export function toUiPreciseKind(
  kind: PreciseKind,
): 'character' | 'style' | 'character&style' | 'outfit' {
  return kind === 'costume' ? 'outfit' : kind;
}

export function resolvePreciseWireType(
  input: Pick<PreciseReferenceInput, 'kind' | 'type' | 'keepOriginalOutfit'>,
  caps?: PreciseCaps | null,
): PreciseReferenceType | null {
  const rawType = input.type;
  let wire: PreciseReferenceType;
  if (rawType === 'outfit') {
    wire = 'costume';
  } else if (rawType && (PRECISE_TYPES as readonly string[]).includes(rawType)) {
    const k = preciseKind(rawType as PreciseReferenceType);
    const keep =
      typeof input.keepOriginalOutfit === 'boolean'
        ? input.keepOriginalOutfit
        : keepsOutfit(rawType as PreciseReferenceType);
    wire = preciseType(k, keep);
  } else {
    const k = normalizePreciseKind(input.kind ?? 'character&style');
    const keep =
      typeof input.keepOriginalOutfit === 'boolean'
        ? input.keepOriginalOutfit
        : k === 'character&style';
    wire = preciseType(k, keep);
  }

  if (caps && !caps.outfit) {
    if (wire === 'costume') return null;
    if (wire === 'character_mainoutfit') return 'character';
    if (wire === 'character&style_anyoutfit') return 'character&style';
  }
  return wire;
}

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

/**
 * Normalizes and validates up to 16 precise references against target model capabilities.
 */
export function normalizePreciseReferences(
  items: readonly PreciseReferenceInput[],
  modelId: string = 'nai-diffusion-5-full',
): NormalizedPreciseReference[] {
  const caps = getPreciseCapsForModel(modelId);
  const strengthMax = caps?.strengthMax ?? V5_PRECISE_STRENGTH_MAX;
  const out: NormalizedPreciseReference[] = [];

  for (let i = 0; i < Math.min(items.length, MAX_PRECISE_REFERENCES); i++) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const wireType = resolvePreciseWireType(item, caps);
    if (!wireType) continue;
    const kind = preciseKind(wireType);
    const thumbnail =
      typeof item.thumbnail === 'string' && item.thumbnail.trim() ? item.thumbnail.trim() : null;
    const assetId =
      typeof item.assetId === 'string' && item.assetId.trim() ? item.assetId.trim() : null;
    const imageBase64 =
      typeof item.imageBase64 === 'string' && item.imageBase64.trim()
        ? item.imageBase64.trim().replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
        : null;
    out.push({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `precise-${i + 1}`,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : `参考 ${i + 1}`,
      kind,
      uiKind: toUiPreciseKind(kind),
      wireType,
      keepOriginalOutfit: keepsOutfit(wireType),
      strength: clampFinite(item.strength, 0, strengthMax, 1),
      fidelity: clampFinite(item.fidelity, 0, 1, 1),
      thumbnail,
      assetId,
      imageBase64,
      missingImage: !thumbnail && !assetId && !imageBase64,
    });
  }

  return out;
}

/**
 * Builds NovelAI API `director_reference_*` parameters for V5 Full / V5 Curated / V4.5.
 * Entries without resolved base64 pixels are skipped (not billed, not transmitted).
 */
export function buildPreciseReferenceParameters(
  items: readonly PreciseReferenceInput[],
  modelId: string,
  resolvedBase64ById?: ReadonlyMap<string, string> | readonly (string | null | undefined)[],
  options?: { isInpaint?: boolean },
): BuiltPreciseReferenceWireParams {
  const caps = getPreciseCapsForModel(modelId);
  if (!caps) {
    throw new Error(`Model "${modelId}" does not support Precise Reference.`);
  }
  if (options?.isInpaint && !caps.inpaint) {
    return {
      activeCount: 0,
      skippedCount: items.length,
      estimatedExtraAnlas: 0,
      forcedEffort: null,
      director_reference_images: [],
      director_reference_descriptions: [],
      director_reference_strength_values: [],
      director_reference_secondary_strength_values: [],
      director_reference_information_extracted: [],
    };
  }
  if (items.length > MAX_PRECISE_REFERENCES) {
    throw new Error(
      `Precise Reference count (${items.length}) exceeds maximum (${MAX_PRECISE_REFERENCES}).`,
    );
  }

  const normalized = normalizePreciseReferences(items, modelId);
  const images: string[] = [];
  const descriptions: BuiltPreciseReferenceWireParams['director_reference_descriptions'] = [];
  const strengths: number[] = [];
  const secondaryStrengths: number[] = [];
  const infoExtracted: number[] = [];
  let skippedCount = items.length - normalized.length;

  for (let i = 0; i < normalized.length; i++) {
    const ref = normalized[i]!;
    let b64: string | null = ref.imageBase64;
    if (!b64 && resolvedBase64ById) {
      if (Array.isArray(resolvedBase64ById)) {
        const candidate = resolvedBase64ById[i];
        b64 = typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
      } else {
        const map = resolvedBase64ById as ReadonlyMap<string, string>;
        const candidate = map.get(ref.id) ?? (ref.assetId ? map.get(ref.assetId) : undefined);
        b64 = typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
      }
    }
    if (!b64) {
      skippedCount += 1;
      continue;
    }
    const cleanB64 = b64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
    images.push(cleanB64);
    descriptions.push({
      caption: {
        base_caption: ref.wireType,
        char_captions: [],
      },
      legacy_uc: false,
    });
    strengths.push(ref.strength);
    secondaryStrengths.push(caps.fidelity ? Number((1 - ref.fidelity).toFixed(4)) : 0);
    infoExtracted.push(1);
  }

  const isV5 = modelId.startsWith('nai-diffusion-5-');
  return {
    activeCount: images.length,
    skippedCount,
    estimatedExtraAnlas: images.length * PRECISE_REFERENCE_ANLAS_COST,
    forcedEffort: isV5 && images.length > 0 ? 'High' : null,
    director_reference_images: images,
    director_reference_descriptions: descriptions,
    director_reference_strength_values: strengths,
    director_reference_secondary_strength_values: secondaryStrengths,
    director_reference_information_extracted: infoExtracted,
  };
}

/**
 * Restores Precise Reference items from NovelAI PNG metadata (`Comment` JSON or parsed parameters).
 * Supports both legacy `director_reference_strength_values` and newer `director_reference_strengths`.
 * When reference pixels are absent in PNG metadata, returns `thumbnail: null, missingImage: true`.
 */
export function parsePreciseReferencesFromMetadata(
  rawParams: Record<string, unknown> | null | undefined,
): RestoredPreciseReference[] {
  if (!rawParams || typeof rawParams !== 'object') return [];
  const images = Array.isArray(rawParams.director_reference_images)
    ? (rawParams.director_reference_images as unknown[])
    : [];
  const descriptions = Array.isArray(rawParams.director_reference_descriptions)
    ? (rawParams.director_reference_descriptions as unknown[])
    : [];
  const strengths = Array.isArray(rawParams.director_reference_strengths)
    ? (rawParams.director_reference_strengths as unknown[])
    : [];
  const oldStrengths = Array.isArray(rawParams.director_reference_strength_values)
    ? (rawParams.director_reference_strength_values as unknown[])
    : [];
  const secondary = Array.isArray(rawParams.director_reference_secondary_strengths)
    ? (rawParams.director_reference_secondary_strengths as unknown[])
    : [];
  const oldSecondary = Array.isArray(rawParams.director_reference_secondary_strength_values)
    ? (rawParams.director_reference_secondary_strength_values as unknown[])
    : [];

  const count = Math.min(
    MAX_PRECISE_REFERENCES,
    Math.max(
      images.length,
      descriptions.length,
      strengths.length,
      oldStrengths.length,
      secondary.length,
      oldSecondary.length,
    ),
  );
  if (count === 0) return [];

  const out: RestoredPreciseReference[] = [];
  for (let i = 0; i < count; i++) {
    const desc = descriptions[i] as { caption?: { base_caption?: unknown } } | undefined;
    const rawCaption =
      typeof desc?.caption?.base_caption === 'string' ? desc.caption.base_caption : '';
    const type: PreciseReferenceType = (PRECISE_TYPES as readonly string[]).includes(rawCaption)
      ? (rawCaption as PreciseReferenceType)
      : 'character&style';
    const rawStrength = strengths[i] ?? oldStrengths[i];
    const rawSec = secondary[i] ?? oldSecondary[i];
    const strength = clampFinite(rawStrength, 0, V5_PRECISE_STRENGTH_MAX, 1);
    const fidelity = clampFinite(
      typeof rawSec === 'number' && Number.isFinite(rawSec) ? 1 - rawSec : 1,
      0,
      1,
      1,
    );
    const imgVal =
      typeof images[i] === 'string' && (images[i] as string).trim()
        ? (images[i] as string).trim()
        : null;
    const thumbnail = imgVal
      ? imgVal.startsWith('data:image/')
        ? imgVal
        : `data:image/png;base64,${imgVal}`
      : null;
    const kind = preciseKind(type);
    out.push({
      id: `embedded-precise-${i}`,
      name: `参考 ${i + 1}`,
      thumbnail,
      type,
      kind,
      uiKind: toUiPreciseKind(kind),
      keepOriginalOutfit: keepsOutfit(type),
      strength,
      fidelity,
      missingImage: thumbnail === null,
    });
  }
  return out;
}
