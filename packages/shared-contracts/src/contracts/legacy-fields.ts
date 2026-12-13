import type { z } from 'zod';

type RecordValue = Record<string, unknown>;
const record = (v: unknown): v is RecordValue =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const pointer = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');
function strippedFields(
  raw: unknown,
  parsed: unknown,
  path = '',
): Array<{ path: string; value: unknown }> {
  if (Array.isArray(raw) && Array.isArray(parsed))
    return raw.flatMap((v, i) => strippedFields(v, parsed[i], `${path}/${i}`));
  if (!record(raw) || !record(parsed)) return [];
  return Object.entries(raw).flatMap(([key, value]) => {
    if (key === 'legacyFields') return [];
    const next = `${path}/${pointer(key)}`;
    return key in parsed
      ? strippedFields(value, parsed[key], next)
      : [{ path: next, value: structuredClone(value) }];
  });
}

/** Preserve unknown author data explicitly, without making a schema passthrough. */
export function preserveTypedLegacyFields<T extends RecordValue>(raw: T, schema: z.ZodType): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return raw;
  const extra = strippedFields(raw, parsed.data);
  if (!extra.length) return raw;
  const previous = Array.isArray(raw.legacyFields) ? raw.legacyFields : [];
  const rows = [...previous];
  for (const item of extra)
    if (!rows.some((v) => JSON.stringify(v) === JSON.stringify(item))) rows.push(item);
  return { ...raw, legacyFields: rows };
}
