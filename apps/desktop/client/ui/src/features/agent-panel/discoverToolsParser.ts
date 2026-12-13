/**
 * Pure parser & sanitizer for `discover_tools` tool results.
 *
 * Consumes structured `metadata` (`expandedToolIds`, `expandedSchemas`,
 * `catalogItems`, `domain`, `query`, `rejectedLegacyIds`, `unknownIds`) when
 * present, and gracefully falls back to parsing legacy persisted Markdown
 * outputs while stripping raw ` ```json ... ``` ` schemas and internal
 * `Level-2` / `JSON Schema` / raw domain enum jargon.
 *
 * Pure module — no React, no store, no circular imports with `toolMeta.ts`.
 */

export const KNOWN_TOOL_DISCLOSURE_DOMAINS = [
  'all',
  'writing',
  'plot_structure',
  'world_settings',
  'atlas',
  'research',
  'visual_media',
  'cocreation',
  'workflow_git',
] as const;

export type KnownToolDisclosureDomain = (typeof KNOWN_TOOL_DISCLOSURE_DOMAINS)[number];

const KNOWN_DOMAIN_SET = new Set<string>(KNOWN_TOOL_DISCLOSURE_DOMAINS);

export interface DiscoverToolsExpandedItem {
  readonly id: string;
  readonly domain?: string;
  readonly description: string;
}

export interface DiscoverToolsCatalogItem {
  readonly id: string;
  readonly domain: string;
  readonly summary: string;
}

export interface DiscoverToolsData {
  readonly domain?: string;
  readonly query?: string;
  readonly catalogCount: number;
  readonly expandedItems: DiscoverToolsExpandedItem[];
  readonly catalogItems: DiscoverToolsCatalogItem[];
  readonly rejectedLegacyIds: string[];
  readonly unknownIds: string[];
  readonly fromLegacyOutput: boolean;
}

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const RAW_DOMAIN_ENUM_PAREN_RE =
  /[（(][^）)\n]*(?:plot_structure|world_settings|visual_media|workflow_git)[^）)\n]*[）)]/gi;
const RAW_TECHNICAL_JARGON_RE =
  /\b(?:Level-[12]|Draft-7|JSON\s*Schema|inputSchema|opStatus|authorActionId|Fail-Closed)\b|完整\s*JSON\s*Schema|两级渐进披露发现入口[：:]?\s*|按\s*toolIds\s*展开[^。；;\n]*/gi;
const RAW_DOMAIN_SLUG_RE = /\b(?:plot_structure|world_settings|visual_media|workflow_git)\b/g;

export function isKnownToolDomain(value: unknown): value is KnownToolDisclosureDomain {
  return typeof value === 'string' && KNOWN_DOMAIN_SET.has(value.trim());
}

/**
 * Turn an LLM-facing tool description into a calm, one-line human-readable
 * purpose summary with all fenced JSON schemas and internal disclosure jargon
 * removed.
 */
export function sanitizeDiscoverToolDescription(raw: unknown, maxChars = 110): string {
  if (typeof raw !== 'string') return '';
  const text = raw
    .replace(FENCED_CODE_BLOCK_RE, ' ')
    .replace(RAW_DOMAIN_ENUM_PAREN_RE, '')
    .replace(RAW_TECHNICAL_JARGON_RE, '')
    .replace(RAW_DOMAIN_SLUG_RE, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*>#]+\s*/gm, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/\s*([，,。；;：:])/g, '$1')
    .replace(/^[：:，,、。\s]+/, '')
    .trim();

  if (!text) return '';

  // Keep the first meaningful sentence (or two short sentences if the first is terse).
  const zhEnd = text.indexOf('。');
  const enMatch = /\.(?:\s|$)/.exec(text);
  const enEnd = enMatch ? enMatch.index : -1;

  let sentence = text;
  if (zhEnd >= 0 && (enEnd < 0 || zhEnd <= enEnd)) {
    const first = text.slice(0, zhEnd + 1).trim();
    if (first.length < 18 && zhEnd + 1 < text.length) {
      const rest = text.slice(zhEnd + 1).trim();
      const nextZhEnd = rest.indexOf('。');
      sentence =
        nextZhEnd >= 0 ? `${first}${rest.slice(0, nextZhEnd + 1).trim()}` : `${first}${rest}`;
    } else {
      sentence = first;
    }
  } else if (enEnd >= 0) {
    const first = text.slice(0, enEnd + 1).trim();
    if (first.length < 24 && enEnd + 1 < text.length) {
      const rest = text.slice(enEnd + 1).trim();
      const nextEnMatch = /\.(?:\s|$)/.exec(rest);
      sentence = nextEnMatch
        ? `${first} ${rest.slice(0, nextEnMatch.index + 1).trim()}`
        : `${first} ${rest}`;
    } else {
      sentence = first;
    }
  }

  sentence = sentence.trim();
  if (sentence.length > maxChars) {
    return `${sentence.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return sentence;
}

interface ParsedLegacyOutput {
  catalogItems: DiscoverToolsCatalogItem[];
  expandedItems: DiscoverToolsExpandedItem[];
  rejectedLegacyIds: string[];
  unknownIds: string[];
  hasAnyMarker: boolean;
}

function parseIdListSegment(segment: string): string[] {
  return segment
    .split(/[,，、\s]+/)
    .map((item) => item.replace(/[`'"]/g, '').trim())
    .filter((item) => /^[a-z][a-z0-9_]*$/i.test(item));
}

function parseLegacyDiscoverMarkdown(output: string): ParsedLegacyOutput {
  const withoutCode = output.replace(FENCED_CODE_BLOCK_RE, '\n');
  const lines = withoutCode.split(/\r?\n/);

  const catalogItems: DiscoverToolsCatalogItem[] = [];
  const expandedItems: DiscoverToolsExpandedItem[] = [];
  const rejectedLegacyIds: string[] = [];
  const unknownIds: string[] = [];

  let section: 'none' | 'catalog' | 'expanded' = 'none';
  let currentDomain = '';
  let currentExpanded: { id: string; domain?: string; descLines: string[] } | null = null;
  let hasAnyMarker = false;

  const flushExpanded = () => {
    if (!currentExpanded) return;
    expandedItems.push({
      id: currentExpanded.id,
      ...(currentExpanded.domain ? { domain: currentExpanded.domain } : {}),
      description: sanitizeDiscoverToolDescription(currentExpanded.descLines.join(' ')),
    });
    currentExpanded = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^##\s+(?:可用工具目录|Available\s+Tools\b)/i.test(line)) {
      flushExpanded();
      section = 'catalog';
      hasAnyMarker = true;
      continue;
    }
    if (/^##\s+(?:已展开|Loaded\s+Tools\b|Expanded\s+Tools\b)/i.test(line)) {
      flushExpanded();
      section = 'expanded';
      hasAnyMarker = true;
      continue;
    }

    const legacyMatch =
      /^>\s*(?:已退役旧读工具|[^：:\n]*(?:legacy|retired|deprecated|replaced)[^：:\n]*)[：:]\s*([^。.\n]+)/i.exec(
        line,
      );
    if (legacyMatch?.[1]) {
      flushExpanded();
      rejectedLegacyIds.push(...parseIdListSegment(legacyMatch[1]));
      hasAnyMarker = true;
      continue;
    }
    const unknownMatch =
      /^>\s*(?:未找到工具\s*ID|[^：:\n]*(?:unknown|unrecognized|not\s+found|missing)[^：:\n]*)[：:]\s*([^。.\n]+)/i.exec(
        line,
      );
    if (unknownMatch?.[1]) {
      flushExpanded();
      unknownIds.push(...parseIdListSegment(unknownMatch[1]));
      hasAnyMarker = true;
      continue;
    }

    if (/当前筛选条件下未找到匹配工具|no\s+matching\s+tools/i.test(line)) {
      hasAnyMarker = true;
      continue;
    }

    if (section === 'catalog') {
      const parenDomainHeading = /^###\s+.+?[（(]([a-z0-9_]+)[）)]\s*$/i.exec(line);
      if (parenDomainHeading?.[1]) {
        currentDomain = parenDomainHeading[1].trim();
        continue;
      }
      const bareDomainHeading = /^###\s+([a-z0-9_]+)\s*$/i.exec(line);
      if (bareDomainHeading?.[1]) {
        currentDomain = bareDomainHeading[1].trim();
        continue;
      }
      const itemMatch = /^-\s*`?([a-z][a-z0-9_]*)`?\s*[：:]\s*(.+)$/i.exec(line);
      if (itemMatch?.[1]) {
        catalogItems.push({
          id: itemMatch[1].trim(),
          domain: currentDomain || 'workflow_git',
          summary: sanitizeDiscoverToolDescription(itemMatch[2] ?? ''),
        });
      }
      continue;
    }

    if (section === 'expanded') {
      const expandedHeading =
        /^###\s+`?([a-z][a-z0-9_]*)`?(?:\s*[（(]([a-z0-9_]+)[）)])?\s*$/i.exec(line);
      if (expandedHeading?.[1]) {
        flushExpanded();
        currentExpanded = {
          id: expandedHeading[1].trim(),
          domain: expandedHeading[2]?.trim() || undefined,
          descLines: [],
        };
        continue;
      }
      if (currentExpanded && !line.startsWith('#') && !line.startsWith('>')) {
        currentExpanded.descLines.push(line);
      }
    }
  }
  flushExpanded();

  return {
    catalogItems,
    expandedItems,
    rejectedLegacyIds: [...new Set(rejectedLegacyIds)],
    unknownIds: [...new Set(unknownIds)],
    hasAnyMarker,
  };
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
}

/**
 * Extract a structured, human-readable view model for a `discover_tools` result.
 * Returns `null` for non-`discover_tools` calls or error outputs.
 */
export function extractDiscoverToolsData(result: {
  toolId?: string;
  toolName?: string;
  output?: unknown;
  metadata?: unknown;
}): DiscoverToolsData | null {
  const toolName = result.toolName ?? result.toolId;
  if (toolName !== 'discover_tools') return null;
  if (typeof result.output === 'string' && /^\s*error\b/i.test(result.output)) {
    return null;
  }

  const meta =
    result.metadata && typeof result.metadata === 'object' && !Array.isArray(result.metadata)
      ? (result.metadata as Record<string, unknown>)
      : undefined;

  const outputText = typeof result.output === 'string' ? result.output : '';
  const hasStructuredMeta =
    meta !== undefined &&
    (typeof meta.domain === 'string' ||
      typeof meta.query === 'string' ||
      typeof meta.catalogCount === 'number' ||
      Array.isArray(meta.catalogItems) ||
      Array.isArray(meta.expandedToolIds) ||
      Array.isArray(meta.expandedSchemas) ||
      Array.isArray(meta.rejectedLegacyIds) ||
      Array.isArray(meta.unknownIds));

  const legacy = outputText.trim().length > 0 ? parseLegacyDiscoverMarkdown(outputText) : null;

  if (!hasStructuredMeta && !legacy?.hasAnyMarker) {
    // Still treat a discover_tools call with no error as an empty discovery view
    // so raw backend markdown never leaks on unknown/minimal payloads.
    if (!outputText.trim()) return null;
  }

  // 1. Expanded items: prefer metadata.expandedSchemas + metadata.expandedToolIds, backfill from legacy text.
  const expandedById = new Map<string, DiscoverToolsExpandedItem>();
  if (Array.isArray(meta?.expandedSchemas)) {
    for (const raw of meta.expandedSchemas) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id) continue;
      expandedById.set(id, {
        id,
        domain:
          typeof entry.domain === 'string' && entry.domain.trim() ? entry.domain.trim() : undefined,
        description: sanitizeDiscoverToolDescription(entry.description),
      });
    }
  }
  if (legacy) {
    for (const item of legacy.expandedItems) {
      const existing = expandedById.get(item.id);
      if (!existing) {
        expandedById.set(item.id, item);
      } else if (!existing.description && item.description) {
        expandedById.set(item.id, {
          ...existing,
          domain: existing.domain ?? item.domain,
          description: item.description,
        });
      }
    }
  }

  const expandedIdsOrder = asStringArray(meta?.expandedToolIds);
  const expandedItems: DiscoverToolsExpandedItem[] = [];
  const seenExpanded = new Set<string>();
  for (const id of expandedIdsOrder) {
    if (seenExpanded.has(id)) continue;
    seenExpanded.add(id);
    expandedItems.push(
      expandedById.get(id) ?? {
        id,
        description: '',
      },
    );
  }
  for (const [id, item] of expandedById.entries()) {
    if (seenExpanded.has(id)) continue;
    seenExpanded.add(id);
    expandedItems.push(item);
  }

  // 2. Catalog items: prefer metadata.catalogItems, backfill from legacy text when metadata lacked catalogItems.
  const catalogItems: DiscoverToolsCatalogItem[] = [];
  const seenCatalog = new Set<string>();
  if (Array.isArray(meta?.catalogItems)) {
    for (const raw of meta.catalogItems) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id || seenCatalog.has(id)) continue;
      seenCatalog.add(id);
      catalogItems.push({
        id,
        domain:
          typeof entry.domain === 'string' && entry.domain.trim()
            ? entry.domain.trim()
            : 'workflow_git',
        summary: sanitizeDiscoverToolDescription(entry.summary),
      });
    }
  }
  if (catalogItems.length === 0 && legacy && legacy.catalogItems.length > 0) {
    for (const item of legacy.catalogItems) {
      if (seenCatalog.has(item.id)) continue;
      seenCatalog.add(item.id);
      catalogItems.push(item);
    }
  }

  // 3. Domain, query, counts, notices
  let domain =
    typeof meta?.domain === 'string' && meta.domain.trim() ? meta.domain.trim() : undefined;
  if (!domain && catalogItems.length > 0) {
    const distinctDomains = new Set(catalogItems.map((item) => item.domain));
    domain = distinctDomains.size === 1 ? catalogItems[0]!.domain : 'all';
  }
  const query =
    typeof meta?.query === 'string' && meta.query.trim() ? meta.query.trim() : undefined;
  const catalogCount =
    typeof meta?.catalogCount === 'number' &&
    Number.isFinite(meta.catalogCount) &&
    meta.catalogCount >= 0
      ? Math.max(meta.catalogCount, catalogItems.length)
      : catalogItems.length;

  const rejectedLegacyIds =
    meta && Array.isArray(meta.rejectedLegacyIds)
      ? asStringArray(meta.rejectedLegacyIds)
      : (legacy?.rejectedLegacyIds ?? []);
  const unknownIds =
    meta && Array.isArray(meta.unknownIds)
      ? asStringArray(meta.unknownIds)
      : (legacy?.unknownIds ?? []);

  return {
    ...(domain ? { domain } : {}),
    ...(query ? { query } : {}),
    catalogCount,
    expandedItems,
    catalogItems,
    rejectedLegacyIds,
    unknownIds,
    fromLegacyOutput: !hasStructuredMeta,
  };
}
