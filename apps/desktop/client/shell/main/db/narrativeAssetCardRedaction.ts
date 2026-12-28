import type { CardSchemaSpec } from '@closure/shared-contracts';

function isAdultMarkedRecord(rec: Record<string, unknown>): boolean {
  return (
    rec.adultOnly === true ||
    rec.adult_only === true ||
    rec.ratingScope === 'adult_only' ||
    rec.rating_scope === 'adult_only'
  );
}

/** 非成人轨下剥离设定卡 `adultOnly` 自定义类别与字段（命中整卡标记返 `null`）。 */
export function stripAdultFieldsFromAssetCard(
  card: Record<string, unknown>,
  cardSchema?: CardSchemaSpec | null,
): Record<string, unknown> | null {
  if (isAdultMarkedRecord(card)) return null;
  const cardType = typeof card.type === 'string' ? card.type.trim() : '';
  const customCategory =
    typeof card.customCategory === 'string'
      ? card.customCategory.trim()
      : typeof card.custom_category === 'string'
        ? card.custom_category.trim()
        : '';
  const adultCatIds = new Set(
    (cardSchema?.customCategories ?? [])
      .filter((c) => c.adultOnly === true)
      .map((c) => c.id.trim().toLowerCase()),
  );
  if (adultCatIds.size > 0) {
    const cands = [customCategory, cardType].filter(Boolean).flatMap((v) => {
      const low = v.toLowerCase();
      return [low, low.replace(/^(?:custom:|category:)/, '')];
    });
    if (
      cands.some(
        (c) =>
          adultCatIds.has(c) || adultCatIds.has(`custom:${c}`) || adultCatIds.has(`category:${c}`),
      )
    )
      return null;
  }
  const adultFieldKeys = new Set(
    (cardSchema?.customFields ?? [])
      .filter((d) => d.adultOnly === true && typeof d.key === 'string' && d.key.trim().length > 0)
      .map((d) => d.key.trim()),
  );
  const stripValue = (val: unknown): unknown => {
    if (Array.isArray(val)) {
      return val
        .filter(
          (item) =>
            !(
              item &&
              typeof item === 'object' &&
              !Array.isArray(item) &&
              isAdultMarkedRecord(item as Record<string, unknown>)
            ),
        )
        .map(stripValue);
    }
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      if (isAdultMarkedRecord(rec)) return undefined;
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (adultFieldKeys.has(k)) continue;
        const cleaned = stripValue(v);
        if (cleaned !== undefined) next[k] = cleaned;
      }
      return next;
    }
    return val;
  };
  const cleaned = stripValue(card);
  return cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)
    ? (cleaned as Record<string, unknown>)
    : null;
}
