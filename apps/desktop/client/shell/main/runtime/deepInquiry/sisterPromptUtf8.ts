/**
 * Low-level UTF-8 byte-safe truncation, boilerplate stripping, and water-filling
 * budget allocation primitives for DeepInquiry Sister prompts.
 */

export const SISTER_USER_PROMPT_MAX_BYTES = 120_000;
export const SISTER_DYNAMIC_TAIL_RESERVE_BYTES = 16_000;
export const SISTER_UNIFIED_BUNDLE_MAX_BYTES = 26_000;
export const SISTER_UNIFIED_ENTRY_MAX_BYTES = 3_600;
export const SISTER_UNIFIED_CRAFT_ENTRY_MAX_BYTES = 2_800;
export const SISTER_UNIFIED_CRAFT_SHARE_BYTES = 14_000;
export const SISTER_PAGE_EVIDENCE_MAX_BYTES = 26_000;
export const SISTER_PAGE_SNIPPET_MAX_BYTES = 4_500;
export const SISTER_WEB_EVIDENCE_MAX_BYTES = 34_000;
export const SISTER_WEB_SOURCE_MAX_BYTES = 6_500;

export const MIN_MEANINGFUL_BODY_BYTES = 160;

const WEB_BOILERPLATE_HEADING_RE =
  /^(外部链接|外部連結|参见|參見|另见|另見|参考文献|參考文獻|参考资料|參考資料|注释与参考|注釋與參考|延伸阅读|延伸閱讀|相关条目|相關條目|相关链接|相關連結|导航菜单|導航菜單|脚注|腳註|external\s+links?|see\s+also|references|further\s+reading|bibliography|notes\s+and\s+references|navigation\s+menu|footnotes|categories)$/i;

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function adjustSurrogateBoundary(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  return isLowSurrogate(text.charCodeAt(index)) ? index - 1 : index;
}

/**
 * Slices `text` to the longest valid Unicode scalar prefix whose UTF-8 encoding
 * fits within `maxBytes` bytes. Never splits surrogate pairs or emits U+FFFD.
 */
export function sliceUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = adjustSurrogateBoundary(text, Math.ceil((lo + hi) / 2));
    if (mid <= lo) {
      const step =
        lo + 1 < text.length && isLowSurrogate(text.charCodeAt(lo + 1)) ? lo + 2 : lo + 1;
      if (step <= hi && utf8ByteLength(text.slice(0, step)) <= maxBytes) {
        lo = step;
      }
      break;
    }
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  let end = adjustSurrogateBoundary(text, lo);
  while (end > 0 && utf8ByteLength(text.slice(0, end)) > maxBytes) {
    end = adjustSurrogateBoundary(text, end - 1);
  }

  if (end > 120) {
    const snapFloor = Math.floor(end * 0.8);
    const lastNewline = text.lastIndexOf('\n', end);
    if (lastNewline >= snapFloor) {
      end = lastNewline;
    }
  }
  return text.slice(0, end);
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes on a safe character boundary
 * and appends a concise omission notice when truncated.
 */
export function truncateUtf8WithNotice(
  text: string,
  maxBytes: number,
  buildNotice: (omittedChars: number) => string = (n) => `\n…[已按预算省略余下 ${n} 字符]`,
): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;

  const worstNoticeBytes = utf8ByteLength(buildNotice(text.length));
  if (maxBytes <= worstNoticeBytes) {
    return sliceUtf8Safe(text, maxBytes).trimEnd();
  }

  const head = sliceUtf8Safe(text, maxBytes - worstNoticeBytes).trimEnd();
  const omittedChars = Math.max(1, text.length - head.length);
  const notice = buildNotice(omittedChars);
  const combined = head ? `${head}${notice}` : notice.trimStart();
  return utf8ByteLength(combined) <= maxBytes ? combined : sliceUtf8Safe(combined, maxBytes);
}

export function normalizeHeadingTitle(rawTitle: string): string {
  return rawTitle
    .replace(/\[(?:编辑|編輯|edit)\]/gi, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~#:：·\-—–()（）【】[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function normalizeFingerprint(text: string): string {
  return text.replace(/\s+/g, '').slice(0, 160).toLowerCase();
}

/**
 * Strips trailing Wiki/web boilerplate sections (`## 外部链接`, `## External Links`,
 * `## 参见`, `## References`, etc.) while respecting fenced code blocks.
 */
export function stripWebBoilerplateTail(markdown: string): string {
  if (!markdown.trim()) return markdown;
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let inFence = false;
  let skippingLevel: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      if (skippingLevel === null) kept.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
      if (headingMatch) {
        const level = headingMatch[1]!.length;
        const normalized = normalizeHeadingTitle(headingMatch[2]!);
        const isBoilerplate = WEB_BOILERPLATE_HEADING_RE.test(normalized);
        if (skippingLevel !== null) {
          if (level <= skippingLevel && !isBoilerplate) {
            skippingLevel = null;
          } else {
            continue;
          }
        }
        if (isBoilerplate) {
          skippingLevel = level;
          continue;
        }
      }
    }

    if (skippingLevel === null) kept.push(line);
  }

  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Water-filling proportional byte allocation across the three variable context blocks
 * when core stable sections leave less than the sum of default block caps.
 */
export function allocateVariableSectionBudgets(
  desiredBytes: readonly [number, number, number],
  totalAvailableBytes: number,
): [number, number, number] {
  const safeTotal = Math.max(0, Math.floor(totalAvailableBytes));
  const sumDesired = desiredBytes[0] + desiredBytes[1] + desiredBytes[2];
  if (sumDesired <= safeTotal) return [desiredBytes[0], desiredBytes[1], desiredBytes[2]];
  if (safeTotal === 0 || sumDesired === 0) return [0, 0, 0];

  const out: [number, number, number] = [0, 0, 0];
  let remaining = safeTotal;
  const active = [0, 1, 2].filter((idx) => desiredBytes[idx]! > 0);
  while (active.length > 0 && remaining > 0) {
    const activeSum = active.reduce((acc, idx) => acc + desiredBytes[idx]!, 0);
    if (activeSum <= 0) break;
    let progressed = false;
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const idx = active[i]!;
      const share = Math.floor((remaining * desiredBytes[idx]!) / activeSum);
      if (share >= desiredBytes[idx]!) {
        out[idx] = desiredBytes[idx]!;
        remaining -= desiredBytes[idx]!;
        active.splice(i, 1);
        progressed = true;
      }
    }
    if (!progressed) {
      for (const idx of active) {
        out[idx] = Math.floor((remaining * desiredBytes[idx]!) / activeSum);
      }
      break;
    }
  }
  return out;
}

export function appendOmissionFooter(output: string, footer: string, maxBytes: number): string {
  const candidate = output ? `${output}\n\n${footer}` : footer;
  const fitted =
    utf8ByteLength(candidate) <= maxBytes ? candidate : truncateUtf8WithNotice(output, maxBytes);
  return utf8ByteLength(fitted) <= maxBytes ? fitted : truncateUtf8WithNotice(fitted, maxBytes);
}

/**
 * Returns true when at least one line outside fenced code blocks satisfies `predicate`.
 */
export function hasOutsideFenceLine(text: string, predicate: (line: string) => boolean): boolean {
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^(`{3,}|~{3,})/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && predicate(line)) return true;
  }
  return false;
}

/**
 * Splits markdown into blocks starting at lines outside fenced code blocks matching `isBoundary`.
 */
export function splitMarkdownBlocksByLine(
  text: string,
  isBoundary: (line: string) => boolean,
): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    const isFence = /^(`{3,}|~{3,})/.test(line.trim());
    if (!inFence && !isFence && isBoundary(line) && current.length > 0) {
      const flushed = current.join('\n').trim();
      if (flushed) blocks.push(flushed);
      current = [line];
    } else {
      current.push(line);
    }
    if (isFence) inFence = !inFence;
  }
  const tail = current.join('\n').trim();
  if (tail) blocks.push(tail);
  return blocks;
}

function splitPageSnippetAnchorHeader(snippet: string): {
  anchorHeader: string;
  body: string;
  dedupKey: string;
} {
  const lines = snippet.trim().split(/\r?\n/);
  const headerLines: string[] = [];
  let idx = 0;
  while (idx < lines.length && idx < 2) {
    const line = lines[idx]!.trim();
    if (/^\[docId=/.test(line) || /^\[物理\s*p\./.test(line)) {
      headerLines.push(lines[idx]!);
      idx += 1;
    } else {
      break;
    }
  }
  const anchorHeader = headerLines.join('\n');
  const body = lines.slice(idx).join('\n').trim();
  const docMatch = /\[docId=([^\]|]+)/.exec(anchorHeader);
  const pageMatch = /物理\s*p\.(\d+)/.exec(anchorHeader);
  const assetMatch = /资产=([^\]]+)/.exec(anchorHeader);
  const dedupKey =
    docMatch && pageMatch
      ? `${docMatch[1]!.trim().toLowerCase()}::p${pageMatch[1]}::${assetMatch?.[1]?.trim() ?? 'text'}::${normalizeFingerprint(body).slice(0, 48)}`
      : normalizeFingerprint(snippet);
  return { anchorHeader, body, dedupKey };
}

/**
 * Budgets `## 本地材料双页标摘录` in priority order, deduplicating repeated page hits
 * and strictly preserving `[docId=...]` + `[物理 p.X / 印刷 p.Y]` citation anchors.
 */
export function budgetPageEvidenceSnippets(
  snippets: readonly string[],
  maxBytes: number = SISTER_PAGE_EVIDENCE_MAX_BYTES,
): string {
  if (snippets.length === 0 || maxBytes <= 0) return '';

  const seenKeys = new Set<string>();
  const contentLimit = Math.max(0, maxBytes - 96);
  const kept: string[] = [];
  let usedBytes = 0;
  let omittedCount = 0;
  let omittedChars = 0;

  for (let i = 0; i < snippets.length; i += 1) {
    const raw = snippets[i]?.trim() ?? '';
    if (!raw) continue;
    const { anchorHeader, body, dedupKey } = splitPageSnippetAnchorHeader(raw);
    if (dedupKey && seenKeys.has(dedupKey)) continue;

    const sepBytes = kept.length > 0 ? 2 : 0;
    const remaining = contentLimit - usedBytes - sepBytes;
    const headerBytes = anchorHeader ? utf8ByteLength(`${anchorHeader}\n`) : 0;
    if (remaining < headerBytes + MIN_MEANINGFUL_BODY_BYTES) {
      omittedCount += snippets.length - i;
      for (let j = i; j < snippets.length; j += 1) omittedChars += snippets[j]?.length ?? 0;
      break;
    }

    const snippetCap = Math.min(SISTER_PAGE_SNIPPET_MAX_BYTES, remaining);
    const formatted =
      utf8ByteLength(raw) <= snippetCap
        ? raw
        : anchorHeader
          ? `${anchorHeader}\n${truncateUtf8WithNotice(body, Math.max(0, snippetCap - headerBytes))}`.trimEnd()
          : truncateUtf8WithNotice(raw, snippetCap);

    if (dedupKey) seenKeys.add(dedupKey);
    kept.push(formatted);
    usedBytes += sepBytes + utf8ByteLength(formatted);
  }

  const output = kept.join('\n\n');
  return omittedCount > 0
    ? appendOmissionFooter(
        output,
        `…[已按预算省略余下 ${omittedCount} 条低优先级本地材料摘录（共 ${omittedChars} 字符）]`,
        maxBytes,
      )
    : utf8ByteLength(output) <= maxBytes
      ? output
      : truncateUtf8WithNotice(output, maxBytes);
}

/**
 * Budgets dynamic multi-round tool transcripts while prioritizing the newest rounds
 * so multi-turn Sister prompts stay within the 120 KB ceiling without altering `stablePrefix`.
 */
export function budgetRoundTranscriptParts(parts: readonly string[], maxBytes: number): string {
  if (parts.length === 0 || maxBytes <= 0) return '';
  const full = parts.join('\n\n');
  if (utf8ByteLength(full) <= maxBytes) return full;

  const contentLimit = Math.max(0, maxBytes - 96);
  const keptNewest: string[] = [];
  let usedBytes = 0;
  let omittedCount = 0;
  let omittedChars = 0;

  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i]!.trim();
    if (!part) continue;
    const sepBytes = keptNewest.length > 0 ? 2 : 0;
    const remaining = contentLimit - usedBytes - sepBytes;
    if (remaining < MIN_MEANINGFUL_BODY_BYTES) {
      omittedCount += i + 1;
      for (let j = 0; j <= i; j += 1) omittedChars += parts[j]?.length ?? 0;
      break;
    }
    const fitted =
      utf8ByteLength(part) <= remaining ? part : truncateUtf8WithNotice(part, remaining);
    keptNewest.unshift(fitted);
    usedBytes += sepBytes + utf8ByteLength(fitted);
  }

  const body = keptNewest.join('\n\n');
  if (omittedCount > 0) {
    const prefix = `…[已按预算省略前序 ${omittedCount} 轮较早实证记录（约 ${omittedChars} 字符）]`;
    const candidate = body ? `${prefix}\n\n${body}` : prefix;
    return utf8ByteLength(candidate) <= maxBytes
      ? candidate
      : truncateUtf8WithNotice(body, maxBytes);
  }
  return utf8ByteLength(body) <= maxBytes ? body : truncateUtf8WithNotice(body, maxBytes);
}

export type WebGroupKind = 'cache' | 'live' | 'index' | 'other';

export const WEB_GROUP_PRIORITY: Record<WebGroupKind, number> = {
  live: 0,
  cache: 1,
  index: 2,
  other: 3,
};
export const WEB_GROUP_MIN_SOURCE_BYTES = 1_200;
export const WEB_INDEX_RESERVE_MAX_BYTES = 2_400;

export function classifyWebGroup(header: string): WebGroupKind {
  if (/^###\s+本项目考据缓存池命中/.test(header)) return 'cache';
  if (/^###\s+真联网\s*Wiki/.test(header)) return 'live';
  if (/^###\s+其余多源检索线索索引/.test(header)) return 'index';
  return 'other';
}

export function extractNormalizedUrl(line: string): string | undefined {
  const rawUrl =
    /\]\((https?:\/\/[^)\s]+)\)/i.exec(line)?.[1] ?? /https?:\/\/[^\s)>"']+/.exec(line)?.[0];
  return rawUrl
    ? rawUrl
        .replace(/[#?].*$/, '')
        .replace(/\/+$/, '')
        .toLowerCase()
    : undefined;
}

export function dedupeByNormalizedUrl<T>(
  items: readonly T[],
  getHeader: (item: T) => string,
  blockedUrls: ReadonlySet<string>,
): Array<{ item: T; normUrl?: string }> {
  const seen = new Set<string>(blockedUrls);
  const out: Array<{ item: T; normUrl?: string }> = [];
  for (const item of items) {
    const normUrl = extractNormalizedUrl(getHeader(item));
    if (normUrl && seen.has(normUrl)) continue;
    if (normUrl) seen.add(normUrl);
    out.push({ item, ...(normUrl ? { normUrl } : {}) });
  }
  return out;
}

export function countUnseenWebGroupItems(
  groupBody: string,
  blockedUrls: ReadonlySet<string>,
  urlHeadingRe: RegExp,
  h4HeadingRe: RegExp,
): number {
  const hasUrlSources = hasOutsideFenceLine(groupBody, (l) => urlHeadingRe.test(l));
  const hasPlainH4 = !hasUrlSources && hasOutsideFenceLine(groupBody, (l) => h4HeadingRe.test(l));
  if (hasUrlSources || hasPlainH4) {
    const boundaryRe = hasUrlSources ? urlHeadingRe : h4HeadingRe;
    const chunks = splitMarkdownBlocksByLine(groupBody, (l) => boundaryRe.test(l));
    return dedupeByNormalizedUrl(
      chunks,
      (c) => {
        const nl = c.indexOf('\n');
        return nl >= 0 ? c.slice(0, nl) : c;
      },
      blockedUrls,
    ).length;
  }
  if (/^-\s+/m.test(groupBody)) {
    const lines = groupBody.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return dedupeByNormalizedUrl(lines, (l) => l, blockedUrls).length;
  }
  return groupBody.trim() ? 1 : 0;
}

export function allocateWebGroupTargets(
  groups: ReadonlyArray<{ kind: WebGroupKind }>,
  poolBytes: number,
): number[] {
  if (groups.length === 0) return [];
  if (groups.length === 1) return [poolBytes];

  const counts: Record<WebGroupKind, number> = { cache: 0, live: 0, index: 0, other: 0 };
  for (const g of groups) counts[g.kind] += 1;

  const indexPool =
    counts.index > 0
      ? Math.min(
          WEB_INDEX_RESERVE_MAX_BYTES,
          Math.floor(poolBytes * (counts.live > 0 ? 0.1 : 0.12)),
        )
      : 0;
  const bodyPool = Math.max(0, poolBytes - indexPool);
  let livePool = 0;
  let cachePool = 0;
  let otherPool = 0;
  if (counts.live > 0 && counts.cache > 0) {
    cachePool = Math.floor(poolBytes * 0.34);
    livePool = Math.max(0, bodyPool - cachePool);
  } else if (counts.live > 0) {
    livePool = bodyPool;
  } else if (counts.cache > 0) {
    cachePool = bodyPool;
  } else {
    otherPool = bodyPool;
  }
  if (counts.other > 0 && (counts.live > 0 || counts.cache > 0)) {
    otherPool = Math.floor(bodyPool * 0.15);
    if (livePool >= otherPool) livePool -= otherPool;
    else if (cachePool >= otherPool) cachePool -= otherPool;
  }
  const poolByKind: Record<WebGroupKind, number> = {
    live: livePool,
    cache: cachePool,
    index: indexPool,
    other: otherPool,
  };
  return groups.map((g) => Math.floor(poolByKind[g.kind] / Math.max(1, counts[g.kind])));
}
