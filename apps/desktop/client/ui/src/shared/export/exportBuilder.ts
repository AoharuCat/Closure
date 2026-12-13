import { parse as parseYaml } from 'yaml';
import { hasExplicitR18Tag } from '@closure/shared-contracts';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';

export type ChapterManuscript = {
  id?: string;
  title: string;
  body: string;
  displayNumber?: string;
  chapterKind?: 'mainline' | 'interlude_bonus' | 'side_story';
  volumeTitle?: string;
};

export interface ExportLocaleLabels {
  langTag: string;
  untitledWork: string;
  formatChapterNumber: (num: string) => string;
  formatSideStoryNumber: (num: string) => string;
  formatVolumeNumber: (num: number) => string;
}

export type ManuscriptExportScope = 'public_only' | 'full_archive';

export interface ManuscriptBuildOptions {
  locale?: string;
  labels?: Partial<ExportLocaleLabels>;
  exportScope?: ManuscriptExportScope;
}

const KNOWN_CHAPTER_PREFIX_RE =
  /^(?:第.+[章話]|番外編?|chapter\s+[\d.]+|extra\s+[\d.]+|side\s+story\s+[\d.]+|제\s*[\d.]+\s*장|외전|cap[ií]tulo\s+[\d.]+|historia\s+paralela\s+[\d.]+|hist[oó]ria\s+extra\s+[\d.]+|chapitre\s+[\d.]+|hors-s[ée]rie|kapitel\s+[\d.]+|nebengeschichte\s+[\d.]+|глава\s+[\d.]+|экстра)/i;

const KNOWN_SIDE_STORY_PREFIX_RE =
  /^(?:番外編?|extra\b|side\s+story\b|외전|historia\s+paralela\b|hist[oó]ria\s+extra\b|hors-s[ée]rie|nebengeschichte\b|экстра)/i;

const EXPORT_LOCALE_DEFAULTS: Readonly<Record<string, ExportLocaleLabels>> = {
  'zh-CN': {
    langTag: 'zh-CN',
    untitledWork: '未命名作品',
    formatChapterNumber: (n) => (/^(?:第|番外)/.test(n) ? n : `第${n}章`),
    formatSideStoryNumber: (n) => (/^番外/.test(n) ? n : `番外${n}`),
    formatVolumeNumber: (n) => `第${n}卷`,
  },
  'zh-TW': {
    langTag: 'zh-TW',
    untitledWork: '未命名作品',
    formatChapterNumber: (n) => (/^(?:第|番外)/.test(n) ? n : `第${n}章`),
    formatSideStoryNumber: (n) => (/^番外/.test(n) ? n : `番外${n}`),
    formatVolumeNumber: (n) => `第${n}卷`,
  },
  'en-US': {
    langTag: 'en-US',
    untitledWork: 'Untitled Work',
    formatChapterNumber: (n) => (KNOWN_CHAPTER_PREFIX_RE.test(n) ? n : `Chapter ${n}`),
    formatSideStoryNumber: (n) => (KNOWN_SIDE_STORY_PREFIX_RE.test(n) ? n : `Extra ${n}`),
    formatVolumeNumber: (n) => `Volume ${n}`,
  },
  'ja-JP': {
    langTag: 'ja-JP',
    untitledWork: '無題の作品',
    formatChapterNumber: (n) => (/^(?:第|番外)/.test(n) ? n : `第${n}章`),
    formatSideStoryNumber: (n) => (/^番外/.test(n) ? n : `番外編${n}`),
    formatVolumeNumber: (n) => `第${n}巻`,
  },
  'ko-KR': {
    langTag: 'ko-KR',
    untitledWork: '제목 없는 작품',
    formatChapterNumber: (n) => (KNOWN_CHAPTER_PREFIX_RE.test(n) ? n : `제${n}장`),
    formatSideStoryNumber: (n) => (KNOWN_SIDE_STORY_PREFIX_RE.test(n) ? n : `외전 ${n}`),
    formatVolumeNumber: (n) => `제${n}권`,
  },
  'es-ES': {
    langTag: 'es-ES',
    untitledWork: 'Obra sin título',
    formatChapterNumber: (n) => (KNOWN_CHAPTER_PREFIX_RE.test(n) ? n : `Capítulo ${n}`),
    formatSideStoryNumber: (n) => (KNOWN_SIDE_STORY_PREFIX_RE.test(n) ? n : `Extra ${n}`),
    formatVolumeNumber: (n) => `Volumen ${n}`,
  },
  'fr-FR': {
    langTag: 'fr-FR',
    untitledWork: 'Œuvre sans titre',
    formatChapterNumber: (n) => (KNOWN_CHAPTER_PREFIX_RE.test(n) ? n : `Chapitre ${n}`),
    formatSideStoryNumber: (n) => (KNOWN_SIDE_STORY_PREFIX_RE.test(n) ? n : `Hors-série ${n}`),
    formatVolumeNumber: (n) => `Tome ${n}`,
  },
  'de-DE': {
    langTag: 'de-DE',
    untitledWork: 'Unbetiteltes Werk',
    formatChapterNumber: (n) => (KNOWN_CHAPTER_PREFIX_RE.test(n) ? n : `Kapitel ${n}`),
    formatSideStoryNumber: (n) => (KNOWN_SIDE_STORY_PREFIX_RE.test(n) ? n : `Extra ${n}`),
    formatVolumeNumber: (n) => `Band ${n}`,
  },
  'pt-BR': {
    langTag: 'pt-BR',
    untitledWork: 'Obra sem título',
    formatChapterNumber: (n) => (KNOWN_CHAPTER_PREFIX_RE.test(n) ? n : `Capítulo ${n}`),
    formatSideStoryNumber: (n) => (KNOWN_SIDE_STORY_PREFIX_RE.test(n) ? n : `Extra ${n}`),
    formatVolumeNumber: (n) => `Volume ${n}`,
  },
  'ru-RU': {
    langTag: 'ru-RU',
    untitledWork: 'Без названия',
    formatChapterNumber: (n) => (KNOWN_CHAPTER_PREFIX_RE.test(n) ? n : `Глава ${n}`),
    formatSideStoryNumber: (n) => (KNOWN_SIDE_STORY_PREFIX_RE.test(n) ? n : `Экстра ${n}`),
    formatVolumeNumber: (n) => `Том ${n}`,
  },
};

export function resolveExportLocaleLabels(
  locale?: string,
  overrides?: Partial<ExportLocaleLabels>,
): ExportLocaleLabels {
  const raw = locale?.trim();
  let base: ExportLocaleLabels;
  if (!raw) {
    base = EXPORT_LOCALE_DEFAULTS['zh-CN']!;
  } else if (EXPORT_LOCALE_DEFAULTS[raw]) {
    base = EXPORT_LOCALE_DEFAULTS[raw]!;
  } else {
    const lower = raw.toLowerCase();
    const matchedKey = Object.keys(EXPORT_LOCALE_DEFAULTS).find(
      (k) => k.toLowerCase() === lower || k.toLowerCase().split('-')[0] === lower.split('-')[0],
    );
    base = matchedKey ? EXPORT_LOCALE_DEFAULTS[matchedKey]! : EXPORT_LOCALE_DEFAULTS['en-US']!;
  }
  return {
    langTag: overrides?.langTag ?? (raw || base.langTag),
    untitledWork: overrides?.untitledWork ?? base.untitledWork,
    formatChapterNumber: overrides?.formatChapterNumber ?? base.formatChapterNumber,
    formatSideStoryNumber: overrides?.formatSideStoryNumber ?? base.formatSideStoryNumber,
    formatVolumeNumber: overrides?.formatVolumeNumber ?? base.formatVolumeNumber,
  };
}

export const FRONTMATTER_BLOCK_RE =
  /^\uFEFF?(?:[ \t]*\r?\n)*---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;
const FRONTMATTER_RE = FRONTMATTER_BLOCK_RE;
const FRONTMATTER_CAPTURE_RE = FRONTMATTER_BLOCK_RE;
const LEADING_HEADING_RE = /^#\s+(.+?)\s*#*\s*(?:\r?\n|$)/;

export function exportFilename(projectName: string | undefined, ext: string): string {
  // 命名单源（W2 R1 / FS#7）：非法/控制字符 → '-'、结尾点空格剔除、保留名 '-doc' 后缀
  // （`con` → `con-doc-<date>.txt`）、80 长度帽——此前只挡非法字符（占位 '_'）且未挡
  // 保留名/控制字符。入串先 trim（sanitize 只修结尾，不吃前导空白）；清成空退 'export'。
  const base = sanitizeDiskName((projectName ?? 'export').trim()).trim() || 'export';
  const date = new Date().toISOString().slice(0, 10);
  return `${base}-${date}.${ext}`;
}

function parseFrontmatterNumberingHints(text: string): {
  displayNumber?: string;
  chapterKind?: 'mainline' | 'interlude_bonus' | 'side_story';
} {
  const match = text.match(FRONTMATTER_CAPTURE_RE);
  const yamlBlock = match?.[1];
  if (!yamlBlock) return {};
  const dispMatch = yamlBlock.match(
    /(?:display_number|displayNumber)\s*:\s*['"]?([^\r\n'"]+)['"]?/i,
  );
  const kindMatch = yamlBlock.match(
    /(?:chapter_kind|chapterKind)\s*:\s*['"]?(mainline|interlude_bonus|side_story)['"]?/i,
  );
  const displayNumber = dispMatch?.[1]?.trim() || undefined;
  const rawKind = kindMatch?.[1]?.toLowerCase();
  const chapterKind =
    rawKind === 'mainline' || rawKind === 'interlude_bonus' || rawKind === 'side_story'
      ? rawKind
      : undefined;
  return { displayNumber, chapterKind };
}

export function hasKnownChapterPrefix(text: string): boolean {
  return KNOWN_CHAPTER_PREFIX_RE.test(text.trim());
}

export function hasKnownSideStoryPrefix(text: string): boolean {
  return KNOWN_SIDE_STORY_PREFIX_RE.test(text.trim());
}

function formatChapterHeading(
  title: string,
  displayNumber: string,
  labels: ExportLocaleLabels,
  isSideStory: boolean,
): string {
  const clean = title.replace(/^#+\s*/, '').trim();
  const trimmedDisplay = displayNumber.trim();
  const prefix = isSideStory
    ? KNOWN_SIDE_STORY_PREFIX_RE.test(trimmedDisplay)
      ? trimmedDisplay
      : labels.formatSideStoryNumber(trimmedDisplay)
    : KNOWN_CHAPTER_PREFIX_RE.test(trimmedDisplay)
      ? trimmedDisplay
      : labels.formatChapterNumber(trimmedDisplay);
  if (!clean) return prefix;
  if (KNOWN_CHAPTER_PREFIX_RE.test(clean) || KNOWN_SIDE_STORY_PREFIX_RE.test(clean)) return clean;
  if (clean === trimmedDisplay || clean === prefix) return prefix;
  const duplicateNumPrefix = new RegExp(
    `^${trimmedDisplay.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s+|[:：]\\s*)`,
  );
  const withoutDup = clean.replace(duplicateNumPrefix, '').trim();
  return withoutDup ? `${prefix} ${withoutDup}` : prefix;
}

export type ResolvedChapterEntry = {
  chapter: ChapterManuscript;
  displayNumber: string;
  hasExplicitNumberingHint: boolean;
  heading: string;
};

export function resolveChapterEntries(
  chapters: readonly ChapterManuscript[],
  options?: ManuscriptBuildOptions,
): ResolvedChapterEntry[] {
  const labels = resolveExportLocaleLabels(options?.locale, options?.labels);
  let mainlineOrdinal = 0;
  let sideStoryOrdinal = 0;
  const interludeSubByAnchor = new Map<number, number>();

  return chapters.map((chapter) => {
    const cleanTitle = chapter.title.replace(/^#+\s*/, '').trim();
    const fm = parseFrontmatterNumberingHints(chapter.body);
    const explicitDisplay = (chapter.displayNumber ?? fm.displayNumber)?.trim() || undefined;
    const kind = chapter.chapterKind ?? fm.chapterKind;
    const hasExplicitNumberingHint = Boolean(explicitDisplay || kind);

    const isSideStory =
      kind === 'side_story' ||
      (explicitDisplay
        ? KNOWN_SIDE_STORY_PREFIX_RE.test(explicitDisplay)
        : KNOWN_SIDE_STORY_PREFIX_RE.test(cleanTitle));
    const isInterlude =
      !isSideStory &&
      (kind === 'interlude_bonus' ||
        (explicitDisplay
          ? /^\d+\.\d+$/.test(explicitDisplay)
          : /^(?:第\s*)?\d+\.\d+\s*章?/.test(cleanTitle)));

    let displayNumber: string;
    if (isSideStory) {
      sideStoryOrdinal += 1;
      displayNumber = explicitDisplay || labels.formatSideStoryNumber(String(sideStoryOrdinal));
    } else if (isInterlude) {
      const anchor = Math.max(1, mainlineOrdinal);
      const sub = (interludeSubByAnchor.get(anchor) ?? 4) + 1;
      interludeSubByAnchor.set(anchor, sub);
      displayNumber = explicitDisplay || `${anchor}.${sub}`;
    } else if (explicitDisplay && /^\d+$/.test(explicitDisplay)) {
      const parsed = Number.parseInt(explicitDisplay, 10);
      mainlineOrdinal = parsed > 0 ? parsed : mainlineOrdinal + 1;
      displayNumber = String(mainlineOrdinal);
    } else {
      mainlineOrdinal += 1;
      displayNumber = explicitDisplay || String(mainlineOrdinal);
    }

    return {
      chapter,
      displayNumber,
      hasExplicitNumberingHint,
      heading: formatChapterHeading(chapter.title, displayNumber, labels, isSideStory),
    };
  });
}

const AUTHOR_ONLY_BLOCK_MARKER_RE =
  /<!--\s*\/?\s*AUTHOR_ONLY\s*-->|<\s*\/?\s*author_only\b[^>]*>|\[\s*\/?\s*author_only\s*\]|"visibility"\s*:\s*"author_only"|visibility\s*[:=]\s*author_only/i;

const ADULT_ONLY_BLOCK_MARKER_RE =
  /<!--\s*\/?\s*ADULT_ONLY\s*-->|<\s*\/?\s*adult_only\b[^>]*>|\[\s*\/?\s*adult_only\s*\]|"adult_only"\s*:\s*true|adult_only\s*[:=]\s*true|"rating_scope"\s*:\s*"adult_only"|"ratingScope"\s*:\s*"adult_only"|rating_scope\s*[:=]\s*adult_only|"distribution_mode"\s*:\s*"internal_unlocked"|"distributionMode"\s*:\s*"internal_unlocked"|distribution_mode\s*[:=]\s*internal_unlocked|"canon_memory_policy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|"canonMemoryPolicy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|尺度轨[:：]\s*R18/i;

const ADULT_HTML_SPAN_RE = /<!--\s*ADULT_ONLY\s*-->[\s\S]*?(?:<!--\s*\/\s*ADULT_ONLY\s*-->|$)/gi;
const AUTHOR_HTML_SPAN_RE = /<!--\s*AUTHOR_ONLY\s*-->[\s\S]*?(?:<!--\s*\/\s*AUTHOR_ONLY\s*-->|$)/gi;
const ADULT_XML_SPAN_RE = /<\s*adult_only\b[^>]*>[\s\S]*?(?:<\s*\/\s*adult_only\s*>|$)/gi;
const AUTHOR_XML_SPAN_RE = /<\s*author_only\b[^>]*>[\s\S]*?(?:<\s*\/\s*author_only\s*>|$)/gi;
const ADULT_BRACKET_SPAN_RE = /\[\s*ADULT_ONLY\s*\][\s\S]*?\[\s*\/\s*ADULT_ONLY\s*\]/gi;
const AUTHOR_BRACKET_SPAN_RE = /\[\s*AUTHOR_ONLY\s*\][\s\S]*?\[\s*\/\s*AUTHOR_ONLY\s*\]/gi;
const ADULT_UNCLOSED_BRACKET_BLOCK_RE = /^[ \t]*\[\s*ADULT_ONLY\s*\][ \t]*(?:\n[\s\S]*|$)/gim;
const AUTHOR_UNCLOSED_BRACKET_BLOCK_RE = /^[ \t]*\[\s*AUTHOR_ONLY\s*\][ \t]*(?:\n[\s\S]*|$)/gim;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

const ADULT_TRACK_VALUES = new Set([
  'adult_only',
  'dual_adult',
  'dual_track_adult',
  'adult_native_r18',
  'r18',
  'adult',
  'nsfw',
  '18+',
  'internal_unlocked',
]);
const FM_AUTHOR_FALLBACK_RE =
  /(?:^|\n)[ \t]*(?:visibility\s*:\s*['"]?author_only['"]?|(?:author_only|authorOnly)\s*:\s*['"]?true['"]?\b)/i;
const FM_ADULT_FALLBACK_RE =
  /(?:^|\n)[ \t]*(?:(?:rating_scope|ratingScope)\s*:\s*['"]?adult_only['"]?|(?:distribution_mode|distributionMode)\s*:\s*['"]?internal_unlocked['"]?|(?:canon_memory_policy|canonMemoryPolicy)\s*:\s*['"]?(?:isolated_if_branch|facts_only_sanitized)['"]?|(?:adult_only|adultOnly|explicitAdult|explicit_adult|r18)\s*:\s*['"]?true['"]?\b|(?:content_rating|contentRating|track|rating_track|ratingTrack)\s*:\s*['"]?(?:r18|r-18|18\+|nsfw|adult_only|adult|dual_adult|dual_track_adult|adult_native_r18|internal_unlocked)['"]?|(?:content_rating|contentRating)\s*:\s*\{[^}]*\br18\s*:\s*true\b[^}]*\}|tags\s*:\s*\[[^\]]*(?:\br18\b|\badult_only\b|18\+|\bnsfw\b)[^\]]*\]|-\s+['"]?(?:r18|r-18|18\+|nsfw|adult_only)['"]?(?:\s|$))/i;
const FM_PUBLIC_FALLBACK_RE =
  /(?:^|\n)[ \t]*(?:distribution_mode|distributionMode)\s*:\s*['"]?(?:public_mainline|public_platform|public_serialized)['"]?/i;
const isTruthyFlag = (v: unknown): boolean =>
  v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
const normLower = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : undefined;

export interface ChapterFrontmatterRestrictionInfo {
  hasFrontmatter: boolean;
  yamlBlock: string;
  isAuthorOnly: boolean;
  isAdultRestricted: boolean;
  explicitPublic: boolean;
}

export function inspectChapterFrontmatterRestrictions(
  text: string,
): ChapterFrontmatterRestrictionInfo {
  const match = text ? FRONTMATTER_BLOCK_RE.exec(text) : null;
  if (!match)
    return {
      hasFrontmatter: false,
      yamlBlock: '',
      isAuthorOnly: false,
      isAdultRestricted: false,
      explicitPublic: false,
    };
  const yamlBlock = match[1] ?? '';
  if (!yamlBlock.trim())
    return {
      hasFrontmatter: true,
      yamlBlock,
      isAuthorOnly: false,
      isAdultRestricted: false,
      explicitPublic: false,
    };
  try {
    const parsed = parseYaml(yamlBlock) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const isAuthorOnly =
        normLower(rec.visibility) === 'author_only' ||
        isTruthyFlag(rec.author_only) ||
        isTruthyFlag(rec.authorOnly);
      const dists = [normLower(rec.distribution_mode), normLower(rec.distributionMode)];
      const scopes = [normLower(rec.rating_scope), normLower(rec.ratingScope)];
      const canons = [normLower(rec.canon_memory_policy), normLower(rec.canonMemoryPolicy)];
      const tracks = [
        normLower(rec.track),
        normLower(rec.rating_track),
        normLower(rec.ratingTrack),
      ];
      let crAdult = false;
      for (const cr of [rec.content_rating, rec.contentRating]) {
        if (typeof cr === 'string') {
          if (ADULT_TRACK_VALUES.has(cr.trim().toLowerCase()) || hasExplicitR18Tag(undefined, cr))
            crAdult = true;
        } else if (cr && typeof cr === 'object' && !Array.isArray(cr)) {
          const crObj = cr as Record<string, unknown>;
          const sex = normLower(crObj.sex);
          const rating = normLower(crObj.rating);
          if (
            isTruthyFlag(crObj.r18) ||
            sex === 's3' ||
            sex === 's4' ||
            (rating !== undefined &&
              (ADULT_TRACK_VALUES.has(rating) || hasExplicitR18Tag(undefined, rating)))
          )
            crAdult = true;
        }
      }
      const rawTags = Array.isArray(rec.tags)
        ? rec.tags.filter((t): t is string => typeof t === 'string')
        : typeof rec.tags === 'string'
          ? [rec.tags]
          : [];
      const tagsAdult =
        rawTags.length > 0 &&
        (hasExplicitR18Tag(rawTags) ||
          rawTags.some((t) => ADULT_TRACK_VALUES.has(t.trim().toLowerCase())));
      const isAdultRestricted =
        isTruthyFlag(rec.adult_only) ||
        isTruthyFlag(rec.adultOnly) ||
        isTruthyFlag(rec.explicit_adult) ||
        isTruthyFlag(rec.explicitAdult) ||
        isTruthyFlag(rec.r18) ||
        scopes.includes('adult_only') ||
        dists.includes('internal_unlocked') ||
        canons.some((c) => c === 'isolated_if_branch' || c === 'facts_only_sanitized') ||
        tracks.some((t) => t !== undefined && ADULT_TRACK_VALUES.has(t)) ||
        crAdult ||
        tagsAdult;
      return {
        hasFrontmatter: true,
        yamlBlock,
        isAuthorOnly,
        isAdultRestricted,
        explicitPublic:
          !isAdultRestricted &&
          dists.some(
            (d) => d === 'public_mainline' || d === 'public_platform' || d === 'public_serialized',
          ),
      };
    }
  } catch {
    /* Malformed YAML: fall back to conservative line regex below. */
  }
  return {
    hasFrontmatter: true,
    yamlBlock,
    isAuthorOnly: FM_AUTHOR_FALLBACK_RE.test(yamlBlock),
    isAdultRestricted: FM_ADULT_FALLBACK_RE.test(yamlBlock),
    explicitPublic: FM_PUBLIC_FALLBACK_RE.test(yamlBlock),
  };
}

export function hasRestrictedFrontmatterDocument(
  text: string,
  opts: { stripAuthorOnly: boolean; stripAdultOnly: boolean },
): boolean {
  if (!text || (!opts.stripAuthorOnly && !opts.stripAdultOnly)) return false;
  const info = inspectChapterFrontmatterRestrictions(text);
  return (
    (opts.stripAuthorOnly && info.isAuthorOnly) || (opts.stripAdultOnly && info.isAdultRestricted)
  );
}

export function filterExportableChapters(
  chapters: readonly ChapterManuscript[],
  exportScope: ManuscriptExportScope,
): ChapterManuscript[] {
  const opts = { stripAuthorOnly: true, stripAdultOnly: exportScope !== 'full_archive' };
  return chapters.filter((ch) => !hasRestrictedFrontmatterDocument(ch.body, opts));
}

function stripFrontmatter(text: string): string {
  return text.replace(FRONTMATTER_RE, '').replace(/^\uFEFF/, '');
}

/** Fail-Closed manuscript body sanitizer aligned with Shell `restrictedBlockSanitizer.ts`. */
export function sanitizeManuscriptBodyForExport(
  body: string,
  exportScope: ManuscriptExportScope = 'public_only',
): string {
  if (!body) return '';
  const stripAdultOnly = exportScope !== 'full_archive';
  if (hasRestrictedFrontmatterDocument(body, { stripAuthorOnly: true, stripAdultOnly })) return '';
  let working = body.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (stripAdultOnly) {
    working = working
      .replace(ADULT_HTML_SPAN_RE, '')
      .replace(ADULT_XML_SPAN_RE, '')
      .replace(ADULT_BRACKET_SPAN_RE, '')
      .replace(ADULT_UNCLOSED_BRACKET_BLOCK_RE, '');
  }
  working = working
    .replace(AUTHOR_HTML_SPAN_RE, '')
    .replace(AUTHOR_XML_SPAN_RE, '')
    .replace(AUTHOR_BRACKET_SPAN_RE, '')
    .replace(AUTHOR_UNCLOSED_BRACKET_BLOCK_RE, '');

  const matchesMarker = (line: string): boolean =>
    AUTHOR_ONLY_BLOCK_MARKER_RE.test(line) ||
    (stripAdultOnly && ADULT_ONLY_BLOCK_MARKER_RE.test(line));
  const lines = working.split('\n');
  const kept: string[] = [];
  let skipHeadingLevel: number | null = null;

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const headingMatch = line.match(/^(#{1,6})\s+/);
    if (skipHeadingLevel !== null) {
      if (headingMatch && headingMatch[1]!.length <= skipHeadingLevel) skipHeadingLevel = null;
      else {
        i += 1;
        continue;
      }
    }
    if (headingMatch && matchesMarker(line)) {
      skipHeadingLevel = headingMatch[1]!.length;
      i += 1;
      continue;
    }
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const blockLines: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        blockLines.push(cur);
        i += 1;
        if (cur.trim().startsWith(fence)) break;
      }
      if (!blockLines.some(matchesMarker)) kept.push(...blockLines);
      continue;
    }
    if (line.trim().length === 0) {
      kept.push(line);
      i += 1;
      continue;
    }
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (next.trim().length === 0 || /^(#{1,6})\s+/.test(next) || /^\s*(`{3,}|~{3,})/.test(next))
        break;
      paraLines.push(next);
      i += 1;
    }
    if (!paraLines.some(matchesMarker)) kept.push(...paraLines);
  }

  return kept
    .join('\n')
    .replace(HTML_COMMENT_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stripLeadingHeadingFromBody(body: string, title: string): string {
  const trimmedLeading = body.replace(/^\uFEFF/, '').replace(/^(?:[ \t]*\r?\n)+/, '');
  const match = trimmedLeading.match(LEADING_HEADING_RE);
  if (!match) return body;
  const heading = match[1]!.trim();
  const cleanTitle = title.replace(/^#+\s*/, '').trim();
  if (
    heading === cleanTitle ||
    (cleanTitle.length > 0 && (cleanTitle.includes(heading) || heading.includes(cleanTitle)))
  ) {
    return trimmedLeading.slice(match[0].length);
  }
  return body;
}

export function prepareChapterBodyForExport(
  text: string,
  title: string,
  exportScope: ManuscriptExportScope = 'public_only',
): string {
  if (
    hasRestrictedFrontmatterDocument(text, {
      stripAuthorOnly: true,
      stripAdultOnly: exportScope !== 'full_archive',
    })
  ) {
    return '';
  }
  const withoutFrontmatter = stripFrontmatter(text);
  const sanitized = sanitizeManuscriptBodyForExport(withoutFrontmatter, exportScope);
  return stripLeadingHeadingFromBody(sanitized, title).trim();
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

// Matches only structurally valid HTML tags (ASCII tag name + optional valid HTML attributes),
// leaving literal angle-bracket novel prose such as `<系统提示：觉醒成功>`, `<状态栏>`,
// `a < b 且 c > d`, or `x<y && y>z` completely intact.
const VALID_HTML_TAG_RE =
  /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[a-zA-Z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/g;

function htmlToPlain(text: string): string {
  // Strip valid HTML markup and comments BEFORE decoding entities so encoded literal angle brackets
  // (e.g. `&lt;b&gt;`) and non-HTML prose angle brackets survive into plain text & XML-escaped output.
  const stripped = text
    .replace(HTML_COMMENT_RE, '')
    .replace(/<(script|style)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p(?:\s[^>]*)?>/gi, '\n\n')
    .replace(/<\/?(?:p|div|section|article|h[1-6]|blockquote|li)(?:\s[^>]*)?>/gi, '\n')
    .replace(VALID_HTML_TAG_RE, '');
  return decodeHtmlEntities(stripped);
}

function stripMarkdownToText(markdown: string): string {
  return htmlToPlain(markdown)
    .replace(/!\[[^\]]*]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildMarkdownManuscript(
  chapters: ChapterManuscript[],
  options?: ManuscriptBuildOptions,
): string {
  const exportScope = options?.exportScope ?? 'public_only';
  const resolved = resolveChapterEntries(filterExportableChapters(chapters, exportScope), options);
  return resolved
    .map(({ chapter, hasExplicitNumberingHint, heading }) => {
      const mdTitle = hasExplicitNumberingHint ? heading : chapter.title;
      const body = prepareChapterBodyForExport(chapter.body, chapter.title, exportScope);
      return body ? `# ${mdTitle}\n\n${body}` : `# ${mdTitle}`;
    })
    .join('\n\n---\n\n');
}

export function buildPlainTextManuscript(
  chapters: ChapterManuscript[],
  options?: ManuscriptBuildOptions,
): string {
  const exportScope = options?.exportScope ?? 'public_only';
  const resolved = resolveChapterEntries(filterExportableChapters(chapters, exportScope), options);
  return resolved
    .map(({ chapter, heading }) => {
      const body = stripMarkdownToText(
        prepareChapterBodyForExport(chapter.body, chapter.title, exportScope),
      );
      return body ? `${heading}\n\n${body}` : heading;
    })
    .join('\n\n');
}

const XML_ILLEGAL_OR_SURROGATE_RE =
  /([\uD800-\uDBFF][\uDC00-\uDFFF])|[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/g;

/** Strips XML 1.0 illegal control chars, noncharacters (U+FFFE/U+FFFF), and lone UTF-16 surrogates while preserving \t \n \r and valid surrogate pairs. */
function stripIllegalXmlChars(text: string): string {
  return text.replace(XML_ILLEGAL_OR_SURROGATE_RE, (_, pair: string | undefined) => pair ?? '');
}

function escapeHtml(text: string): string {
  return stripIllegalXmlChars(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeXml(text: string): string {
  return stripIllegalXmlChars(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

type InlineRun = { text: string; bold?: boolean; italic?: boolean; code?: boolean };

/**
 * Converts HTML inline emphasis/paragraph tags into clean Markdown equivalents before stripping
 * residual markup so legacy HTML-shaped bodies retain bold/italic emphasis safely.
 */
function normalizeInlineHtmlToMarkdown(raw: string): string {
  const withEmphasis = raw
    .replace(/<(?:strong|b)(?:\s[^>]*)?>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
    .replace(/<(?:em|i)(?:\s[^>]*)?>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*')
    .replace(/<code(?:\s[^>]*)?>([\s\S]*?)<\/code>/gi, '`$1`');
  return htmlToPlain(withEmphasis)
    .replace(/!\[([^\]]*)]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1');
}

const INLINE_TOKEN_RE =
  /(\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|__[^_\n]+?__|\*[^*\n]+?\*|_[^_\n]+?_|`[^`\n]+?`)/g;

function parseInlineMarkdownRuns(line: string): InlineRun[] {
  const runs: InlineRun[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  INLINE_TOKEN_RE.lastIndex = 0;
  while ((match = INLINE_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) runs.push({ text: line.slice(lastIndex, match.index) });
    const token = match[0];
    if (token.startsWith('***') && token.endsWith('***') && token.length > 6)
      runs.push({ text: token.slice(3, -3), bold: true, italic: true });
    else if (
      ((token.startsWith('**') && token.endsWith('**')) ||
        (token.startsWith('__') && token.endsWith('__'))) &&
      token.length > 4
    )
      runs.push({ text: token.slice(2, -2), bold: true });
    else if (
      ((token.startsWith('*') && token.endsWith('*')) ||
        (token.startsWith('_') && token.endsWith('_'))) &&
      token.length > 2
    )
      runs.push({ text: token.slice(1, -1), italic: true });
    else if (token.startsWith('`') && token.endsWith('`') && token.length > 2)
      runs.push({ text: token.slice(1, -1), code: true });
    else runs.push({ text: token });
    lastIndex = match.index + token.length;
  }
  if (lastIndex < line.length) runs.push({ text: line.slice(lastIndex) });
  return runs.length > 0 ? runs : [{ text: '' }];
}

function renderInlineRunsAsXhtml(line: string): string {
  return parseInlineMarkdownRuns(line)
    .map((run) => {
      const escaped = escapeXml(run.text);
      if (run.code) return `<code>${escaped}</code>`;
      if (run.bold && run.italic) return `<strong><em>${escaped}</em></strong>`;
      if (run.bold) return `<strong>${escaped}</strong>`;
      return run.italic ? `<em>${escaped}</em>` : escaped;
    })
    .join('');
}

/**
 * Pure, XSS-safe Markdown -> strict XHTML block converter used by both EPUB 3 fallback
 * and PDF HTML export. All user text is XML-escaped before semantic tags are emitted.
 */
export function markdownToSafeXhtml(
  markdown: string,
  indent = '',
  options?: { exportScope?: ManuscriptExportScope; frontmatterStripped?: boolean },
): string {
  const exportScope = options?.exportScope ?? 'public_only';
  if (
    !options?.frontmatterStripped &&
    hasRestrictedFrontmatterDocument(markdown, {
      stripAuthorOnly: true,
      stripAdultOnly: exportScope !== 'full_archive',
    })
  ) {
    return '';
  }
  const withoutFrontmatter = options?.frontmatterStripped
    ? markdown.replace(/^\uFEFF/, '')
    : stripFrontmatter(markdown);
  const sanitized = sanitizeManuscriptBodyForExport(withoutFrontmatter, exportScope);
  const cleaned = normalizeInlineHtmlToMarkdown(sanitized).replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return '';

  const blocks = cleaned.split(/\n{2,}/);
  const out: string[] = [];

  for (const rawBlock of blocks) {
    const trimmed = rawBlock.trim();
    if (!trimmed) continue;

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      out.push(`${indent}<hr/>`);
      continue;
    }

    const lines = trimmed.split('\n').map((l) => l.trimEnd());
    const headingMatch = lines.length === 1 ? lines[0]!.match(/^(#{1,6})\s+(.+?)\s*#*$/) : null;
    if (headingMatch) {
      const level = Math.min(6, Math.max(2, headingMatch[1]!.length + 1));
      out.push(
        `${indent}<h${level}>${renderInlineRunsAsXhtml(headingMatch[2]!.trim())}</h${level}>`,
      );
      continue;
    }

    if (lines.every((l) => /^\s*>\s?/.test(l))) {
      const quoteBody = lines
        .map((l) => renderInlineRunsAsXhtml(l.replace(/^\s*>\s?/, '').trim()))
        .join('<br/>');
      out.push(`${indent}<blockquote><p>${quoteBody}</p></blockquote>`);
      continue;
    }

    if (lines.every((l) => /^\s*[-*+]\s+/.test(l))) {
      const items = lines
        .map(
          (l) =>
            `${indent}  <li>${renderInlineRunsAsXhtml(l.replace(/^\s*[-*+]\s+/, '').trim())}</li>`,
        )
        .join('\n');
      out.push(`${indent}<ul>\n${items}\n${indent}</ul>`);
      continue;
    }

    if (lines.every((l) => /^\s*\d+\.\s+/.test(l))) {
      const items = lines
        .map(
          (l) =>
            `${indent}  <li>${renderInlineRunsAsXhtml(l.replace(/^\s*\d+\.\s+/, '').trim())}</li>`,
        )
        .join('\n');
      out.push(`${indent}<ol>\n${items}\n${indent}</ol>`);
      continue;
    }

    const paragraphHtml = lines.map((l) => renderInlineRunsAsXhtml(l.trim())).join('<br/>');
    out.push(`${indent}<p>${paragraphHtml}</p>`);
  }

  return out.join('\n');
}

export const EXPORT_CJK_SERIF_FONT_STACK =
  '"Noto Serif SC", "Noto Serif TC", "Noto Serif JP", "Noto Serif KR", "Source Han Serif SC", "Songti SC", "Songti TC", "Hiragino Mincho ProN", "AppleMyungjo", "PingFang SC", "PingFang TC", "Hiragino Sans GB", "Apple SD Gothic Neo", "SimSun", "Noto Serif CJK SC", "Noto Serif CJK TC", "Noto Serif CJK JP", "Noto Serif CJK KR", "WenQuanYi Zen Hei", Georgia, serif';
export const EXPORT_MONOSPACE_FONT_STACK = "'SF Mono', Menlo, Consolas, monospace";

export function buildPdfHtmlManuscript(input: {
  title: string;
  chapters: ChapterManuscript[];
  locale?: string;
  labels?: Partial<ExportLocaleLabels>;
  exportScope?: ManuscriptExportScope;
}): string {
  const exportScope = input.exportScope ?? 'public_only';
  const labels = resolveExportLocaleLabels(input.locale, input.labels);
  const bookTitle = input.title.trim() || labels.untitledWork;
  const resolved = resolveChapterEntries(filterExportableChapters(input.chapters, exportScope), {
    locale: input.locale,
    labels: input.labels,
    exportScope,
  });
  const bodyBlocks: string[] = [];
  let currentVolume = '';
  for (const { chapter, heading } of resolved) {
    const volTitle = chapter.volumeTitle?.trim() || '';
    if (volTitle && volTitle !== currentVolume) {
      currentVolume = volTitle;
      bodyBlocks.push(
        `<section class="volume-divider"><h2 class="volume-title">${escapeHtml(volTitle)}</h2></section>`,
      );
    }
    const strippedBody = prepareChapterBodyForExport(chapter.body, chapter.title, exportScope);
    const bodyHtml = markdownToSafeXhtml(strippedBody, '', {
      exportScope,
      frontmatterStripped: true,
    });
    bodyBlocks.push(
      `<article class="chapter"><h3 class="chapter-title">${escapeHtml(heading)}</h3>\n${bodyHtml}</article>`,
    );
  }
  const isCjkLocale = /^(?:zh|ja|ko)/i.test(labels.langTag);
  const fontFamily = isCjkLocale
    ? EXPORT_CJK_SERIF_FONT_STACK
    : 'Georgia, "Noto Serif", "Times New Roman", "Noto Serif SC", "Songti SC", "PingFang SC", "Noto Serif CJK SC", "WenQuanYi Zen Hei", serif';
  const paragraphIndent = isCjkLocale ? '2em' : '0';

  return [
    '<!DOCTYPE html>',
    `<html lang="${escapeHtml(labels.langTag)}">`,
    '<head>',
    '<meta charset="UTF-8" />',
    `<title>${escapeHtml(bookTitle)}</title>`,
    '<style>',
    '@page { size: A4; margin: 22mm 20mm; }',
    `html, body { margin: 0; padding: 0; color: #1f1f1f; background: #ffffff; font-family: ${fontFamily}; font-size: 11.5pt; line-height: 1.85; }`,
    `code, pre { font-family: ${EXPORT_MONOSPACE_FONT_STACK}; }`,
    '.book-header { text-align: center; padding: 24mm 0 16mm; border-bottom: 1px solid #d9d9d9; margin-bottom: 12mm; }',
    '.book-title { margin: 0; font-size: 24pt; font-weight: 700; letter-spacing: 0.04em; }',
    '.volume-divider { page-break-before: always; break-before: page; padding: 14mm 0 6mm; border-bottom: 1px solid #e6e6e6; margin-bottom: 8mm; }',
    '.volume-title { margin: 0; font-size: 16pt; font-weight: 600; color: #333333; break-after: avoid; page-break-after: avoid; }',
    '.chapter { margin-bottom: 12mm; }',
    '.chapter + .chapter { page-break-before: always; break-before: page; }',
    '.chapter-title { margin: 0 0 6mm; font-size: 15pt; font-weight: 600; line-height: 1.4; break-after: avoid; page-break-after: avoid; }',
    `.chapter p { margin: 0 0 3.5mm; text-indent: ${paragraphIndent}; text-align: justify; word-break: break-word; orphans: 2; widows: 2; }`,
    '.chapter blockquote { margin: 4mm 0 4mm 1.5em; padding-left: 1em; border-left: 2px solid #cccccc; color: #444444; }',
    '.chapter blockquote p { text-indent: 0; }',
    '</style>',
    '</head>',
    '<body>',
    `<header class="book-header"><h1 class="book-title">${escapeHtml(bookTitle)}</h1></header>`,
    ...bodyBlocks,
    '</body>',
    '</html>',
  ].join('\n');
}

function resolveDocxEastAsiaFonts(locale?: string): { serif: string; sans: string } {
  const l = (locale ?? '').trim().toLowerCase();
  if (l.startsWith('zh-tw') || l.startsWith('zh-hk'))
    return { serif: 'Songti TC', sans: 'PingFang TC' };
  if (l.startsWith('ja')) return { serif: 'Hiragino Mincho ProN', sans: 'Hiragino Sans' };
  if (l.startsWith('ko')) return { serif: 'AppleMyungjo', sans: 'Apple SD Gothic Neo' };
  return { serif: 'Songti SC', sans: 'PingFang SC' };
}

function buildDocxRunsXml(line: string, eastAsiaSans: string): string {
  return parseInlineMarkdownRuns(line)
    .filter((run) => run.text.length > 0)
    .map((run) => {
      const rPrParts: string[] = [];
      if (run.bold) rPrParts.push('<w:b/>');
      if (run.italic) rPrParts.push('<w:i/>');
      if (run.code)
        rPrParts.push(
          `<w:rFonts w:ascii="Menlo" w:hAnsi="Menlo" w:cs="Consolas" w:eastAsia="${eastAsiaSans}"/>`,
        );
      const rPr = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : '';
      return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(run.text)}</w:t></w:r>`;
    })
    .join('');
}

function headingParagraphXml(
  text: string,
  styleId: 'Heading1' | 'Heading2' | 'Heading3',
  halfPts: number,
): string {
  return `<w:p><w:pPr><w:pStyle w:val="${styleId}"/><w:keepNext/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="${halfPts}"/></w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

function styledParagraphXml(
  line: string,
  eastAsiaSans: string,
  options?: { quote?: boolean },
): string {
  const runsXml = buildDocxRunsXml(line, eastAsiaSans);
  if (!runsXml) return '<w:p/>';
  const pPr = options?.quote ? '<w:pPr><w:ind w:left="720"/></w:pPr>' : '';
  return `<w:p>${pPr}${runsXml}</w:p>`;
}

function buildStylesXml(locale?: string): string {
  const ea = resolveDocxEastAsiaFonts(locale);
  const bodyFonts = `<w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:cs="Georgia" w:eastAsia="${ea.serif}"/>`;
  const headingFonts = `<w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:cs="Georgia" w:eastAsia="${ea.sans}"/>`;
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    `<w:docDefaults><w:rPrDefault><w:rPr>${bodyFonts}</w:rPr></w:rPrDefault></w:docDefaults>`,
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="160" w:line="320" w:lineRule="auto"/></w:pPr><w:rPr>${bodyFonts}<w:sz w:val="22"/></w:rPr></w:style>`,
    `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="180"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr>${headingFonts}<w:b/><w:sz w:val="36"/></w:rPr></w:style>`,
    `<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="140"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr>${headingFonts}<w:b/><w:sz w:val="30"/></w:rPr></w:style>`,
    `<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="100"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr>${headingFonts}<w:b/><w:sz w:val="26"/></w:rPr></w:style>`,
    '</w:styles>',
  ].join('');
}

function buildDocumentXml(chapters: ChapterManuscript[], options?: ManuscriptBuildOptions): string {
  const exportScope = options?.exportScope ?? 'public_only';
  const ea = resolveDocxEastAsiaFonts(options?.locale);
  const resolved = resolveChapterEntries(filterExportableChapters(chapters, exportScope), options);
  const paragraphs: string[] = [];
  let currentVolume = '';

  for (const { chapter, heading } of resolved) {
    const volTitle = chapter.volumeTitle?.trim() || '';
    if (volTitle && volTitle !== currentVolume) {
      currentVolume = volTitle;
      paragraphs.push(headingParagraphXml(volTitle, 'Heading1', 36));
    }
    paragraphs.push(headingParagraphXml(heading, 'Heading2', 30));

    const bodyText = normalizeInlineHtmlToMarkdown(
      prepareChapterBodyForExport(chapter.body, chapter.title, exportScope),
    )
      .replace(/\r\n?/g, '\n')
      .trim();

    if (bodyText) {
      const blocks = bodyText.split(/\n{2,}/);
      for (const block of blocks) {
        const lines = block
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        for (const line of lines) {
          const subHeading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
          if (subHeading) {
            paragraphs.push(headingParagraphXml(subHeading[1]!.trim(), 'Heading3', 26));
          } else if (/^>\s?/.test(line)) {
            paragraphs.push(
              styledParagraphXml(line.replace(/^>\s?/, ''), ea.sans, { quote: true }),
            );
          } else if (/^(?:---+|\*\*\*+|___+)$/.test(line)) {
            paragraphs.push('<w:p/>');
          } else {
            paragraphs.push(styledParagraphXml(line.replace(/^\s*[-*+]\s+/, '• '), ea.sans));
          }
        }
      }
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '<w:body>',
    ...paragraphs,
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>',
    '</w:body>',
    '</w:document>',
  ].join('');
}

function makeCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
}
const CRC_TABLE = makeCrcTable();
const crc32 = (bytes: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};
const writeUint16 = (out: number[], v: number): void => {
  out.push(v & 0xff, (v >>> 8) & 0xff);
};
const writeUint32 = (out: number[], v: number): void => {
  out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
};
const pushBytes = (out: number[], bytes: Uint8Array): void => {
  for (const byte of bytes) out.push(byte);
};
const toArrayBufferView = (bytes: number[]): Uint8Array<ArrayBuffer> => {
  const view = new Uint8Array(new ArrayBuffer(bytes.length));
  view.set(bytes);
  return view;
};
function createZip(files: Array<{ name: string; content: string }>): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const local: number[] = [];
  const central: number[] = [];
  const records: Array<{ nameBytes: Uint8Array; data: Uint8Array; crc: number; offset: number }> =
    [];
  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const data = encoder.encode(file.content);
    const crc = crc32(data);
    const offset = local.length;
    records.push({ nameBytes, data, crc, offset });
    writeUint32(local, 0x04034b50);
    writeUint16(local, 20);
    writeUint16(local, 0x0800);
    writeUint16(local, 0);
    writeUint16(local, 0);
    writeUint16(local, 0);
    writeUint32(local, crc);
    writeUint32(local, data.length);
    writeUint32(local, data.length);
    writeUint16(local, nameBytes.length);
    writeUint16(local, 0);
    pushBytes(local, nameBytes);
    pushBytes(local, data);
  }
  for (const record of records) {
    writeUint32(central, 0x02014b50);
    writeUint16(central, 20);
    writeUint16(central, 20);
    writeUint16(central, 0x0800);
    writeUint16(central, 0);
    writeUint16(central, 0);
    writeUint16(central, 0);
    writeUint32(central, record.crc);
    writeUint32(central, record.data.length);
    writeUint32(central, record.data.length);
    writeUint16(central, record.nameBytes.length);
    writeUint16(central, 0);
    writeUint16(central, 0);
    writeUint16(central, 0);
    writeUint16(central, 0);
    writeUint32(central, 0);
    writeUint32(central, record.offset);
    pushBytes(central, record.nameBytes);
  }
  const centralOffset = local.length;
  const out = [...local, ...central];
  writeUint32(out, 0x06054b50);
  writeUint16(out, 0);
  writeUint16(out, 0);
  writeUint16(out, records.length);
  writeUint16(out, records.length);
  writeUint32(out, central.length);
  writeUint32(out, centralOffset);
  writeUint16(out, 0);
  return toArrayBufferView(out);
}

export function buildDocxPackage(
  chapters: ChapterManuscript[],
  options?: ManuscriptBuildOptions,
): Uint8Array<ArrayBuffer> {
  return createZip([
    {
      name: '[Content_Types].xml',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    },
    {
      name: '_rels/.rels',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    },
    {
      name: 'word/_rels/document.xml.rels',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    },
    { name: 'word/styles.xml', content: buildStylesXml(options?.locale) },
    { name: 'word/document.xml', content: buildDocumentXml(chapters, options) },
  ]);
}
