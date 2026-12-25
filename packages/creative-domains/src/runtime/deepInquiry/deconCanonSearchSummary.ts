/** Compact formatter for `closure_canon_entry` payloads surfaced in `search_craft`. */
import { queryDeconCanonEntries } from '@closure/storage-engine/db/closure-canon';

export function summarizeCanonPayload(payload: unknown, maxChars = 240): string {
  let raw = '';
  if (typeof payload === 'string') {
    raw = payload;
  } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'string') parts.push(`${k}: ${v.trim()}`);
      else if (typeof v === 'number' || typeof v === 'boolean') parts.push(`${k}: ${String(v)}`);
      else if (Array.isArray(v) && v.length > 0) parts.push(`${k}: ${JSON.stringify(v)}`);
    }
    raw = parts.join('；');
  }
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '（无摘要）';
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars).trimEnd()}…`;
}

export function formatDeconCanonSearchLines(options: {
  allowedProjectId: string | null;
  query?: string;
  allowAdult: boolean;
  limit: number;
}): string[] {
  const canonRes = queryDeconCanonEntries({
    allowedProjectId: options.allowedProjectId,
    query: options.query || undefined,
    allowAdult: options.allowAdult,
    limit: options.limit,
  });
  return canonRes.entries
    .slice(0, options.limit)
    .map((e) => `- **[canon:${e.domain}] ${e.name}**：${summarizeCanonPayload(e.payload)}`);
}
