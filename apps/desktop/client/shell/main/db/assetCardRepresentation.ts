import {
  formatCustomFieldValue,
  hasExplicitR18Tag,
  resolveApplicableCustomFields,
  resolveCardVisibility,
  stripCardSecretFields,
  type CardSchemaSpec,
  type RatingScope,
} from '@closure/shared-contracts';

/** Canonical JSON spans use UTF-16 offsets in the complete asset_cards array. */
export const ASSET_CARD_TEXT_RECIPE = 'asset_cards:canonical-card-json:utf16:v2';
export const ASSET_CARD_COORDINATES = 'asset-cards-canonical-json-utf16' as const;
export const ASSET_CARD_REPRESENTATION_KIND = 'canonical-asset-card-json' as const;

export interface AssetCardRepresentation {
  kind: typeof ASSET_CARD_REPRESENTATION_KIND;
  recipe: typeof ASSET_CARD_TEXT_RECIPE;
  coordinateSpace: typeof ASSET_CARD_COORDINATES;
  cardId: string;
}

const SECRET_DETAIL_KEYS = new Set([
  'secrets',
  'innertruth',
  'hiddenface',
  'flipprerequisites',
  'truth',
  'authornotes',
]);

function isAdultMarkedObject(rec: Record<string, unknown>): boolean {
  return (
    rec.adultOnly === true ||
    rec.adult_only === true ||
    rec.ratingScope === 'adult_only' ||
    rec.rating_scope === 'adult_only'
  );
}

/**
 * Determine a setting card's authoritative `RatingScope` (`'adult_only'` vs `'general'`)
 * from card-level metadata, explicit R18 tags, and `cardSchema.customCategories` (`adultOnly: true`).
 */
export function resolveAssetCardRatingScope(
  original: unknown,
  cardSchema?: CardSchemaSpec | null,
): RatingScope {
  if (!original || typeof original !== 'object' || Array.isArray(original)) return 'general';
  const rec = original as Record<string, unknown>;
  if (isAdultMarkedObject(rec)) return 'adult_only';

  const tags = Array.isArray(rec.tags)
    ? rec.tags.filter((t): t is string => typeof t === 'string')
    : undefined;
  const contentRating =
    typeof rec.content_rating === 'string'
      ? rec.content_rating
      : typeof rec.contentRating === 'string'
        ? rec.contentRating
        : undefined;
  if (hasExplicitR18Tag(tags, contentRating)) return 'adult_only';

  if (cardSchema && Array.isArray(cardSchema.customCategories)) {
    const adultCatIds = new Set(
      cardSchema.customCategories
        .filter((cat) => cat.adultOnly === true)
        .map((cat) => cat.id.trim().toLowerCase()),
    );
    if (adultCatIds.size > 0) {
      const cardType = typeof rec.type === 'string' ? rec.type.trim() : '';
      const customCategory =
        typeof rec.customCategory === 'string'
          ? rec.customCategory.trim()
          : typeof rec.custom_category === 'string'
            ? rec.custom_category.trim()
            : '';
      const candidates = [customCategory, cardType]
        .filter((v) => v.length > 0)
        .flatMap((v) => {
          const low = v.toLowerCase();
          return [low, low.replace(/^(?:custom:|category:)/, '')];
        });
      for (const candidate of candidates) {
        if (
          adultCatIds.has(candidate) ||
          adultCatIds.has(`custom:${candidate}`) ||
          adultCatIds.has(`category:${candidate}`)
        ) {
          return 'adult_only';
        }
      }
    }
  }

  return 'general';
}

/**
 * Strip `adultOnly === true` custom field keys and nested `adultOnly`/`rating_scope: 'adult_only'`
 * blocks from a general-rail card object so all-ages `index_text` / `entry_fts` / vectors never leak R18 fields.
 */
export function stripAdultOnlyFieldsForPublicIndex(
  card: Record<string, unknown>,
  cardSchema?: CardSchemaSpec | null,
): Record<string, unknown> {
  const adultFieldKeys = new Set<string>();
  if (cardSchema && Array.isArray(cardSchema.customFields)) {
    for (const def of cardSchema.customFields) {
      if (def.adultOnly === true && typeof def.key === 'string' && def.key.trim().length > 0) {
        adultFieldKeys.add(def.key.trim());
      }
    }
  }
  const stripVal = (val: unknown): unknown => {
    if (Array.isArray(val)) {
      const out: unknown[] = [];
      for (const item of val) {
        if (
          item &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          isAdultMarkedObject(item as Record<string, unknown>)
        ) {
          continue;
        }
        out.push(stripVal(item));
      }
      return out;
    }
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      if (isAdultMarkedObject(rec)) return undefined;
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (adultFieldKeys.has(k)) continue;
        const cleaned = stripVal(v);
        if (cleaned !== undefined) next[k] = cleaned;
      }
      return next;
    }
    return val;
  };
  const cleaned = stripVal(card);
  return cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)
    ? (cleaned as Record<string, unknown>)
    : {};
}

/**
 * Extract `customCategory`, `characterTier`, and non-secret `details` fields
 * into `closure_entry.index_text` for FTS5 matching while keeping canonical JSON
 * `body_text` & UTF-16 span anchors untouched. Returns `null` for non-public cards
 * (`visibility !== 'known'`) or when no extra metadata exists.
 * For `'general'` cards, strips `def?.adultOnly === true` fields so R18 details never enter all-ages FTS.
 */
export function buildAssetCardCustomIndexText(
  original: unknown,
  cardSchema?: CardSchemaSpec | null,
  explicitVisibility?: string,
  options?: { readonly includeAdultFields?: boolean },
): string | null {
  if (!original || typeof original !== 'object' || Array.isArray(original)) return null;
  const resolvedVisibility = explicitVisibility ?? resolveCardVisibility(original);
  if (resolvedVisibility !== 'known') return null;

  const cardScope = resolveAssetCardRatingScope(original, cardSchema);
  const allowAdultFields = options?.includeAdultFields ?? cardScope === 'adult_only';
  const secretStripped = stripCardSecretFields(
    original as Record<string, unknown>,
    cardSchema,
  ) as Record<string, unknown>;
  const stripped = allowAdultFields
    ? secretStripped
    : stripAdultOnlyFieldsForPublicIndex(secretStripped, cardSchema);
  const lines: string[] = [];

  const customCategory =
    typeof stripped.customCategory === 'string' ? stripped.customCategory.trim() : '';
  if (customCategory) {
    lines.push(`类别: ${customCategory}`);
    const catDef = cardSchema?.customCategories.find((c) => c.id === customCategory);
    if (catDef?.label && catDef.label !== customCategory) {
      lines.push(`自定义分类: ${catDef.label}`);
    }
  }

  const characterTier =
    typeof stripped.characterTier === 'string' ? stripped.characterTier.trim() : '';
  if (characterTier) {
    lines.push(`角色梯队: ${characterTier}`);
  }

  const details = stripped.details;
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    const type = typeof stripped.type === 'string' ? stripped.type : 'custom';
    const applicable = cardSchema
      ? resolveApplicableCustomFields(cardSchema, {
          type,
          customCategory: customCategory || undefined,
        })
      : [];
    const defByKey = new Map(applicable.map((d) => [d.key, d]));
    const allAdultKeys = new Set(
      (cardSchema?.customFields ?? []).filter((f) => f.adultOnly === true).map((f) => f.key),
    );

    for (const [rawKey, rawVal] of Object.entries(details as Record<string, unknown>)) {
      if (rawVal === undefined || rawVal === null) continue;
      if (SECRET_DETAIL_KEYS.has(rawKey.toLowerCase())) continue;
      const def = defByKey.get(rawKey);
      if (def?.secretScope === 'author_only') continue;
      if (!allowAdultFields && (def?.adultOnly === true || allAdultKeys.has(rawKey))) continue;

      if (def) {
        const formatted = formatCustomFieldValue(def, rawVal);
        if (formatted) {
          lines.push(`${def.label} (${rawKey}): ${formatted}`);
        }
      } else if (typeof rawVal === 'string') {
        if (rawVal.trim()) lines.push(`${rawKey}: ${rawVal.trim()}`);
      } else if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
        lines.push(`${rawKey}: ${rawVal}`);
      } else if (typeof rawVal === 'boolean') {
        lines.push(`${rawKey}: ${rawVal ? '是' : '否'}`);
      } else if (Array.isArray(rawVal)) {
        const items = rawVal
          .filter((x) => typeof x === 'string' || typeof x === 'number')
          .map((x) => String(x).trim())
          .filter(Boolean);
        if (items.length > 0) lines.push(`${rawKey}: ${items.join('、')}`);
      }
    }
  }

  return lines.length > 0 ? lines.join('\n') : null;
}
