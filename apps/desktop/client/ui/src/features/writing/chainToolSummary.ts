/** Formats chain tool-call input summaries into plain readable text without raw JSON braces. */
export function formatChainToolInputSummary(
  toolName: string,
  raw: string,
  t: (key: string) => string,
): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return trimmed;
  const obj = parsed as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof obj.mode === 'string' && obj.mode.trim()) {
    const mode = obj.mode.trim();
    const mappedKey = `agent.tool.${toolName}_${mode}`;
    const mapped = t(mappedKey);
    parts.push(mapped !== mappedKey ? mapped : mode.replace(/_/g, ' '));
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'mode' || v === undefined || v === null || v === '') continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      const s = String(v).trim();
      if (s) parts.push(s.length > 40 ? `${s.slice(0, 40)}…` : s);
    } else if (Array.isArray(v) && v.length > 0) {
      const items = v.slice(0, 3).map(String).join('、');
      parts.push(v.length > 3 ? `${items}…` : items);
    }
    if (parts.length >= 3) break;
  }
  return parts.join(' · ');
}
