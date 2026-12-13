/**
 * Section-level UTF-8 byte budgeting and deduplication for the three variable
 * DeepInquiry Sister context blocks:
 * - `## 统一只读检索补充视野` (`budgetUnifiedBundleMarkdown`)
 * - `## 本地材料双页标摘录` (`budgetPageEvidenceSnippets`)
 * - `## 外部多源考据线索` (`budgetWebEvidenceText`)
 */

import {
  MIN_MEANINGFUL_BODY_BYTES,
  SISTER_UNIFIED_BUNDLE_MAX_BYTES,
  SISTER_UNIFIED_CRAFT_ENTRY_MAX_BYTES,
  SISTER_UNIFIED_CRAFT_SHARE_BYTES,
  SISTER_UNIFIED_ENTRY_MAX_BYTES,
  SISTER_WEB_EVIDENCE_MAX_BYTES,
  SISTER_WEB_SOURCE_MAX_BYTES,
  WEB_GROUP_MIN_SOURCE_BYTES,
  WEB_GROUP_PRIORITY,
  allocateWebGroupTargets,
  appendOmissionFooter,
  classifyWebGroup,
  countUnseenWebGroupItems,
  dedupeByNormalizedUrl,
  hasOutsideFenceLine,
  normalizeFingerprint,
  normalizeHeadingTitle,
  splitMarkdownBlocksByLine,
  stripWebBoilerplateTail,
  truncateUtf8WithNotice,
  utf8ByteLength,
  type WebGroupKind,
} from './sisterPromptUtf8';

export * from './sisterPromptUtf8';

const UNIFIED_TOOL_HEADING_RE =
  /^###\s+(?:recall_story|read_chapters|inspect_world|inspect_plot|inspect_atlas|search_craft|query_world_tables|card_schema_read|wiki_search|web_search|wiki_read|web_fetch|parse_document|analyze_image)(?:\s*\(|\s*$)/i;
const WEB_TOP_GROUP_HEADING_RE =
  /^###\s+(?:本项目考据缓存池命中|真联网\s*Wiki|其余多源检索线索索引)/;
const WEB_URL_SOURCE_HEADING_RE = /^####\s+\[[^\]]+\]\(https?:\/\//i;
const H2_HEADING_RE = /^##\s+/;
const H3_HEADING_RE = /^###\s+/;
const H4_HEADING_RE = /^####\s+/;

function extractUnifiedEntryKeys(entry: string): {
  docId?: string;
  title?: string;
  fingerprint: string;
} {
  const firstLine = entry.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const docId = /\b(?:docId|doc_id|craftId|craft_id)\s*[:=]\s*([^\s\]|,;)）】。]+)/i
    .exec(entry.slice(0, 300))?.[1]
    ?.trim()
    .toLowerCase();
  const craftTitle = /^-\s+\*\*\[[^\]]+\]\s*([^*]+?)\*\*/.exec(firstLine)?.[1]?.trim();
  const headingTitle = /^#{1,6}\s+(.+?)\s*#*$/.exec(firstLine)?.[1]?.trim();
  const bracketTitle = /标题\s*=\s*([^\]|]+)/.exec(firstLine)?.[1]?.trim();
  const title = craftTitle
    ? craftTitle.toLowerCase()
    : headingTitle
      ? normalizeHeadingTitle(headingTitle)
      : bracketTitle?.toLowerCase();
  return {
    ...(docId ? { docId } : {}),
    ...(title ? { title } : {}),
    fingerprint: normalizeFingerprint(entry),
  };
}

function dedupeRepeatedSubheadings(entry: string, seen: Set<string>): string {
  if (!hasOutsideFenceLine(entry, (l) => H2_HEADING_RE.test(l))) return entry;
  const parts = splitMarkdownBlocksByLine(entry, (l) => H2_HEADING_RE.test(l));
  if (parts.length <= 1) return entry;
  const kept: string[] = [parts[0]!];
  for (let i = 1; i < parts.length; i += 1) {
    const block = parts[i]!;
    const firstLine = block.split(/\r?\n/, 1)[0]?.trim() ?? '';
    const normTitle = normalizeHeadingTitle(firstLine.replace(/^##\s+/, ''));
    const bodyFp = normalizeFingerprint(block.slice(firstLine.length));
    const key = `${normTitle}::${bodyFp}`;
    if (normTitle && bodyFp.length >= 24 && seen.has(key)) continue;
    if (normTitle && bodyFp.length >= 24) seen.add(key);
    kept.push(block);
  }
  return kept.join('\n');
}

function splitUnifiedEntries(body: string): string[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  const patterns: readonly [RegExp, RegExp][] = [
    [/^-\s+\*\*/m, /\n(?=-\s+\*\*)/],
    [/^####\s+/m, /\n(?=####\s+)/],
    [/^\[docId=/m, /\n(?=\[docId=)/],
    [/^#\s+/m, /\n(?=#\s+)/],
    [/^##\s+/m, /\n(?=##\s+)/],
  ];
  for (const [testRe, splitRe] of patterns) {
    if (testRe.test(trimmed))
      return trimmed
        .split(splitRe)
        .map((s) => s.trim())
        .filter(Boolean);
  }
  return trimmed
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean);
}

interface UnifiedSection {
  readonly header?: string;
  readonly isCraft: boolean;
  readonly body: string;
}

function splitUnifiedSections(rawMarkdown: string): UnifiedSection[] {
  const trimmed = rawMarkdown.trim();
  if (!trimmed) return [];
  const craftSignalRe = /\[craft:|这个题材靠什么驱动|黄金三章钩子/;
  if (!hasOutsideFenceLine(trimmed, (l) => UNIFIED_TOOL_HEADING_RE.test(l))) {
    return [{ isCraft: craftSignalRe.test(trimmed), body: trimmed }];
  }

  const sections: UnifiedSection[] = [];
  for (const clean of splitMarkdownBlocksByLine(trimmed, (l) => UNIFIED_TOOL_HEADING_RE.test(l))) {
    const nl = clean.indexOf('\n');
    const firstLine = (nl >= 0 ? clean.slice(0, nl) : clean).trim();
    if (UNIFIED_TOOL_HEADING_RE.test(firstLine)) {
      const body = nl >= 0 ? clean.slice(nl + 1).trim() : '';
      sections.push({ header: firstLine, isCraft: /^###\s+search_craft\b/i.test(firstLine), body });
    } else {
      sections.push({ isCraft: craftSignalRe.test(clean), body: clean });
    }
  }
  return sections;
}

function fitUnifiedSection(
  section: UnifiedSection,
  sectionMaxBytes: number,
  perEntryMaxBytes: number,
  dedup: { docIds: Set<string>; titles: Set<string>; fps: Set<string>; subs: Set<string> },
): { text: string; omitted: number; deduped: number; omittedChars: number } {
  const headerPrefix = section.header ? `${section.header}\n` : '';
  const headerBytes = utf8ByteLength(headerPrefix);
  if (sectionMaxBytes <= headerBytes + 64) {
    return { text: '', omitted: 1, deduped: 0, omittedChars: section.body.length };
  }

  const entries = splitUnifiedEntries(section.body);
  const kept: string[] = [];
  let usedBytes = headerBytes;
  let omitted = 0;
  let deduped = 0;
  let omittedChars = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const rawEntry = entries[i]!;
    const keys = extractUnifiedEntryKeys(rawEntry);
    if (
      (keys.docId && dedup.docIds.has(keys.docId)) ||
      (keys.title && dedup.titles.has(keys.title)) ||
      (keys.fingerprint.length >= 32 && dedup.fps.has(keys.fingerprint))
    ) {
      deduped += 1;
      omittedChars += rawEntry.length;
      continue;
    }

    const cleaned = section.isCraft ? dedupeRepeatedSubheadings(rawEntry, dedup.subs) : rawEntry;
    const sepBytes = kept.length > 0 ? 1 : 0;
    const remaining = sectionMaxBytes - usedBytes - sepBytes;
    if (remaining < MIN_MEANINGFUL_BODY_BYTES) {
      omitted += entries.length - i;
      for (let j = i; j < entries.length; j += 1) omittedChars += entries[j]!.length;
      break;
    }

    const trimmedEntry = truncateUtf8WithNotice(cleaned, Math.min(perEntryMaxBytes, remaining));
    if (!trimmedEntry) {
      omitted += 1;
      omittedChars += rawEntry.length;
      continue;
    }
    if (keys.docId) dedup.docIds.add(keys.docId);
    if (keys.title) dedup.titles.add(keys.title);
    if (keys.fingerprint.length >= 32) dedup.fps.add(keys.fingerprint);
    kept.push(trimmedEntry);
    usedBytes += sepBytes + utf8ByteLength(trimmedEntry);
  }

  return {
    text: kept.length > 0 ? `${headerPrefix}${kept.join('\n')}` : '',
    omitted,
    deduped,
    omittedChars,
  };
}

/**
 * Deduplicates (by docId / title / repeated boilerplate headings) and UTF-8 budgets
 * `## 统一只读检索补充视野`, prioritizing story canon over repeated craft guides.
 */
export function budgetUnifiedBundleMarkdown(
  rawMarkdown: string,
  maxBytes: number = SISTER_UNIFIED_BUNDLE_MAX_BYTES,
): string {
  const trimmed = rawMarkdown.trim();
  if (!trimmed || maxBytes <= 0) return '';

  const sections = splitUnifiedSections(trimmed);
  const nonCraft = sections.filter((s) => !s.isCraft);
  const ordered = [...nonCraft, ...sections.filter((s) => s.isCraft)];
  const hasNonCraft = nonCraft.length > 0;
  const dedup = {
    docIds: new Set<string>(),
    titles: new Set<string>(),
    fps: new Set<string>(),
    subs: new Set<string>(),
  };

  const contentLimit = Math.max(0, maxBytes - 96);
  const builtParts: string[] = [];
  let usedBytes = 0;
  let totalOmitted = 0;
  let totalDeduped = 0;
  let totalOmittedChars = 0;

  for (const section of ordered) {
    const sepBytes = builtParts.length > 0 ? 2 : 0;
    const remaining = contentLimit - usedBytes - sepBytes;
    if (remaining < MIN_MEANINGFUL_BODY_BYTES) {
      totalOmitted += 1;
      totalOmittedChars += section.body.length;
      continue;
    }
    const sectionCap =
      section.isCraft && hasNonCraft
        ? Math.min(
            remaining,
            Math.min(SISTER_UNIFIED_CRAFT_SHARE_BYTES, Math.floor(maxBytes * 0.55)),
          )
        : remaining;
    const entryCap = section.isCraft
      ? SISTER_UNIFIED_CRAFT_ENTRY_MAX_BYTES
      : SISTER_UNIFIED_ENTRY_MAX_BYTES;
    const res = fitUnifiedSection(section, sectionCap, entryCap, dedup);
    totalOmitted += res.omitted;
    totalDeduped += res.deduped;
    totalOmittedChars += res.omittedChars;
    if (res.text) {
      builtParts.push(res.text);
      usedBytes += sepBytes + utf8ByteLength(res.text);
    }
  }

  const output = builtParts.join('\n\n');
  if (totalOmitted > 0 || totalDeduped > 0) {
    const notes: string[] = [];
    if (totalDeduped > 0) notes.push(`去重 ${totalDeduped} 条`);
    if (totalOmitted > 0) notes.push(`省略余下 ${totalOmitted} 条`);
    return appendOmissionFooter(
      output,
      `…[已按预算${notes.join('、')}检索条目（约 ${totalOmittedChars} 字符）]`,
      maxBytes,
    );
  }
  return utf8ByteLength(output) <= maxBytes ? output : truncateUtf8WithNotice(output, maxBytes);
}

interface BudgetedWebGroupResult {
  readonly text: string;
  readonly omitted: number;
  readonly omittedChars: number;
  readonly truncated: boolean;
  readonly keptUrls: readonly string[];
}

function budgetWebBulletLines(
  groupBody: string,
  budgetBytes: number,
  blockedUrls: ReadonlySet<string>,
): BudgetedWebGroupResult {
  const raw = groupBody.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const lines = dedupeByNormalizedUrl(raw, (l) => l, blockedUrls);
  const kept: string[] = [];
  const keptUrls: string[] = [];
  let [used, omitted, omittedChars] = [0, 0, 0];
  let truncated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const { item: line, normUrl } = lines[i]!;
    const sep = kept.length > 0 ? 1 : 0;
    const remaining = budgetBytes - used - sep;
    const lineBytes = utf8ByteLength(line);
    const fit =
      remaining >= lineBytes
        ? line
        : kept.length === 0 && remaining >= MIN_MEANINGFUL_BODY_BYTES
          ? truncateUtf8WithNotice(line, remaining)
          : '';
    if (!fit) {
      omitted += lines.length - i;
      for (let j = i; j < lines.length; j += 1) omittedChars += lines[j]!.item.length;
      break;
    }
    if (fit !== line) truncated = true;
    if (normUrl) keptUrls.push(normUrl);
    kept.push(fit);
    used += sep + utf8ByteLength(fit);
  }
  return { text: kept.join('\n'), omitted, omittedChars, truncated, keptUrls };
}

function budgetWebGroupBody(
  groupBody: string,
  budgetBytes: number,
  blockedUrls: ReadonlySet<string>,
): BudgetedWebGroupResult {
  if (budgetBytes < MIN_MEANINGFUL_BODY_BYTES) {
    const omitted = countUnseenWebGroupItems(
      groupBody,
      blockedUrls,
      WEB_URL_SOURCE_HEADING_RE,
      H4_HEADING_RE,
    );
    return { text: '', omitted, omittedChars: groupBody.length, truncated: true, keptUrls: [] };
  }
  const hasUrlSources = hasOutsideFenceLine(groupBody, (l) => WEB_URL_SOURCE_HEADING_RE.test(l));
  const hasPlainH4 = !hasUrlSources && hasOutsideFenceLine(groupBody, (l) => H4_HEADING_RE.test(l));
  if (hasUrlSources || hasPlainH4) {
    const boundaryRe = hasUrlSources ? WEB_URL_SOURCE_HEADING_RE : H4_HEADING_RE;
    const parsed = splitMarkdownBlocksByLine(groupBody, (l) => boundaryRe.test(l)).map((src) => {
      const nl = src.indexOf('\n');
      return {
        header: nl >= 0 ? src.slice(0, nl).trim() : src,
        rawBody: nl >= 0 ? src.slice(nl + 1) : '',
        len: src.length,
      };
    });
    const uniqueChunks = dedupeByNormalizedUrl(parsed, (p) => p.header, blockedUrls);
    if (uniqueChunks.length === 0) {
      return { text: '', omitted: 0, omittedChars: 0, truncated: false, keptUrls: [] };
    }
    const fairShareCap = Math.min(
      SISTER_WEB_SOURCE_MAX_BYTES,
      Math.max(
        WEB_GROUP_MIN_SOURCE_BYTES,
        Math.floor(budgetBytes / Math.min(uniqueChunks.length, 6)),
      ),
    );
    const kept: string[] = [];
    const keptUrls: string[] = [];
    let [used, omitted, omittedChars] = [0, 0, 0];
    let truncated = false;
    for (let i = 0; i < uniqueChunks.length; i += 1) {
      const { item, normUrl } = uniqueChunks[i]!;
      const sep = kept.length > 0 ? 2 : 0;
      const remaining = budgetBytes - used - sep;
      const headerBytes = utf8ByteLength(`${item.header}\n`);
      if (remaining < headerBytes + MIN_MEANINGFUL_BODY_BYTES) {
        omitted += uniqueChunks.length - i;
        for (let j = i; j < uniqueChunks.length; j += 1) omittedChars += uniqueChunks[j]!.item.len;
        break;
      }
      const remCount = uniqueChunks.length - i;
      const dynCap =
        remCount <= 6
          ? Math.min(
              SISTER_WEB_SOURCE_MAX_BYTES,
              Math.max(WEB_GROUP_MIN_SOURCE_BYTES, Math.floor(remaining / remCount)),
            )
          : fairShareCap;
      const cap = Math.min(SISTER_WEB_SOURCE_MAX_BYTES, dynCap, remaining);
      const cleanedBody = stripWebBoilerplateTail(item.rawBody);
      const bodyLimit = Math.max(0, cap - headerBytes);
      if (utf8ByteLength(cleanedBody) > bodyLimit) truncated = true;
      const body = truncateUtf8WithNotice(cleanedBody, bodyLimit);
      const formatted = body ? `${item.header}\n${body}` : item.header;
      if (normUrl) keptUrls.push(normUrl);
      kept.push(formatted);
      used += sep + utf8ByteLength(formatted);
    }
    return { text: kept.join('\n\n'), omitted, omittedChars, truncated, keptUrls };
  }
  if (/^-\s+/m.test(groupBody)) return budgetWebBulletLines(groupBody, budgetBytes, blockedUrls);

  const cleaned = stripWebBoilerplateTail(groupBody);
  const cap = Math.min(SISTER_WEB_SOURCE_MAX_BYTES, budgetBytes);
  return {
    text: truncateUtf8WithNotice(cleaned, cap),
    omitted: 0,
    omittedChars: 0,
    truncated: utf8ByteLength(cleaned) > cap,
    keptUrls: [],
  };
}

/**
 * Budgets `## 外部多源考据线索` with per-group quota protection (live deep-read >= ~58%,
 * index reserve <= 2.4 KB, cache <= ~34% when live deep-reads exist, priority surplus reflow)
 * and dynamic per-source caps inside the total UTF-8 ceiling.
 */
export function budgetWebEvidenceText(
  rawWebText: string,
  maxBytes: number = SISTER_WEB_EVIDENCE_MAX_BYTES,
): string {
  const trimmed = rawWebText.trim();
  if (!trimmed || maxBytes <= 0) return '';
  const hasKnownGroups = hasOutsideFenceLine(trimmed, (l) => WEB_TOP_GROUP_HEADING_RE.test(l));
  const hasAnyH4 = hasOutsideFenceLine(trimmed, (l) => H4_HEADING_RE.test(l));
  const hasAnyH3 = hasOutsideFenceLine(trimmed, (l) => H3_HEADING_RE.test(l));
  if (!hasKnownGroups && !hasAnyH3 && !hasAnyH4) {
    return truncateUtf8WithNotice(stripWebBoilerplateTail(trimmed), maxBytes);
  }
  const groupHeadingRe = hasKnownGroups
    ? WEB_TOP_GROUP_HEADING_RE
    : !hasAnyH4 && hasAnyH3
      ? H3_HEADING_RE
      : null;
  const rawChunks = groupHeadingRe
    ? splitMarkdownBlocksByLine(trimmed, (l) => groupHeadingRe.test(l))
    : [trimmed];
  const groups = rawChunks
    .map((cleanGroup, index) => {
      const nl = cleanGroup.indexOf('\n');
      const firstLine = (nl >= 0 ? cleanGroup.slice(0, nl) : cleanGroup).trim();
      const isHeader = Boolean(groupHeadingRe?.test(firstLine));
      const header = isHeader ? firstLine : '';
      const headerPrefix = header ? `${header}\n` : '';
      return {
        index,
        kind: isHeader ? classifyWebGroup(header) : ('other' as WebGroupKind),
        headerPrefix,
        headerBytes: utf8ByteLength(headerPrefix),
        body: isHeader ? (nl >= 0 ? cleanGroup.slice(nl + 1).trim() : '') : cleanGroup,
      };
    })
    .filter((g) => g.body.length > 0);
  if (groups.length === 0) return '';

  const poolBytes = Math.max(0, Math.max(0, maxBytes - 96) - Math.max(0, (groups.length - 1) * 2));
  const targets = allocateWebGroupTargets(groups, poolBytes);
  const priorityOrder = groups
    .map((_, idx) => idx)
    .sort(
      (a, b) => WEB_GROUP_PRIORITY[groups[a]!.kind] - WEB_GROUP_PRIORITY[groups[b]!.kind] || a - b,
    );

  const results: Array<BudgetedWebGroupResult | undefined> = new Array(groups.length);
  const usedBytes: number[] = new Array(groups.length).fill(0);
  const pass1Seen = new Set<string>();
  for (const idx of priorityOrder) {
    const g = groups[idx]!;
    const res = budgetWebGroupBody(g.body, Math.max(0, targets[idx]! - g.headerBytes), pass1Seen);
    results[idx] = res;
    usedBytes[idx] = res.text ? g.headerBytes + utf8ByteLength(res.text) : 0;
    for (const u of res.keptUrls) pass1Seen.add(u);
  }

  let surplus = poolBytes - usedBytes.reduce((sum, n) => sum + n, 0);
  for (const idx of priorityOrder) {
    if (surplus < MIN_MEANINGFUL_BODY_BYTES) break;
    const prev = results[idx]!;
    if (prev.omitted === 0 && !prev.truncated) continue;
    const g = groups[idx]!;
    const otherUrls = new Set(results.flatMap((r, j) => (j === idx ? [] : (r?.keptUrls ?? []))));
    const next = budgetWebGroupBody(
      g.body,
      Math.max(0, usedBytes[idx]! + surplus - g.headerBytes),
      otherUrls,
    );
    const nextUsed = next.text ? g.headerBytes + utf8ByteLength(next.text) : 0;
    if (nextUsed - usedBytes[idx]! <= surplus) {
      surplus -= nextUsed - usedBytes[idx]!;
      results[idx] = next;
      usedBytes[idx] = nextUsed;
    }
  }

  const builtGroups: string[] = [];
  let [omittedSources, omittedChars] = [0, 0];
  for (let i = 0; i < groups.length; i += 1) {
    const res = results[i]!;
    omittedSources += res.omitted;
    omittedChars += res.omittedChars;
    if (res.text) builtGroups.push(`${groups[i]!.headerPrefix}${res.text}`);
  }
  const output = builtGroups.join('\n\n');
  if (omittedSources > 0) {
    return appendOmissionFooter(
      output,
      `…[已按预算省略余下 ${omittedSources} 个外部考据来源（共 ${omittedChars} 字符）]`,
      maxBytes,
    );
  }
  return utf8ByteLength(output) <= maxBytes ? output : truncateUtf8WithNotice(output, maxBytes);
}
