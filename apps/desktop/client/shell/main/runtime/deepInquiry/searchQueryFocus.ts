/**
 * Pure query-purification, core-entity anchor extraction, and relevance gating
 * helpers for DeepInquiry web/Wiki search and project research cache recall.
 *
 * Kept dependency-free so both `searchAcquireTools.ts` and `researchCachePool.ts`
 * can reuse it without introducing any main-process import cycles.
 */

export const FOCUSED_QUERY_MAX_CHARS = 64;

const PROHIBITIVE_CLAUSE_RE = /(?:严禁|禁止|不要|切勿|避免|无需|不必|不得|请勿)[^。；;！!\n]*/g;

const META_DIRECTIVE_CLAUSE_RE =
  /(?:请)?(?:梳理并|整理并|汇总并)?输出[^，,。；;！!\n]*(?:对照表|清单|报告|表格|矩阵|大纲|总结|分析|框架|列表)|(?:面向|用于|符合|遵守|严守)?(?:公开连载|合规红线|防踩雷|审核红线|写作红线|连载合规|格式要求|字数要求|只读取证|强制要求)[^，,。；;！!\n]*/g;

const LEADING_FRAME_PREFIX_RE = /^(?:针对|围绕|关于|基于|结合|就|对|请|需要|必须)\s*/;

const META_LATIN_TOKEN_SET = new Set(
  'or and not vs the of in on to for with from by as at is are be an it this that mod wiki public_serialized private_draft all_ages adult_only canon fanon tbd todo etc url pdf json html http https api faq id ids'.split(
    ' ',
  ),
);

const INTERNAL_CODE_RE =
  /^(?:[svptce]\d+(?:[./_-][svptce]?\d+)*|(?:adr|cr|ep|ch|vol|act|sc|fig|tbl)-\d{1,3})$/i;

const INTERNAL_CODE_CLAUSE_RE =
  /(?:并?结合)?(?:本书|本作|本项目)[^，,。；;！!\n]{0,16}(?:内部编号|内部代号|自造词|伏笔对照)[^，,。；;！!\n]*|(?:内部编号|内部代号|自造词)\s*[：:]?\s*[A-Za-z0-9_-]+(?:\s*(?:与|和|、|,|\/)\s*[A-Za-z0-9_-]+)*/g;

const CJK_META_STOPWORDS =
  '公开连载 合规红线 对照表 深度考据 多源考据 考据 梳理 分析 研究 拆解 核验 核查 确认 对比 对照 整理 总结 解释 说明 列出 评估 设计 规划 输出 写作 连载 规范 红线 要求 针对 围绕 关于 结合 基于 以及 相关 核心 主要 具体 详细 全面 重点 关键 如何 怎么 什么 哪些 是否 为什么 设定是什么 是什么 资料 信息 情况 问题 内容 部分 方面 缓存 已有 重复 抓取 严禁 禁止 不要 切勿 避免 无需 不必 不得 本项目 本书 本作 内部 模板'.split(
    ' ',
  );

const CJK_STOPWORD_SET = new Set(CJK_META_STOPWORDS);

const GENERIC_CJK_SUBTOKEN_STOPWORDS = new Set(
  '世界观 背景设定 时间线 组织架构 架构 机制 原理 结构 体系 系统 模式 分支 路线 格局 脉络 历史 概述 简介 攻略 百科 任务 阶段 政策树 利益链 设定 背景 调度 索引 性质 措施 装甲 参数 起源 演变 影响 发展 关系 特点 作用 过程 方式 方法'.split(
    ' ',
  ),
);

const HARD_NOISE_HOST_RE =
  /(?:^|\.)(?:lisanail\.vn|bingquiz\.org|nerochain\.io|nero\.com|softonic\.com|uptodown\.com|apkpure\.com)$/i;

const MAPS_URL_RE = /(?:^https?:\/\/(?:www\.)?google\.[^/]+\/maps\b|^https?:\/\/maps\.google\.)/i;
const UNRELATED_WIKI_BOILERPLATE_PATH_RE = /\/(?:模块|module|template|模板|category|分类):/i;
const DEDICATED_WIKI_HOST_RE =
  /(?:miraheze\.org|fandom\.com|paradoxwikis\.com|wiki\.gg|wikipedia\.org|moegirl\.org\.cn|huijiwiki\.com)/i;
const MULTI_GAME_BILIGAME_PATH_RE = /^https?:\/\/wiki\.biligame\.com\/([a-z0-9_-]+)/i;

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
function decodeUrlSafe(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}
export function extractHostLower(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function stripMetaInstructions(raw: string): string {
  return collapseSpaces(
    raw
      .replace(PROHIBITIVE_CLAUSE_RE, ' ')
      .replace(META_DIRECTIVE_CLAUSE_RE, ' ')
      .replace(INTERNAL_CODE_CLAUSE_RE, ' ')
      .replace(/\b(?:public_serialized|private_draft|all_ages|adult_only)\b/gi, ' ')
      .replace(/\b(?:Canon|Fanon)(?:\s*[/／]\s*(?:Canon|Fanon))*\b/gi, ' ')
      .replace(/\b[SVPTCE]\d+(?:\s*[/／]\s*[SVPTCE]?\d+)+\b/gi, ' ')
      .replace(/\b(?:OR|AND|NOT)\b/g, ' ')
      .replace(LEADING_FRAME_PREFIX_RE, ''),
  );
}

function isMeaningfulLatinPhrase(raw: string): boolean {
  const cleaned = collapseSpaces(raw.replace(/^['"`(（[【]+|['"`）)\]]+$/g, ''));
  if (cleaned.length < 3 || cleaned.length > 48) return false;
  if (INTERNAL_CODE_RE.test(cleaned)) return false;
  if (META_LATIN_TOKEN_SET.has(cleaned.toLowerCase())) return false;
  return /[a-z]/i.test(cleaned) && !/^\d+$/.test(cleaned);
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = collapseSpaces(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function extractGuillemetTitles(text: string): string[] {
  const titles: string[] = [];
  for (const match of text.matchAll(/《([^《》]{2,32})》/g)) {
    const inner = collapseSpaces(match[1] ?? '');
    if (inner.length >= 2) titles.push(inner);
  }
  return dedupeStrings(titles);
}

function extractEnglishProperEntities(text: string): string[] {
  const entities: string[] = [];

  for (const match of text.matchAll(/[（(「"“'‘]([^（）()」"”'’]{2,64})[）)」"”'’]/g)) {
    for (const part of (match[1] ?? '').split(/[/／,，、;；|]+/)) {
      const latinRuns = part.match(/[A-Za-z][A-Za-z0-9'&-]*(?:\s+[A-Za-z0-9'&-]+)*/g) ?? [];
      for (const run of latinRuns) {
        if (isMeaningfulLatinPhrase(run)) entities.push(run);
      }
    }
  }

  const multiWordRe =
    /\b[A-Z][A-Za-z0-9'-]+(?:\s+(?:(?:of|the|and|for|in|on|to)\s+)?[A-Z][A-Za-z0-9'-]+){1,4}\b/g;
  for (const match of text.matchAll(multiWordRe)) {
    if (isMeaningfulLatinPhrase(match[0])) entities.push(match[0]);
  }

  for (const match of text.matchAll(
    /(?<![A-Za-z0-9-])(?:[A-Za-z]{2,5}-\d{1,3}(?:-[A-Za-z0-9]+)?|[A-Z]{3,6}\d*|[A-Z][a-z]{2,18}|[A-Z]{2,4}\d+)(?![A-Za-z0-9-])/g,
  )) {
    if (isMeaningfulLatinPhrase(match[0])) entities.push(match[0]);
  }

  const unique = dedupeStrings(entities);
  return unique.filter((cand) => {
    if (cand.includes(' ')) return true;
    const escaped = cand.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wordRe = new RegExp(`\\b${escaped}\\b`, 'i');
    return !unique.some(
      (other) => other.length > cand.length && other.includes(' ') && wordRe.test(other),
    );
  });
}

function extractCjkTopicPhrases(text: string): string[] {
  const rawSegments = text.replace(/《[^《》]+》/g, ' ').match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const cleaned: string[] = [];
  for (let seg of rawSegments) {
    for (const stop of CJK_META_STOPWORDS) {
      if (stop.length >= 2 && seg.includes(stop)) seg = seg.split(stop).join(' ');
    }
    seg = seg.replace(/(?:之间|之中|中的|[与和及])/g, ' ');
    for (const piece of seg.split(/\s+/)) {
      const trimmed = piece.replace(/^[的在从对把将被向于请]+|[的等中上下来去]+$/g, '');
      if (trimmed.length < 2 || CJK_STOPWORD_SET.has(trimmed)) continue;
      if (trimmed.length <= 12) cleaned.push(trimmed);
      else cleaned.push(...expandCjkSubTerms(trimmed).slice(0, 4));
    }
  }
  return dedupeStrings(cleaned);
}

function packQueryWithinLimit(anchor: string, extras: readonly string[], maxChars: number): string {
  let out = anchor.trim().slice(0, maxChars).trim();
  for (const extra of extras) {
    const clean = extra.trim();
    if (!clean || out.toLowerCase().includes(clean.toLowerCase())) continue;
    const candidate = out ? `${out} ${clean}` : clean;
    if (candidate.length <= maxChars) out = candidate;
  }
  return out;
}

/**
 * Purifies a raw DeepInquiry question into 1..`maxQueries` short, high-SNR
 * search queries (each <= 64 chars). Short normal queries (<= 64 chars) pass
 * through untouched to guarantee zero regressions.
 */
export function extractFocusedSearchQueries(question: string, maxQueries = 3): string[] {
  const normalized = collapseSpaces(question);
  if (!normalized) return [];
  const cap = Math.max(1, Math.min(5, Math.trunc(maxQueries)));
  if (normalized.length <= FOCUSED_QUERY_MAX_CHARS) return [normalized];

  const cleaned = stripMetaInstructions(normalized);
  const guillemets = extractGuillemetTitles(cleaned);
  const englishEntities = extractEnglishProperEntities(cleaned);
  const cjkPhrases = extractCjkTopicPhrases(cleaned);

  const queries: string[] = [];
  const pushPacked = (anchor: string, extras: readonly string[]) => {
    const packed = packQueryWithinLimit(anchor, extras, FOCUSED_QUERY_MAX_CHARS);
    if (packed) queries.push(packed);
  };
  const primaryEnglish = englishEntities[0] ?? '';
  const primaryCjk = guillemets[0] ?? cjkPhrases[0] ?? '';
  if (primaryEnglish) pushPacked(primaryEnglish, englishEntities.slice(1, 4));
  if (primaryCjk) {
    const extras = [...guillemets.slice(1), ...cjkPhrases].filter(
      (p) => p.toLowerCase() !== primaryCjk.toLowerCase(),
    );
    pushPacked(primaryCjk, extras.slice(0, 4));
  }
  if (englishEntities.length > 2 && queries.length < cap) {
    const usedInQ1 = (queries[0] ?? '').toLowerCase();
    const remEng = englishEntities.filter((e) => !usedInQ1.includes(e.toLowerCase()));
    if (remEng.length > 0) pushPacked(primaryEnglish || primaryCjk, remEng.slice(0, 4));
  }
  if (queries.length === 0) pushPacked(cleaned, []);
  return dedupeStrings(queries).slice(0, cap);
}

export interface SearchFocusAnchors {
  readonly englishAnchors: readonly string[];
  readonly cjkAnchors: readonly string[];
  readonly allAnchors: readonly string[];
  readonly rawTokens: readonly string[];
}

export function expandCjkSubTerms(phrase: string): string[] {
  let core = phrase;
  for (const stop of GENERIC_CJK_SUBTOKEN_STOPWORDS) {
    if (core.includes(stop)) core = core.split(stop).join(' ');
  }
  const out: string[] = [];
  for (const seg of core.split(/\s+/)) {
    const clean = seg.replace(/^[的与和及在从对把将被向于]+|[的与和及等中上下来去]+$/g, '');
    if (clean.length < 2) continue;
    if (clean.length <= 4) {
      if (!CJK_STOPWORD_SET.has(clean) && !GENERIC_CJK_SUBTOKEN_STOPWORDS.has(clean))
        out.push(clean);
      continue;
    }
    for (const width of [3, 4]) {
      for (let i = 0; i <= clean.length - width && out.length < 16; i += 1) {
        const sub = clean.slice(i, i + width);
        if (!CJK_STOPWORD_SET.has(sub) && !GENERIC_CJK_SUBTOKEN_STOPWORDS.has(sub)) out.push(sub);
      }
    }
  }
  return dedupeStrings(out);
}

export function extractSearchFocusAnchors(question: string): SearchFocusAnchors {
  const normalized = collapseSpaces(question);
  if (!normalized) {
    return { englishAnchors: [], cjkAnchors: [], allAnchors: [], rawTokens: [] };
  }
  const cleaned =
    normalized.length > FOCUSED_QUERY_MAX_CHARS ? stripMetaInstructions(normalized) : normalized;
  const guillemets = extractGuillemetTitles(cleaned);
  const englishAnchors = extractEnglishProperEntities(cleaned);
  const cjkAnchors = dedupeStrings([...guillemets, ...extractCjkTopicPhrases(cleaned)]).slice(
    0,
    12,
  );
  const allAnchors = dedupeStrings([...englishAnchors, ...cjkAnchors]).slice(0, 16);
  const latinRaw = (cleaned.match(/[A-Za-z][A-Za-z0-9+#._-]{1,24}/g) ?? []).filter((t) => {
    const clean = t.replace(/^[._-]+|[._-]+$/g, '');
    if (clean.length < 2) return false;
    return !META_LATIN_TOKEN_SET.has(clean.toLowerCase()) && !INTERNAL_CODE_RE.test(clean);
  });
  const rawTokens = dedupeStrings([...latinRaw, ...cjkAnchors]).slice(0, 16);
  return { englishAnchors, cjkAnchors, allAnchors, rawTokens };
}

function textContainsAnchor(haystackLower: string, anchor: string): boolean {
  const lower = anchor.toLowerCase();
  if (/^[a-z0-9'&-]+$/i.test(lower) && lower.length <= 4) {
    const escaped = lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(haystackLower);
  }
  return haystackLower.includes(lower);
}

export interface RelevanceScoreResult {
  readonly score: number;
  readonly matchedAnchors: number;
  readonly matchedTitleOrUrl: number;
  readonly hardNoise: boolean;
}

export function isHardNoiseUrl(url: string, anchors: SearchFocusAnchors): boolean {
  const lower = url.toLowerCase();
  if (MAPS_URL_RE.test(lower)) {
    return !anchors.allAnchors.some((a) => /google\s*map|谷歌地图|google\s*地图/i.test(a));
  }
  const host = extractHostLower(url);
  if (host && HARD_NOISE_HOST_RE.test(host)) return true;
  return UNRELATED_WIKI_BOILERPLATE_PATH_RE.test(decodeUrlSafe(url));
}

export function evaluateDocumentRelevance(
  doc: { readonly title: string; readonly url: string; readonly text: string },
  anchors: SearchFocusAnchors,
): RelevanceScoreResult {
  const hardNoise = isHardNoiseUrl(doc.url, anchors);
  const titleLower = doc.title.toLowerCase();
  const urlLower = decodeUrlSafe(doc.url).toLowerCase().replace(/_/g, '-');
  const bodyLower = doc.text.slice(0, 6_000).toLowerCase();
  const terms = dedupeStrings([...anchors.allAnchors, ...anchors.rawTokens]);

  let [score, matchedAnchors, matchedTitleOrUrl] = [0, 0, 0];
  for (const anchor of terms) {
    const inTitle = textContainsAnchor(titleLower, anchor);
    const inUrl = textContainsAnchor(urlLower, anchor);
    const inBody = textContainsAnchor(bodyLower, anchor);
    if (inTitle || inUrl || inBody) {
      matchedAnchors += 1;
      const boost = anchor.includes(' ') || anchor.length >= 5 ? 1.5 : 1;
      if (inTitle) {
        matchedTitleOrUrl += 1;
        score += Math.round(24 * boost);
      }
      if (inUrl) {
        matchedTitleOrUrl += 1;
        score += Math.round(16 * boost);
      }
      if (inBody) score += Math.round(10 * boost);
      continue;
    }
    if (!/^[\u4e00-\u9fff]{5,}$/.test(anchor)) continue;
    const subs = expandCjkSubTerms(anchor);
    const headHit = subs.find((s) => titleLower.includes(s) || urlLower.includes(s));
    const bodyLongHit = !headHit && subs.some((s) => s.length >= 3 && bodyLower.includes(s));
    const bodyShortHits =
      !headHit && !bodyLongHit
        ? subs.filter((s) => s.length === 2 && bodyLower.includes(s)).length
        : 0;
    if (headHit) {
      matchedAnchors += 1;
      matchedTitleOrUrl += 1;
      score += 18;
    } else if (bodyLongHit || bodyShortHits >= 2) {
      matchedAnchors += 1;
      score += 10;
    }
  }
  if (matchedAnchors >= 2) score += 12;
  if (hardNoise) score -= 120;
  return { score, matchedAnchors, matchedTitleOrUrl, hardNoise };
}

export interface WebHitLike {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly engines?: readonly string[];
  readonly sourceKind?: 'wiki' | 'web';
  readonly siteId?: string;
}

export function shouldAcceptWebHitForDeepFetch(
  hit: WebHitLike,
  anchors: SearchFocusAnchors,
  trustedWikiHosts: ReadonlySet<string>,
): boolean {
  const rel = evaluateDocumentRelevance(
    { title: hit.title, url: hit.url, text: hit.snippet },
    anchors,
  );
  if (rel.hardNoise) return false;
  if (rel.matchedAnchors > 0) return true;
  const hasTitle = anchors.allAnchors.length > 0 || anchors.rawTokens.length > 0;
  if (!hasTitle) return true;
  if (MULTI_GAME_BILIGAME_PATH_RE.test(hit.url)) return false;
  const host = extractHostLower(hit.url);
  if (host && trustedWikiHosts.has(host)) return true;
  const isDedicatedWiki =
    (hit.sourceKind === 'wiki' || Boolean(hit.siteId)) && DEDICATED_WIKI_HOST_RE.test(host);
  return (
    isDedicatedWiki &&
    anchors.englishAnchors.length === 0 &&
    !/[\u4e00-\u9fff]/.test(`${hit.title} ${hit.snippet}`)
  );
}

export function collectTrustedWikiHosts(
  hits: readonly WebHitLike[],
  anchors: SearchFocusAnchors,
): Set<string> {
  const hosts = new Set<string>();
  for (const hit of hits) {
    const host = extractHostLower(hit.url);
    if (!host || host.includes('wiki.biligame.com') || (!hit.siteId && hit.sourceKind !== 'wiki')) {
      continue;
    }
    const rel = evaluateDocumentRelevance(
      { title: hit.title, url: hit.url, text: hit.snippet },
      anchors,
    );
    if (!rel.hardNoise && rel.matchedAnchors > 0) hosts.add(host);
  }
  return hosts;
}

export function canPersistFetchedPage(
  title: string,
  finalUrl: string,
  markdown: string,
  anchors?: SearchFocusAnchors,
  opts?: { siteId?: string; trustedWikiHost?: boolean },
): boolean {
  if (!anchors) return true;
  if (isHardNoiseUrl(finalUrl, anchors)) return false;
  const rel = evaluateDocumentRelevance({ title, url: finalUrl, text: markdown }, anchors);
  if (rel.matchedAnchors > 0 || opts?.trustedWikiHost) return true;
  if (anchors.allAnchors.length === 0 && anchors.rawTokens.length === 0) return true;
  const host = extractHostLower(finalUrl);
  return (
    Boolean(opts?.siteId) &&
    anchors.englishAnchors.length === 0 &&
    !host.includes('wiki.biligame.com') &&
    !/[\u4e00-\u9fff]/.test(title)
  );
}

export function scoreWebHitForDeepFetch(
  hit: WebHitLike,
  wikiFarmDomains: readonly string[],
  anchors?: SearchFocusAnchors,
): number {
  const rel = anchors
    ? evaluateDocumentRelevance({ title: hit.title, url: hit.url, text: hit.snippet }, anchors)
    : null;
  let score = rel ? rel.score : 0;
  const allowAuthorityBonus =
    !rel ||
    (!rel.hardNoise &&
      (rel.matchedAnchors > 0 ||
        (anchors!.allAnchors.length === 0 && anchors!.rawTokens.length === 0)));
  if (allowAuthorityBonus) {
    if (hit.sourceKind === 'wiki' || hit.siteId) score += 35;
    const lowerUrl = hit.url.toLowerCase();
    if (
      wikiFarmDomains.some((d) => lowerUrl.includes(d)) ||
      /(?:wikipedia\.org|moegirl|prts\.wiki|wiki\.biligame\.com)/.test(lowerUrl)
    ) {
      score += 25;
    }
    if (
      /(\/wiki\/|\/w\/|encyclopedia|lore|timeline|faction|character|setting|设定|时间线|阵营|势力|人物|机制)/i.test(
        `${hit.title} ${hit.url} ${hit.snippet}`,
      )
    ) {
      score += 12;
    }
  }
  score += Math.min(18, (hit.engines?.length ?? 0) * 5);
  return hit.snippet.trim().length >= 40 ? score + 6 : score;
}

export function rankRelevantCacheDocs<T>(
  items: readonly T[],
  toDoc: (item: T) => { title: string; url: string; text: string; fetchedAtMs: number },
  anchors: SearchFocusAnchors,
  opts?: { allowEmptyAnchors?: boolean; limit?: number },
): T[] {
  const hasAnchors = anchors.allAnchors.length > 0 || anchors.rawTokens.length > 0;
  const ranked = items
    .map((item) => {
      const doc = toDoc(item);
      return { item, fetchedAtMs: doc.fetchedAtMs, rel: evaluateDocumentRelevance(doc, anchors) };
    })
    .filter(
      (x) =>
        !x.rel.hardNoise &&
        ((!hasAnchors && opts?.allowEmptyAnchors) || (x.rel.matchedAnchors > 0 && x.rel.score > 0)),
    )
    .sort((a, b) => b.rel.score - a.rel.score || b.fetchedAtMs - a.fetchedAtMs)
    .map((x) => x.item);
  return opts?.limit ? ranked.slice(0, opts.limit) : ranked;
}

export function extractTitleFromMarkdown(markdown: string, fallback: string): string {
  const heading = /^\s{0,3}#\s+(.+?)\s*$/m.exec(markdown);
  return heading?.[1]?.trim() ? heading[1].trim().slice(0, 160) : fallback;
}

export function looksLikeEmptyOrSpaShell(markdown: string, rawBody?: string): boolean {
  const trimmed = markdown.trim();
  if (trimmed.length >= 220) return false;
  if (!rawBody) return trimmed.length < 80;
  return (
    trimmed.length < 120 &&
    /(id=["'](?:root|app|__next|__nuxt)["']|enable javascript|cf-browser-verification|just a moment)/i.test(
      rawBody,
    )
  );
}
