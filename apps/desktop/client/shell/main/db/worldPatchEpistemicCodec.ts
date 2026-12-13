import { epistemicPatchMetaSchema, type EpistemicPatchMeta } from '@closure/shared-contracts';

/**
 * Serialize optional cognitive epistemic metadata for `closure_world_patch.epistemic_meta_json`.
 * Returns `null` when absent or invalid so non-cognitive and legacy patches incur zero payload overhead.
 */
export function encodeEpistemicMetaJson(
  meta: EpistemicPatchMeta | null | undefined,
): string | null {
  if (meta == null) return null;
  const parsed = epistemicPatchMetaSchema.safeParse(meta);
  return parsed.success ? JSON.stringify(parsed.data) : null;
}

/**
 * Fault-tolerant decoder for `closure_world_patch.epistemic_meta_json`.
 * Legacy `NULL` columns, malformed JSON, or schema-invalid payloads degrade silently to `undefined`.
 */
export function decodeEpistemicMetaJson(raw: unknown): EpistemicPatchMeta | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = epistemicPatchMetaSchema.safeParse(JSON.parse(trimmed));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Decode an inline object or JSON string representing optional `EpistemicPatchMeta`.
 */
export function decodeOptionalEpistemicMeta(raw: unknown): EpistemicPatchMeta | undefined {
  if (raw == null) return undefined;
  if (typeof raw === 'string') return decodeEpistemicMetaJson(raw);
  const parsed = epistemicPatchMetaSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
