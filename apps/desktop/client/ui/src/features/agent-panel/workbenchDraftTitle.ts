const LEGACY_ENTRY_ID_RE =
  /\b(?:entry\s+(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const LEGACY_ROUND_SEP_RE = /([·:/\-—]\s*)r(\d+)\b/g;
const LEGACY_ROUND_START_RE = /^r(\d+)\b/;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Sanitizes legacy draft display titles for author-facing lists:
 * 1. Deduplicates repeated `历史 历史同步记录` / duplicated legacy label prefixes.
 * 2. Strips internal numeric/UUID `entry <id>` identifiers.
 * 3. Converts legacy checkpoint round tokens (`· r12`) into localized round labels.
 */
export function formatDraftDisplayTitle(
  raw: string,
  legacyLabel: string,
  untitled: string,
  formatRound: (round: string) => string,
): string {
  let cleaned = raw
    .replace(/legacy-story-sync:[a-z0-9_-]+/gi, legacyLabel)
    .replace(/\bstory[-_]sync\b/gi, legacyLabel)
    .replace(LEGACY_ENTRY_ID_RE, '');

  if (legacyLabel.trim()) {
    const escLegacy = escapeRegExp(legacyLabel.trim());
    cleaned = cleaned.replace(new RegExp(`${escLegacy}(?:\\s+${escLegacy})+`, 'gi'), legacyLabel);
  }
  cleaned = cleaned
    .replace(/历史\s+(?=历史)/g, '')
    .replace(/歷史\s+(?=歷史)/g, '')
    .replace(/\bHistory\s+(?=History\b)/gi, '')
    .replace(LEGACY_ROUND_SEP_RE, (_, sep: string, num: string) => `${sep}${formatRound(num)}`)
    .replace(LEGACY_ROUND_START_RE, (_, num: string) => formatRound(num))
    .replace(/\s*·\s*(?:·\s*)+/g, ' · ')
    .replace(/\s*[·:/\-—]\s*(?=[·:/\-—]|$)/g, '')
    .replace(/(?:^[\s·:/\-—]+|[\s·:/\-—]+$)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || untitled;
}
