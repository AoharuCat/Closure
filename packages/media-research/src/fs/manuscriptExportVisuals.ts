import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import {
  exportVisualPreflightReportSchema,
  manuscriptExportVisualBundleSchema,
  manuscriptExportVisualOptionsSchema,
  type ExportVisualPreflightIssue,
  type ExportVisualPreflightReport,
  type ManuscriptExportFormat,
  type ManuscriptExportVisualAssetRef,
  type ManuscriptExportVisualBundle,
  type ManuscriptExportVisualOptions,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  hasPngStealthPayloadSync,
  wipePngMetadataAndStealthSync,
} from '../imageStudio/visualPixelCodec';
import {
  readProjectVisualBindingsFromDisk,
  resolveInlineVisualPathAuthorityByProject,
} from '../imageStudio/visualDiskScanAuthority';
import {
  applyVisualMetadataWipePolicy,
  filterAndSanitizeExportChapters,
  isPublicSafeManuscriptExport,
  recordDeduplicatedPreflightIssue,
  recordPreflightWipeOutcome,
  sanitizePublicManuscriptText,
  stripMarkdownPreservingVisuals,
  validateAndAuthorizeInlineMarkdownImage,
  type InlineVisualAuthorityContext,
  type InlineVisualPathAuthorityEntry,
  type ManuscriptBlock,
  type ManuscriptBookDistributionProfile,
  type ManuscriptExportScope,
  type VisualIllustrationVariant,
} from './manuscriptExportSanitizer';

export {
  filterAndSanitizeExportChapters,
  isPublicSafeManuscriptExport,
  readProjectVisualBindingsFromDisk,
  sanitizePublicManuscriptText,
  stripMarkdownPreservingVisuals,
  type ManuscriptBlock,
  type ManuscriptBookDistributionProfile,
  type ManuscriptExportScope,
  type VisualIllustrationVariant,
};

export type SupportedVisualMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface VisualExportBindingAssetInput {
  readonly assetId: string;
  readonly relativePath: string;
  readonly mimeType?: SupportedVisualMimeType;
  readonly caption?: string;
  readonly variant?: VisualIllustrationVariant;
  readonly width?: number;
  readonly height?: number;
  /** Defaults to true (adopted). Set false to surface unconfirmed draft preflight warning. */
  readonly adopted?: boolean;
  readonly authorOnly?: boolean;
  readonly masqueradeSpoiler?: boolean;
  readonly adultOnly?: boolean;
  readonly blurOverride?: 'auto' | 'force_blur' | 'force_clear';
  readonly settingDriftReason?: string;
}

export interface VisualExportVolumeInput {
  readonly volumeId: string;
  readonly volumeTitle: string;
  readonly chapterIds?: readonly string[];
  readonly cover?: VisualExportBindingAssetInput | null;
}

export interface VisualExportChapterIllustrationInput {
  readonly chapterId: string;
  readonly sceneId?: string;
  readonly passageAnchorHash?: string;
  readonly placement?: 'chapter_header' | 'scene_break' | 'inline_anchor' | 'chapter_footer';
  readonly variant?: VisualIllustrationVariant;
  readonly asset: VisualExportBindingAssetInput;
}

export interface VisualExportCharacterGalleryInput {
  readonly cardId: string;
  readonly name: string;
  readonly summary?: string;
  readonly asset: VisualExportBindingAssetInput;
}

export interface VisualExportAtlasInsertInput {
  readonly mapId: string;
  readonly mapTitle: string;
  readonly asset: VisualExportBindingAssetInput;
}

export interface VisualExportPendingDraftInput {
  readonly proposalId: string;
  readonly title: string;
  readonly targetSubjectKind?: string;
  readonly targetSubjectId?: string;
}

export interface VisualExportProjectBindings {
  readonly cover?: VisualExportBindingAssetInput | null;
  readonly volumes?: readonly VisualExportVolumeInput[];
  readonly chapterIllustrations?: readonly VisualExportChapterIllustrationInput[];
  readonly characterGallery?: readonly VisualExportCharacterGalleryInput[];
  readonly atlasInserts?: readonly VisualExportAtlasInsertInput[];
  readonly climaxChapterIds?: readonly string[];
  readonly pendingDrafts?: readonly VisualExportPendingDraftInput[];
}

export interface ExportChapterInput {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly displayNumber?: string;
  readonly chapterKind?: 'mainline' | 'interlude_bonus' | 'side_story';
  readonly volumeTitle?: string;
  readonly volumeId?: string;
  readonly phaseId?: string;
  readonly distributionMode?:
    | 'public_mainline'
    | 'public_platform'
    | 'public_serialized'
    | 'internal_unlocked';
  readonly canonMemoryPolicy?: 'mainline_canonical' | 'isolated_if_branch' | 'facts_only_sanitized';
  readonly adultOnly?: boolean;
}

export type VisualExportPathAuthorityEntry = InlineVisualPathAuthorityEntry & {
  readonly blurOverride?: 'auto' | 'force_blur' | 'force_clear';
};

export interface BuildExportVisualPreflightInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly authoritativeAllowAdult?: boolean;
  readonly visualPathAuthority?: ReadonlyMap<string, VisualExportPathAuthorityEntry>;
  readonly visualOptions?: Partial<ManuscriptExportVisualOptions>;
  readonly bindings?: VisualExportProjectBindings;
  readonly chapters?: readonly ExportChapterInput[];
  readonly checkedAtMs?: number;
  readonly exportScope?: ManuscriptExportScope;
  readonly bookDistributionProfile?: ManuscriptBookDistributionProfile;
}

export interface ResolvedVisualMediaEntry {
  readonly assetId: string;
  readonly relativePath: string;
  readonly fileName: string;
  readonly mimeType: SupportedVisualMimeType;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly caption?: string;
  readonly variant: VisualIllustrationVariant;
  readonly metadataWiped: boolean;
}

export interface ResolvedVisualBundleResult {
  readonly bundle: ManuscriptExportVisualBundle;
  readonly preflight: ExportVisualPreflightReport;
  readonly mediaByAssetId: ReadonlyMap<string, ResolvedVisualMediaEntry>;
  readonly volumeChapterStarts: ReadonlyMap<string, VisualExportVolumeInput>;
  readonly inlineAuthority?: InlineVisualAuthorityContext;
}

export interface BuildManuscriptVisualExportInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly authoritativeAllowAdult?: boolean;
  readonly visualPathAuthority?: ReadonlyMap<string, VisualExportPathAuthorityEntry>;
  readonly title: string;
  readonly author?: string;
  readonly locale?: string;
  readonly format: ManuscriptExportFormat;
  readonly chapters: readonly ExportChapterInput[];
  readonly visualOptions?: Partial<ManuscriptExportVisualOptions>;
  readonly bindings?: VisualExportProjectBindings;
  readonly checkedAtMs?: number;
  readonly exportScope?: ManuscriptExportScope;
  readonly bookDistributionProfile?: ManuscriptBookDistributionProfile;
}

export interface BuildManuscriptVisualExportResult {
  readonly ok: true;
  readonly format: ManuscriptExportFormat;
  readonly mimeType: string;
  readonly suggestedFileName: string;
  readonly preflight: ExportVisualPreflightReport;
  readonly visualBundle: ManuscriptExportVisualBundle;
  readonly embeddedAssetCount: number;
  readonly buffer?: Buffer;
  readonly text?: string;
  readonly html?: string;
  readonly markdownAssets?: ReadonlyArray<{
    readonly relativePath: string;
    readonly mimeType: SupportedVisualMimeType;
    readonly byteLength: number;
  }>;
}

const LOW_RES_COVER_MIN_WIDTH = 800;
const LOW_RES_COVER_MIN_HEIGHT = 1200;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_TEXT_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf']);
const MAX_VISUAL_FILE_BYTES = 32 * 1024 * 1024;
const DOCX_EMU_PER_PX = 9525;
const DOCX_MAX_WIDTH_EMU = 5_486_400; // 6.0 in
const DOCX_MAX_HEIGHT_EMU = 7_315_200; // 8.0 in

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sanitizeFileSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Strips XML 1.0 §2.2 illegal control chars & lone UTF-16 surrogates, keeping \t\n\r & valid pairs. */
export function stripIllegalXmlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    if (
      c === 0x09 ||
      c === 0x0a ||
      c === 0x0d ||
      (c >= 0x20 && c <= 0xd7ff) ||
      (c >= 0xe000 && c <= 0xfffd)
    ) {
      out += raw[i];
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < raw.length) {
      const n = raw.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) {
        out += raw[i] + raw[i + 1];
        i += 1;
      }
    }
  }
  return out;
}

export function escapeXml(raw: string): string {
  return stripIllegalXmlChars(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeHtml(raw: string): string {
  return stripIllegalXmlChars(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface ExportLocaleLabels {
  readonly langTag: string;
  readonly untitledWork: string;
  readonly anonymousAuthor: string;
  readonly cover: string;
  readonly bookCover: string;
  readonly toc: string;
  readonly characterGallery: string;
  readonly worldAtlas: string;
  readonly illustration: string;
  readonly monoSketchPlate: string;
  readonly monoSketchTag: string;
  readonly captionPrefix: string;
  readonly chapterPrefix: (num: string) => string;
  readonly sideStoryPrefix: (num: string) => string;
}

const EXPORT_LOCALE_TABLE: Readonly<Record<string, ExportLocaleLabels>> = {
  'zh-CN': {
    langTag: 'zh-CN',
    untitledWork: '未命名作品',
    anonymousAuthor: '佚名',
    cover: '封面',
    bookCover: '书封面',
    toc: '目录',
    characterGallery: '人物图鉴',
    worldAtlas: '世界地图与图谱',
    illustration: '插图',
    monoSketchPlate: '单色线稿插图',
    monoSketchTag: '（单色线稿）',
    captionPrefix: '图注：',
    chapterPrefix: (n) => (/^(?:第|番外)/.test(n) ? n : `第${n}章`),
    sideStoryPrefix: (n) => (/^番外/.test(n) ? n : `番外${n}`),
  },
  'zh-TW': {
    langTag: 'zh-TW',
    untitledWork: '未命名作品',
    anonymousAuthor: '佚名',
    cover: '封面',
    bookCover: '書封',
    toc: '目錄',
    characterGallery: '人物圖鑑',
    worldAtlas: '世界地圖與圖譜',
    illustration: '插圖',
    monoSketchPlate: '單色線稿插圖',
    monoSketchTag: '（單色線稿）',
    captionPrefix: '圖註：',
    chapterPrefix: (n) => (/^(?:第|番外)/.test(n) ? n : `第${n}章`),
    sideStoryPrefix: (n) => (/^番外/.test(n) ? n : `番外${n}`),
  },
  'en-US': {
    langTag: 'en-US',
    untitledWork: 'Untitled Work',
    anonymousAuthor: 'Anonymous',
    cover: 'Cover',
    bookCover: 'Book Cover',
    toc: 'Table of Contents',
    characterGallery: 'Character Gallery',
    worldAtlas: 'World Atlas & Maps',
    illustration: 'Illustration',
    monoSketchPlate: 'Monochrome Sketch Plate',
    monoSketchTag: ' (Sketch)',
    captionPrefix: 'Caption: ',
    chapterPrefix: (n) => (/^(?:chapter|ch\.?|extra|side\s+story)/i.test(n) ? n : `Chapter ${n}`),
    sideStoryPrefix: (n) => (/^(?:extra|side\s+story)/i.test(n) ? n : `Extra ${n}`),
  },
  'ja-JP': {
    langTag: 'ja-JP',
    untitledWork: '無題の作品',
    anonymousAuthor: '作者不詳',
    cover: '表紙',
    bookCover: '書籍表紙',
    toc: '目次',
    characterGallery: 'キャラクター図鑑',
    worldAtlas: '世界地図・アトラス',
    illustration: '挿絵',
    monoSketchPlate: 'モノクロ線画挿絵',
    monoSketchTag: '（線画）',
    captionPrefix: 'キャプション：',
    chapterPrefix: (n) => (/^(?:第|番外)/.test(n) ? n : `第${n}章`),
    sideStoryPrefix: (n) => (/^番外/.test(n) ? n : `番外編${n}`),
  },
  'ko-KR': {
    langTag: 'ko-KR',
    untitledWork: '제목 없는 작품',
    anonymousAuthor: '작자 미상',
    cover: '표지',
    bookCover: '책 표지',
    toc: '목차',
    characterGallery: '인물 도감',
    worldAtlas: '세계 지도 및 도표',
    illustration: '삽화',
    monoSketchPlate: '단색 선화 삽화',
    monoSketchTag: ' (선화)',
    captionPrefix: '캡션: ',
    chapterPrefix: (n) => (/^(?:제|외전)/.test(n) ? n : `제${n}장`),
    sideStoryPrefix: (n) => (/^외전/.test(n) ? n : `외전 ${n}`),
  },
  'es-ES': {
    langTag: 'es-ES',
    untitledWork: 'Obra sin título',
    anonymousAuthor: 'Anónimo',
    cover: 'Portada',
    bookCover: 'Portada del libro',
    toc: 'Índice',
    characterGallery: 'Galería de personajes',
    worldAtlas: 'Atlas y mapas del mundo',
    illustration: 'Ilustración',
    monoSketchPlate: 'Ilustración en boceto monocromo',
    monoSketchTag: ' (Boceto)',
    captionPrefix: 'Pie de imagen: ',
    chapterPrefix: (n) => (/^(?:capítulo|cap\.?|extra)/i.test(n) ? n : `Capítulo ${n}`),
    sideStoryPrefix: (n) => (/^extra/i.test(n) ? n : `Extra ${n}`),
  },
  'fr-FR': {
    langTag: 'fr-FR',
    untitledWork: 'Œuvre sans titre',
    anonymousAuthor: 'Anonyme',
    cover: 'Couverture',
    bookCover: 'Couverture du livre',
    toc: 'Table des matières',
    characterGallery: 'Galerie des personnages',
    worldAtlas: 'Atlas et cartes du monde',
    illustration: 'Illustration',
    monoSketchPlate: 'Planche croquis monochrome',
    monoSketchTag: ' (Croquis)',
    captionPrefix: 'Légende : ',
    chapterPrefix: (n) => (/^(?:chapitre|chap\.?|hors-série)/i.test(n) ? n : `Chapitre ${n}`),
    sideStoryPrefix: (n) => (/^hors-série/i.test(n) ? n : `Hors-série ${n}`),
  },
  'de-DE': {
    langTag: 'de-DE',
    untitledWork: 'Unbenanntes Werk',
    anonymousAuthor: 'Unbekannt',
    cover: 'Titelbild',
    bookCover: 'Buchcover',
    toc: 'Inhaltsverzeichnis',
    characterGallery: 'Charaktergalerie',
    worldAtlas: 'Weltatlas & Karten',
    illustration: 'Illustration',
    monoSketchPlate: 'Monochrome Skizzenillustration',
    monoSketchTag: ' (Skizze)',
    captionPrefix: 'Bildunterschrift: ',
    chapterPrefix: (n) => (/^(?:kapitel|kap\.?|extra)/i.test(n) ? n : `Kapitel ${n}`),
    sideStoryPrefix: (n) => (/^extra/i.test(n) ? n : `Extra ${n}`),
  },
  'pt-BR': {
    langTag: 'pt-BR',
    untitledWork: 'Obra sem título',
    anonymousAuthor: 'Anônimo',
    cover: 'Capa',
    bookCover: 'Capa do livro',
    toc: 'Sumário',
    characterGallery: 'Galeria de personagens',
    worldAtlas: 'Atlas e mapas do mundo',
    illustration: 'Ilustração',
    monoSketchPlate: 'Ilustração em esboço monocromático',
    monoSketchTag: ' (Esboço)',
    captionPrefix: 'Legenda: ',
    chapterPrefix: (n) => (/^(?:capítulo|cap\.?|extra)/i.test(n) ? n : `Capítulo ${n}`),
    sideStoryPrefix: (n) => (/^extra/i.test(n) ? n : `Extra ${n}`),
  },
  'ru-RU': {
    langTag: 'ru-RU',
    untitledWork: 'Безымянное произведение',
    anonymousAuthor: 'Автор неизвестен',
    cover: 'Обложка',
    bookCover: 'Обложка книги',
    toc: 'Содержание',
    characterGallery: 'Галерея персонажей',
    worldAtlas: 'Атлас и карты мира',
    illustration: 'Иллюстрация',
    monoSketchPlate: 'Монохромная иллюстрация',
    monoSketchTag: ' (Эскиз)',
    captionPrefix: 'Подпись: ',
    chapterPrefix: (n) => (/^(?:глава|гл\.?|экстра)/i.test(n) ? n : `Глава ${n}`),
    sideStoryPrefix: (n) => (/^экстра/i.test(n) ? n : `Экстра ${n}`),
  },
};

function resolveExportLabels(locale?: string): ExportLocaleLabels {
  if (!locale || !locale.trim()) return EXPORT_LOCALE_TABLE['zh-CN']!;
  const trimmed = locale.trim();
  if (trimmed in EXPORT_LOCALE_TABLE) return EXPORT_LOCALE_TABLE[trimmed]!;
  const lower = trimmed.toLowerCase().replace(/_/g, '-');
  if (lower.startsWith('zh')) {
    return lower.includes('hant') ||
      lower.includes('-tw') ||
      lower.includes('-hk') ||
      lower.includes('-mo')
      ? EXPORT_LOCALE_TABLE['zh-TW']!
      : EXPORT_LOCALE_TABLE['zh-CN']!;
  }
  const primary = lower.split('-')[0];
  for (const key of Object.keys(EXPORT_LOCALE_TABLE)) {
    if (key.toLowerCase().startsWith(`${primary}-`)) {
      return EXPORT_LOCALE_TABLE[key]!;
    }
  }
  return EXPORT_LOCALE_TABLE['en-US']!;
}

function formatChapterDisplayTitle(
  chapter: ExportChapterInput,
  labels: ExportLocaleLabels,
): string {
  const cleanTitle = chapter.title.replace(/^#+\s*/, '').trim();
  const explicitNum = chapter.displayNumber?.trim();
  if (!explicitNum && !chapter.chapterKind) {
    return cleanTitle || chapter.title;
  }
  const isSideStory =
    chapter.chapterKind === 'side_story' ||
    Boolean(explicitNum && /^(?:番外|extra|side\s+story)/i.test(explicitNum));
  const prefix = explicitNum
    ? isSideStory
      ? labels.sideStoryPrefix(explicitNum)
      : labels.chapterPrefix(explicitNum)
    : '';
  if (!prefix) return cleanTitle || chapter.title;
  if (!cleanTitle || cleanTitle === explicitNum || cleanTitle.startsWith(prefix))
    return cleanTitle || prefix;
  if (
    /^(?:第.+章|番外|chapter\s+\d|kapitel\s+\d|chapitre\s+\d|cap[ií]tulo\s+\d|глава\s+\d|제\d+장)/i.test(
      cleanTitle,
    )
  ) {
    return cleanTitle;
  }
  return `${prefix} ${cleanTitle}`;
}

function findInlineClose(
  raw: string,
  start: number,
  delim: '**' | '__' | '*',
  inBold: boolean,
): number {
  for (let p = start; p < raw.length; ) {
    if (raw[p] === '`') {
      const ce = raw.indexOf('`', p + 1);
      p = ce > p + 1 ? ce + 1 : p + 1;
    } else if (delim === '*') {
      if (raw.startsWith('**', p)) {
        const be = !inBold ? findInlineClose(raw, p + 2, '**', true) : -1;
        p = be > p + 2 ? be + 2 : p + 2;
      } else if (raw[p] === '*') return p;
      else p += 1;
    } else if (raw.startsWith(delim, p)) return p;
    else p += 1;
  }
  return -1;
}

function renderInlineXhtmlPass(raw: string, inBold: boolean, inItalic: boolean): string {
  let out = '';
  let plain = 0;
  for (let i = 0; i < raw.length; ) {
    if (raw[i] === '`') {
      const c = raw.indexOf('`', i + 1);
      if (c > i + 1) {
        out += `${escapeXml(raw.slice(plain, i))}<code>${escapeXml(raw.slice(i + 1, c))}</code>`;
        i = plain = c + 1;
        continue;
      }
    } else if (!inBold && (raw.startsWith('**', i) || raw.startsWith('__', i))) {
      const d = raw.slice(i, i + 2) as '**' | '__';
      const c = findInlineClose(raw, i + 2, d, true);
      if (c > i + 2) {
        out += `${escapeXml(raw.slice(plain, i))}<strong>${renderInlineXhtmlPass(raw.slice(i + 2, c), true, inItalic)}</strong>`;
        i = plain = c + 2;
        continue;
      }
      i += 2;
      continue;
    } else if (!inItalic && raw[i] === '*' && !raw.startsWith('**', i)) {
      const c = findInlineClose(raw, i + 1, '*', inBold);
      if (c > i + 1) {
        out += `${escapeXml(raw.slice(plain, i))}<em>${renderInlineXhtmlPass(raw.slice(i + 1, c), inBold, true)}</em>`;
        i = plain = c + 1;
        continue;
      }
    }
    i += 1;
  }
  return out + escapeXml(raw.slice(plain));
}

/** Renders inline Markdown (`**bold**`, `__bold__`, `*italic*`, `` `code` ``) into strictly well-nested XHTML. */
export function renderInlineMarkdownXhtml(raw: string): string {
  return renderInlineXhtmlPass(raw, false, false);
}

interface InlineRunSegment {
  text: string;
  bold?: boolean;
  italic?: boolean;
}

function parseInlineMarkdownRuns(raw: string): InlineRunSegment[] {
  const segments: InlineRunSegment[] = [];
  const tokenRe = /(\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > lastIdx) segments.push({ text: raw.slice(lastIdx, match.index) });
    if (match[2] !== undefined || match[3] !== undefined)
      segments.push({ text: match[2] ?? match[3]!, bold: true });
    else if (match[4] !== undefined) segments.push({ text: match[4], italic: true });
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < raw.length) segments.push({ text: raw.slice(lastIdx) });
  return segments.length > 0 ? segments : [{ text: raw }];
}

function renderDocxInlineRunsXml(raw: string): string {
  return parseInlineMarkdownRuns(raw)
    .map((seg) => {
      const rPr =
        seg.bold || seg.italic
          ? `<w:rPr>${seg.bold ? '<w:b/>' : ''}${seg.italic ? '<w:i/>' : ''}</w:rPr>`
          : '';
      return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(seg.text)}</w:t></w:r>`;
    })
    .join('');
}

export function inferVisualMimeType(
  relativePath: string,
  bytes?: Uint8Array,
): SupportedVisualMimeType | null {
  if (bytes && bytes.length >= 12) {
    if (
      bytes.length >= 8 &&
      Buffer.compare(Buffer.from(bytes.subarray(0, 8)), PNG_SIGNATURE) === 0
    ) {
      return 'image/png';
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      return 'image/jpeg';
    }
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
  }
  const ext = path.extname(relativePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return null;
}

function extForMime(mimeType: SupportedVisualMimeType): string {
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  return 'jpg';
}

/**
 * Pure-Buffer PNG / JPEG / WebP dimension reader (zero native dependencies).
 */
export function parseImageDimensions(
  bytes: Uint8Array,
  mimeType?: SupportedVisualMimeType,
): { width: number; height: number } | null {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const detected = mimeType ?? inferVisualMimeType('', buf);
  if (!detected) return null;

  if (detected === 'image/png') {
    if (buf.length < 24) return null;
    if (buf.subarray(0, 8).compare(PNG_SIGNATURE) !== 0) return null;
    if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (detected === 'image/jpeg') {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7 && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segLen;
    }
    return null;
  }

  if (detected === 'image/webp') {
    if (buf.length < 30) return null;
    if (
      buf.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      buf.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      return null;
    }
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }
  return null;
}

/**
 * Checks whether an image buffer carries PNG text chunks, JPEG APP1/APP13/COM segments, or WebP EXIF/XMP chunks
 * that commonly hold private AI prompts, seeds, or local file paths.
 */
export function hasPrivatePromptMetadata(
  bytes: Uint8Array,
  mimeType: SupportedVisualMimeType,
): boolean {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (mimeType === 'image/png') {
    if (buf.length < 16 || buf.subarray(0, 8).compare(PNG_SIGNATURE) !== 0) return false;
    let offset = 8;
    while (offset + 12 <= buf.length) {
      const len = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
      if (PNG_TEXT_CHUNKS.has(type)) return true;
      const next = offset + 12 + len;
      if (next <= offset || next > buf.length) break;
      offset = next;
    }
    return hasPngStealthPayloadSync(buf);
  }
  if (mimeType === 'image/jpeg') {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      if (marker === 0xe1 || marker === 0xed || marker === 0xfe) return true;
      offset += segLen;
    }
    return false;
  }
  if (mimeType === 'image/webp') {
    if (buf.length < 20 || buf.subarray(0, 4).toString('ascii') !== 'RIFF') return false;
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const tag = buf.subarray(offset, offset + 4).toString('ascii');
      const len = buf.readUInt32LE(offset + 4);
      if (tag === 'EXIF' || tag === 'XMP ') return true;
      const padded = len + (len % 2);
      const next = offset + 8 + padded;
      if (next <= offset || next > buf.length) break;
      offset = next;
    }
    return false;
  }
  return false;
}

/**
 * Losslessly strips private prompt / seed / EXIF / XMP / comment metadata chunks without re-encoding pixels.
 */
export function wipeImagePrivateMetadata(
  bytes: Buffer,
  mimeType: SupportedVisualMimeType,
): { bytes: Buffer; wiped: boolean } {
  if (mimeType === 'image/png') {
    if (bytes.length < 16 || bytes.subarray(0, 8).compare(PNG_SIGNATURE) !== 0) {
      return { bytes, wiped: false };
    }
    try {
      const res = wipePngMetadataAndStealthSync(bytes, { writeNullComment: false });
      return { bytes: res.bytes, wiped: res.wiped || res.stealthCleared };
    } catch {
      return { bytes, wiped: false };
    }
  }

  if (mimeType === 'image/jpeg') {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      return { bytes, wiped: false };
    }
    const kept: Buffer[] = [bytes.subarray(0, 2)];
    let offset = 2;
    let wiped = false;
    while (offset < bytes.length) {
      if (bytes[offset] !== 0xff) {
        kept.push(bytes.subarray(offset));
        break;
      }
      const markerStart = offset;
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) {
        kept.push(bytes.subarray(markerStart));
        break;
      }
      const marker = bytes[offset];
      offset += 1;
      if (marker === 0xda || marker === 0xd9) {
        kept.push(bytes.subarray(markerStart));
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        kept.push(bytes.subarray(markerStart, offset));
        continue;
      }
      if (offset + 2 > bytes.length) {
        kept.push(bytes.subarray(markerStart));
        break;
      }
      const segLen = bytes.readUInt16BE(offset);
      const segEnd = offset + segLen;
      if (segLen < 2 || segEnd > bytes.length) {
        return { bytes, wiped: false };
      }
      if (marker === 0xe1 || marker === 0xed || marker === 0xfe) {
        wiped = true;
      } else {
        kept.push(bytes.subarray(markerStart, segEnd));
      }
      offset = segEnd;
    }
    return wiped ? { bytes: Buffer.concat(kept), wiped: true } : { bytes, wiped: false };
  }

  if (mimeType === 'image/webp') {
    if (
      bytes.length < 20 ||
      bytes.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      bytes.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      return { bytes, wiped: false };
    }
    const chunks: Buffer[] = [];
    let offset = 12;
    let wiped = false;
    while (offset + 8 <= bytes.length) {
      const tag = bytes.subarray(offset, offset + 4).toString('ascii');
      const len = bytes.readUInt32LE(offset + 4);
      const padded = len + (len % 2);
      const next = offset + 8 + padded;
      if (next <= offset || next > bytes.length) {
        return { bytes, wiped: false };
      }
      if (tag === 'EXIF' || tag === 'XMP ') {
        wiped = true;
      } else if (tag === 'VP8X' && len >= 10) {
        const copy = Buffer.from(bytes.subarray(offset, next));
        copy[8] &= ~(0x08 | 0x04); // clear EXIF & XMP flags
        chunks.push(copy);
      } else {
        chunks.push(bytes.subarray(offset, next));
      }
      offset = next;
    }
    if (!wiped) return { bytes, wiped: false };
    const payload = Buffer.concat(chunks);
    const header = Buffer.alloc(12);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(4 + payload.length, 4);
    header.write('WEBP', 8, 'ascii');
    return { bytes: Buffer.concat([header, payload]), wiped: true };
  }

  return { bytes, wiped: false };
}

const FORBIDDEN_VISUAL_BINDING_SEGMENTS = new Set(['.git', '.closure', '.orison']);

function resolveSingleVisualAsset(
  projectPath: string,
  asset: VisualExportBindingAssetInput,
  subjectKind: string,
  subjectId: string,
  options: ManuscriptExportVisualOptions,
  issues: ExportVisualPreflightIssue[],
  counters: { redactedHiddenCount: number; estimatedMediaBytes: number },
  variantOverride?: VisualIllustrationVariant,
  authority?: InlineVisualAuthorityContext,
): { ref: ManuscriptExportVisualAssetRef; media: ResolvedVisualMediaEntry } | null {
  if (!asset || typeof asset !== 'object') return null;
  const skipUnresolved = (messageZh: string): null => {
    issues.push({
      code: 'unresolved_asset_file',
      severity: 'warning',
      subjectKind,
      subjectId,
      messageZh,
      blocking: false,
    });
    return null;
  };
  if (asset.adopted === false) {
    return skipUnresolved(
      `视觉草案「${asset.assetId}」尚未经作者采纳，导出时将自动跳过（不影响文本导出）。`,
    );
  }
  const rawTrimmed = typeof asset.relativePath === 'string' ? asset.relativePath.trim() : '';
  const unixRel = rawTrimmed.replace(/\\/g, '/');
  if (
    !rawTrimmed ||
    unixRel.includes('\0') ||
    path.isAbsolute(rawTrimmed) ||
    /^[a-zA-Z]:/.test(rawTrimmed) ||
    unixRel.startsWith('/')
  ) {
    return skipUnresolved(`视觉资产路径「${String(asset.relativePath ?? '')}」非法，已跳过嵌入。`);
  }
  const rawSegments = unixRel.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    return skipUnresolved(`视觉资产路径「${rawTrimmed}」包含越界目录段，已跳过嵌入。`);
  }
  const normSegments = rawSegments.filter((seg) => seg.length > 0 && seg !== '.');
  if (
    normSegments.length === 0 ||
    normSegments.some((seg) => FORBIDDEN_VISUAL_BINDING_SEGMENTS.has(seg.toLowerCase()))
  ) {
    return skipUnresolved(`视觉资产路径「${rawTrimmed}」指向受保护内部目录或为空，已跳过嵌入。`);
  }
  const normalizedRel = normSegments.join('/');
  const effectiveAuthority: InlineVisualAuthorityContext = authority?.byRelPath
    ? authority
    : {
        ...resolveInlineVisualPathAuthorityByProject(projectPath, authority?.projectId),
        allowAdult: authority?.allowAdult === true,
      };
  const checkAuthEntries = (relKey: string): boolean => {
    const authEntry = effectiveAuthority.byRelPath?.get(relKey) as
      | VisualExportPathAuthorityEntry
      | undefined;
    if (authEntry && authEntry.deletedAt !== null) {
      counters.redactedHiddenCount += 1;
      skipUnresolved(`视觉资产「${asset.assetId}」已软删除，已从导出中剔除。`);
      return false;
    }
    const isAdult = asset.adultOnly === true || authEntry?.rail === 'adult_only';
    if (isAdult && (options.publicOnlyRedaction || effectiveAuthority.allowAdult !== true)) {
      counters.redactedHiddenCount += 1;
      issues.push({
        code: 'adult_rail_asset_blocked',
        severity: 'warning',
        subjectKind,
        subjectId,
        messageZh: `已开启公开脱敏：成人轨资产「${asset.assetId}」已从公开手稿导出中剔除。`,
        blocking: false,
      });
      return false;
    }
    const isForceBlur =
      asset.blurOverride === 'force_blur' || authEntry?.blurOverride === 'force_blur';
    if (isForceBlur && options.publicOnlyRedaction) {
      counters.redactedHiddenCount += 1;
      issues.push({
        code: 'masquerade_spoiler_redacted',
        severity: 'warning',
        subjectKind,
        subjectId,
        messageZh: `已开启公开脱敏：强制模糊保护资产「${asset.assetId}」已从公开手稿导出中剔除。`,
        blocking: false,
      });
      return false;
    }
    return true;
  };
  if (!checkAuthEntries(normalizedRel.toLowerCase())) return null;

  if (options.publicOnlyRedaction && (asset.masqueradeSpoiler || asset.authorOnly)) {
    counters.redactedHiddenCount += 1;
    issues.push({
      code: 'masquerade_spoiler_redacted',
      severity: 'info',
      subjectKind,
      subjectId,
      messageZh: `已开启公开脱敏：涉剧透马甲/作者私密视觉资产「${asset.assetId}」已自动隐藏。`,
      blocking: false,
    });
    return null;
  }

  if (asset.settingDriftReason && asset.settingDriftReason.trim().length > 0) {
    issues.push({
      code: 'setting_drift_detected',
      severity: 'warning',
      subjectKind,
      subjectId,
      messageZh: `视觉资产「${asset.assetId}」存在设定漂移提示：${asset.settingDriftReason.trim()}`,
      blocking: false,
    });
  }

  const absProject = path.resolve(projectPath);
  const absPath = path.resolve(absProject, normalizedRel);
  try {
    assertWithinProject(absProject, absPath);
  } catch {
    return skipUnresolved(`视觉资产路径「${normalizedRel}」越出项目目录，已跳过嵌入。`);
  }
  if (!existsSync(absPath)) {
    return skipUnresolved(`视觉资产文件缺失：「${normalizedRel}」，已跳过嵌入（不影响文本导出）。`);
  }
  let realTarget: string;
  let realRelPosix: string;
  try {
    let cursor = absProject;
    for (const seg of normSegments) {
      cursor = path.join(cursor, seg);
      if (lstatSync(cursor).isSymbolicLink())
        return skipUnresolved(`视觉资产路径「${normalizedRel}」含符号链接，已跳过嵌入。`);
    }
    if (!lstatSync(absPath).isFile())
      return skipUnresolved(`视觉资产「${normalizedRel}」非常规文件，已跳过嵌入。`);
    const realProject = realpathSync(absProject);
    realTarget = realpathSync(absPath);
    const relFromReal = path.relative(realProject, realTarget);
    if (!relFromReal || relFromReal.startsWith('..') || path.isAbsolute(relFromReal)) {
      return skipUnresolved(`视觉资产真实路径越出项目目录：「${normalizedRel}」，已跳过嵌入。`);
    }
    realRelPosix = relFromReal.replace(/\\/g, '/');
    if (
      realRelPosix
        .split('/')
        .some((seg) => FORBIDDEN_VISUAL_BINDING_SEGMENTS.has(seg.toLowerCase()))
    ) {
      return skipUnresolved(`视觉资产真实路径落入受保护目录：「${normalizedRel}」，已跳过嵌入。`);
    }
  } catch {
    return skipUnresolved(`视觉资产路径校验失败：「${normalizedRel}」，已跳过嵌入。`);
  }
  if (
    realRelPosix.toLowerCase() !== normalizedRel.toLowerCase() &&
    !checkAuthEntries(realRelPosix.toLowerCase())
  ) {
    return null;
  }

  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(realTarget);
  } catch {
    return skipUnresolved(`视觉资产文件不可读：「${normalizedRel}」，已跳过嵌入。`);
  }
  if (rawBytes.length === 0 || rawBytes.length > MAX_VISUAL_FILE_BYTES) {
    return skipUnresolved(
      `视觉资产「${normalizedRel}」体积异常（${rawBytes.length} 字节），已跳过嵌入。`,
    );
  }
  const mimeType = asset.mimeType ?? inferVisualMimeType(normalizedRel, rawBytes);
  if (!mimeType) {
    return skipUnresolved(
      `视觉资产「${normalizedRel}」格式不受支持（仅支持 PNG/JPEG/WebP），已跳过嵌入。`,
    );
  }
  const parsedDim = parseImageDimensions(rawBytes, mimeType);
  const width = parsedDim?.width ?? asset.width;
  const height = parsedDim?.height ?? asset.height;
  if (!width || !height || width <= 0 || height <= 0) {
    return skipUnresolved(`无法解析图片「${normalizedRel}」的像素尺寸，已跳过嵌入。`);
  }

  if (Math.max(width, height) > options.maxImageLongEdgePx) {
    issues.push({
      code: 'oversized_image_will_downsample',
      severity: 'info',
      subjectKind,
      subjectId,
      messageZh: `图片「${asset.assetId}」尺寸（${width}×${height}）超过长边上限 ${options.maxImageLongEdgePx}px，导出包已记录降采样建议。`,
      blocking: false,
    });
  }

  const wipeOutcome = applyVisualMetadataWipePolicy({
    rawBytes,
    mimeType,
    options,
    assetId: asset.assetId,
    subjectKind,
    subjectId,
    hasPrivateMeta: hasPrivatePromptMetadata,
    wipePrivateMeta: wipeImagePrivateMetadata,
  });
  counters.redactedHiddenCount += wipeOutcome.redactedHiddenIncrement;
  if (wipeOutcome.issue) issues.push(wipeOutcome.issue);
  if (wipeOutcome.skip) return null;
  const finalBytes = wipeOutcome.bytes;
  const metadataWiped = wipeOutcome.metadataWiped;

  const digest = sha256Hex(finalBytes);
  const ext = extForMime(mimeType);
  const fileName = `${sanitizeFileSegment(asset.assetId, 'visual')}-${digest.slice(0, 8)}.${ext}`;
  const variant: VisualIllustrationVariant = variantOverride ?? asset.variant ?? 'color_cg';

  counters.estimatedMediaBytes += finalBytes.length;

  const ref: ManuscriptExportVisualAssetRef = {
    assetId: asset.assetId,
    relativePath: normalizedRel,
    sha256: digest,
    mimeType,
    width,
    height,
    byteLength: finalBytes.length,
    ...(asset.caption ? { caption: asset.caption } : {}),
    metadataWiped,
  };

  const media: ResolvedVisualMediaEntry = {
    assetId: asset.assetId,
    relativePath: normalizedRel,
    fileName,
    mimeType,
    bytes: finalBytes,
    sha256: digest,
    width,
    height,
    caption: asset.caption,
    variant,
    metadataWiped,
  };

  return { ref, media };
}

function resolveVolumeStartChapterId(
  vol: VisualExportVolumeInput,
  rawChapters: readonly ExportChapterInput[] | undefined,
  allowedChapters: readonly ExportChapterInput[] | undefined,
  takenChapterIds: ReadonlyMap<string, VisualExportVolumeInput>,
): { startChapterId: string | undefined; excludedByChapterFilter: boolean } {
  const explicitIds = Array.isArray(vol.chapterIds)
    ? vol.chapterIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
    : [];
  if (explicitIds.length > 0) {
    if (!allowedChapters) {
      return {
        startChapterId: explicitIds.find((id) => !takenChapterIds.has(id)) ?? explicitIds[0],
        excludedByChapterFilter: false,
      };
    }
    const idSet = new Set(explicitIds);
    const hit = allowedChapters.find((c) => idSet.has(c.id) && !takenChapterIds.has(c.id));
    if (hit) return { startChapterId: hit.id, excludedByChapterFilter: false };
    return {
      startChapterId: undefined,
      excludedByChapterFilter: !allowedChapters.some((c) => idSet.has(c.id)),
    };
  }
  if (!allowedChapters) return { startChapterId: undefined, excludedByChapterFilter: false };
  const normVolId = typeof vol.volumeId === 'string' ? vol.volumeId.trim().toLowerCase() : '';
  const matchesMetaId = (c: ExportChapterInput): boolean => {
    const rawMeta = c.volumeId ?? c.phaseId;
    return typeof rawMeta === 'string' && rawMeta.trim().toLowerCase() === normVolId;
  };
  if (normVolId) {
    const byMetaId = allowedChapters.find((c) => !takenChapterIds.has(c.id) && matchesMetaId(c));
    if (byMetaId) return { startChapterId: byMetaId.id, excludedByChapterFilter: false };
    if (allowedChapters.some(matchesMetaId))
      return { startChapterId: undefined, excludedByChapterFilter: false };
    if (rawChapters?.some(matchesMetaId))
      return { startChapterId: undefined, excludedByChapterFilter: true };
  }
  const normTitle = typeof vol.volumeTitle === 'string' ? vol.volumeTitle.trim() : '';
  const matchesTitle = (c: ExportChapterInput): boolean =>
    typeof c.volumeTitle === 'string' && c.volumeTitle.trim() === normTitle;
  if (normTitle) {
    const byTitle = allowedChapters.find((c) => !takenChapterIds.has(c.id) && matchesTitle(c));
    if (byTitle) return { startChapterId: byTitle.id, excludedByChapterFilter: false };
    if (allowedChapters.some(matchesTitle))
      return { startChapterId: undefined, excludedByChapterFilter: false };
    if (rawChapters?.some(matchesTitle))
      return { startChapterId: undefined, excludedByChapterFilter: true };
  }
  return { startChapterId: undefined, excludedByChapterFilter: false };
}

/**
 * Resolves all adopted visual bindings for a manuscript export, validates against
 * `manuscriptExportVisualBundleSchema` & `exportVisualPreflightReportSchema`, and returns
 * the preflight report alongside metadata-wiped media buffers ready for packaging.
 */
export function resolveManuscriptVisualBundle(
  input: BuildExportVisualPreflightInput,
): ResolvedVisualBundleResult {
  const parsedOptions = manuscriptExportVisualOptionsSchema.parse(input.visualOptions ?? {});
  const publicSafe = isPublicSafeManuscriptExport({
    projectPath: input.projectPath,
    exportScope: input.exportScope,
    bookDistributionProfile: input.bookDistributionProfile,
    publicOnlyRedaction: parsedOptions.publicOnlyRedaction,
  });
  const options: ManuscriptExportVisualOptions =
    publicSafe && !parsedOptions.publicOnlyRedaction
      ? { ...parsedOptions, publicOnlyRedaction: true }
      : parsedOptions;
  const bindings = input.bindings ?? readProjectVisualBindingsFromDisk(input.projectPath);
  const effectiveAllowAdult = options.publicOnlyRedaction
    ? false
    : (input.authoritativeAllowAdult ?? !publicSafe);
  const lookedUpAuthority = input.visualPathAuthority
    ? { projectId: input.projectId, byRelPath: input.visualPathAuthority }
    : resolveInlineVisualPathAuthorityByProject(input.projectPath, input.projectId);
  const inlineAuthority: InlineVisualAuthorityContext = {
    ...(lookedUpAuthority.projectId ? { projectId: lookedUpAuthority.projectId } : {}),
    allowAdult: effectiveAllowAdult,
    byRelPath: lookedUpAuthority.byRelPath,
  };
  const checkedAtMs = input.checkedAtMs ?? Date.now();
  const issues: ExportVisualPreflightIssue[] = [];
  const counters = { redactedHiddenCount: 0, estimatedMediaBytes: 0 };
  const mediaByAssetId = new Map<string, ResolvedVisualMediaEntry>();
  const volumeChapterStarts = new Map<string, VisualExportVolumeInput>();
  const allowedChapters =
    input.chapters !== undefined
      ? filterAndSanitizeExportChapters(input.chapters, {
          projectPath: input.projectPath,
          exportScope: input.exportScope,
          bookDistributionProfile: input.bookDistributionProfile,
          publicOnlyRedaction: options.publicOnlyRedaction,
        })
      : undefined;
  const allowedChapterIds = allowedChapters ? new Set(allowedChapters.map((c) => c.id)) : undefined;

  // 1. Unconfirmed pending visual drafts warning (never blocks plain-text export)
  for (const draft of Array.isArray(bindings.pendingDrafts) ? bindings.pendingDrafts : []) {
    if (!draft || typeof draft !== 'object') continue;
    issues.push({
      code: 'unresolved_asset_file',
      severity: 'warning',
      subjectKind: draft.targetSubjectKind ?? 'proposal',
      subjectId: draft.targetSubjectId ?? draft.proposalId,
      messageZh: `存在尚未确认的视觉草案「${draft.title}」（${draft.proposalId}），本次导出仅包含已采纳正式图。`,
      blocking: false,
    });
  }

  // 2. Book cover
  let coverRef: ManuscriptExportVisualAssetRef | null = null;
  let coverDimensions: { width: number; height: number } | null = null;
  if (options.includeCover) {
    if (bindings.cover) {
      const resolved = resolveSingleVisualAsset(
        input.projectPath,
        bindings.cover,
        'project',
        'book_cover',
        options,
        issues,
        counters,
        undefined,
        inlineAuthority,
      );
      if (resolved) {
        coverRef = resolved.ref;
        coverDimensions = { width: resolved.media.width, height: resolved.media.height };
        mediaByAssetId.set(resolved.media.assetId, resolved.media);
        if (
          resolved.media.width < LOW_RES_COVER_MIN_WIDTH ||
          resolved.media.height < LOW_RES_COVER_MIN_HEIGHT
        ) {
          issues.push({
            code: 'low_res_cover_recommend_upscale',
            severity: 'warning',
            subjectKind: 'project',
            subjectId: resolved.media.assetId,
            messageZh: `书封面分辨率为 ${resolved.media.width}×${resolved.media.height}，低于建议出版分辨率（≥800×1200），建议超分升级后再发布。`,
            blocking: false,
          });
        }
      }
    } else {
      issues.push({
        code: 'missing_book_cover',
        severity: 'warning',
        subjectKind: 'project',
        subjectId: 'book_cover',
        messageZh: '当前项目尚未设置书封面，导出将跳过封面页（不影响纯文本内容导出）。',
        blocking: false,
      });
    }
  }

  // 3. Volume covers (prefer first surviving chapter in vol.chapterIds, fallback to chapter volumeId/phaseId/volumeTitle)
  const volumes = Array.isArray(bindings.volumes)
    ? bindings.volumes.filter((v): v is VisualExportVolumeInput =>
        Boolean(v && typeof v === 'object' && !Array.isArray(v)),
      )
    : [];
  const resolvedVolumeCovers: Array<{
    volumeId: string;
    volumeTitle: string;
    asset: ManuscriptExportVisualAssetRef;
  }> = [];
  let activeVolumeTotal = 0;
  for (let volIdx = 0; volIdx < volumes.length; volIdx += 1) {
    const rawVol = volumes[volIdx]!;
    const safeVolumeId =
      typeof rawVol.volumeId === 'string' && rawVol.volumeId.trim()
        ? rawVol.volumeId
        : `volume-${volIdx + 1}`;
    const safeVolumeTitle =
      typeof rawVol.volumeTitle === 'string' && rawVol.volumeTitle.trim()
        ? rawVol.volumeTitle
        : safeVolumeId;
    const vol: VisualExportVolumeInput =
      safeVolumeId === rawVol.volumeId && safeVolumeTitle === rawVol.volumeTitle
        ? rawVol
        : { ...rawVol, volumeId: safeVolumeId, volumeTitle: safeVolumeTitle };
    const { startChapterId, excludedByChapterFilter } = resolveVolumeStartChapterId(
      rawVol,
      input.chapters,
      allowedChapters,
      volumeChapterStarts,
    );
    if (excludedByChapterFilter) continue;
    activeVolumeTotal += 1;
    if (startChapterId) volumeChapterStarts.set(startChapterId, vol);
    if (!options.includeVolumeCovers) continue;
    if (!vol.cover) {
      issues.push({
        code: 'missing_volume_cover',
        severity: 'warning',
        subjectKind: 'volume',
        subjectId: safeVolumeId,
        messageZh: `分卷「${safeVolumeTitle}」尚未设置卷封面，导出将跳过该卷扉页。`,
        blocking: false,
      });
      continue;
    }
    const resolved = resolveSingleVisualAsset(
      input.projectPath,
      vol.cover,
      'volume',
      safeVolumeId,
      options,
      issues,
      counters,
      undefined,
      inlineAuthority,
    );
    if (resolved) {
      resolvedVolumeCovers.push({
        volumeId: safeVolumeId,
        volumeTitle: safeVolumeTitle,
        asset: resolved.ref,
      });
      mediaByAssetId.set(resolved.media.assetId, resolved.media);
    }
  }

  // 4. Chapter & scene illustrations (color_cg / mono_sketch_plate)
  const resolvedChapterIllustrations: Array<{
    chapterId: string;
    sceneId?: string;
    passageAnchorHash?: string;
    placement: 'chapter_header' | 'scene_break' | 'inline_anchor' | 'chapter_footer';
    asset: ManuscriptExportVisualAssetRef;
  }> = [];
  let chapterIllustrationCount = 0;
  let sceneIllustrationCount = 0;
  const illustratedChapterIds = new Set<string>();

  for (const item of Array.isArray(bindings.chapterIllustrations)
    ? bindings.chapterIllustrations
    : []) {
    if (!item || typeof item !== 'object') continue;
    if (allowedChapterIds && !allowedChapterIds.has(item.chapterId)) continue;
    const isScene = Boolean(item.sceneId);
    if (isScene && !options.includeSceneIllustrations) continue;
    if (!isScene && !options.includeChapterIllustrations) continue;
    const resolved = resolveSingleVisualAsset(
      input.projectPath,
      item.asset,
      isScene ? 'scene' : 'chapter',
      item.sceneId ?? item.chapterId,
      options,
      issues,
      counters,
      item.variant,
      inlineAuthority,
    );
    if (resolved) {
      resolvedChapterIllustrations.push({
        chapterId: item.chapterId,
        ...(item.sceneId ? { sceneId: item.sceneId } : {}),
        ...(item.passageAnchorHash ? { passageAnchorHash: item.passageAnchorHash } : {}),
        placement: item.placement ?? (isScene ? 'scene_break' : 'chapter_header'),
        asset: resolved.ref,
      });
      mediaByAssetId.set(resolved.media.assetId, resolved.media);
      illustratedChapterIds.add(item.chapterId);
      if (isScene) sceneIllustrationCount += 1;
      else chapterIllustrationCount += 1;
    }
  }

  // Check climax chapters missing adopted illustration (non-blocking)
  if (options.includeChapterIllustrations || options.includeSceneIllustrations) {
    const chapterTitleMap = new Map((allowedChapters ?? []).map((c) => [c.id, c.title]));
    for (const climaxId of bindings.climaxChapterIds ?? []) {
      if (allowedChapterIds && !allowedChapterIds.has(climaxId)) continue;
      if (!illustratedChapterIds.has(climaxId)) {
        const label = chapterTitleMap.get(climaxId) ?? climaxId;
        issues.push({
          code: 'setting_drift_detected',
          severity: 'warning',
          subjectKind: 'chapter',
          subjectId: climaxId,
          messageZh: `高潮章节「${label}」暂无已采纳插图，建议补充彩插或单色线稿板以强化阅读节奏（不阻断文本导出）。`,
          blocking: false,
        });
      }
    }
  }

  // 5. Optional character gallery
  const resolvedGallery: Array<{
    cardId: string;
    name: string;
    summary?: string;
    asset: ManuscriptExportVisualAssetRef;
  }> = [];
  if (options.includeCharacterGallery) {
    for (const entry of Array.isArray(bindings.characterGallery) ? bindings.characterGallery : []) {
      if (!entry || typeof entry !== 'object') continue;
      const resolved = resolveSingleVisualAsset(
        input.projectPath,
        entry.asset,
        'character',
        entry.cardId,
        options,
        issues,
        counters,
        undefined,
        inlineAuthority,
      );
      if (resolved) {
        resolvedGallery.push({
          cardId: entry.cardId,
          name: entry.name,
          ...(entry.summary ? { summary: entry.summary } : {}),
          asset: resolved.ref,
        });
        mediaByAssetId.set(resolved.media.assetId, resolved.media);
      }
    }
  }

  // 6. Optional atlas inserts
  const resolvedAtlas: Array<{
    mapId: string;
    mapTitle: string;
    asset: ManuscriptExportVisualAssetRef;
  }> = [];
  if (options.includeAtlasInserts) {
    for (const entry of Array.isArray(bindings.atlasInserts) ? bindings.atlasInserts : []) {
      if (!entry || typeof entry !== 'object') continue;
      const resolved = resolveSingleVisualAsset(
        input.projectPath,
        entry.asset,
        'atlas_map',
        entry.mapId,
        options,
        issues,
        counters,
        undefined,
        inlineAuthority,
      );
      if (resolved) {
        resolvedAtlas.push({ mapId: entry.mapId, mapTitle: entry.mapTitle, asset: resolved.ref });
        mediaByAssetId.set(resolved.media.assetId, resolved.media);
      }
    }
  }

  const hasBlockingIssue = issues.some((i) => i.blocking);
  const preflight = exportVisualPreflightReportSchema.parse({
    checkedAtMs,
    readyToExport: !hasBlockingIssue,
    hasCover: coverRef !== null,
    coverDimensions,
    volumeCoverCoverage: {
      covered: resolvedVolumeCovers.length,
      total: activeVolumeTotal,
    },
    chapterIllustrationCount,
    sceneIllustrationCount,
    characterGalleryCount: resolvedGallery.length,
    atlasInsertCount: resolvedAtlas.length,
    redactedHiddenCount: counters.redactedHiddenCount,
    estimatedMediaBytes: counters.estimatedMediaBytes,
    issues,
  });

  const bundle = manuscriptExportVisualBundleSchema.parse({
    options,
    cover: coverRef,
    volumeCovers: resolvedVolumeCovers,
    chapterIllustrations: resolvedChapterIllustrations,
    characterGallery: resolvedGallery,
    atlasInserts: resolvedAtlas,
    preflight,
  });

  return { bundle, preflight, mediaByAssetId, volumeChapterStarts, inlineAuthority };
}

/**
 * Pre-export visual preflight check (non-blocking for plain-text export).
 */
export function buildExportVisualPreflightReport(
  input: BuildExportVisualPreflightInput,
): ExportVisualPreflightReport {
  return resolveManuscriptVisualBundle(input).preflight;
}

function resolveInlineMarkdownImage(
  projectPath: string,
  src: string,
  alt: string,
  variant: VisualIllustrationVariant,
  options: ManuscriptExportVisualOptions,
  inlineCache: Map<string, ResolvedVisualMediaEntry>,
  audit?: { resolved: ResolvedVisualBundleResult; chapterId: string },
): ResolvedVisualMediaEntry | null {
  let authority = audit?.resolved.inlineAuthority;
  if (!authority || !authority.byRelPath) {
    const lookedUp = resolveInlineVisualPathAuthorityByProject(projectPath, authority?.projectId);
    authority = {
      ...(lookedUp.projectId ? { projectId: lookedUp.projectId } : {}),
      allowAdult: authority?.allowAdult === true,
      byRelPath: lookedUp.byRelPath,
    };
  }
  const validation = validateAndAuthorizeInlineMarkdownImage({
    projectPath,
    src,
    options,
    authority,
    chapterId: audit?.chapterId,
  });
  if (!validation.ok) {
    if (audit && (validation.redactedHiddenIncrement > 0 || validation.issue)) {
      recordDeduplicatedPreflightIssue(
        [audit.resolved.preflight, audit.resolved.bundle.preflight],
        validation.redactedHiddenIncrement,
        validation.issue,
      );
    }
    return null;
  }
  const cleaned = validation.normalizedRel;
  if (options.publicOnlyRedaction) {
    const lexKey = cleaned.toLowerCase();
    const realRel = path
      .relative(realpathSync(path.resolve(projectPath)), validation.absPath)
      .replace(/\\/g, '/')
      .toLowerCase();
    const lexAuth = authority.byRelPath?.get(lexKey) as VisualExportPathAuthorityEntry | undefined;
    const realAuth =
      realRel !== lexKey
        ? (authority.byRelPath?.get(realRel) as VisualExportPathAuthorityEntry | undefined)
        : undefined;
    const forceBlurAuth =
      lexAuth?.blurOverride === 'force_blur'
        ? lexAuth
        : realAuth?.blurOverride === 'force_blur'
          ? realAuth
          : undefined;
    if (forceBlurAuth) {
      if (audit) {
        recordDeduplicatedPreflightIssue(
          [audit.resolved.preflight, audit.resolved.bundle.preflight],
          1,
          {
            code: 'masquerade_spoiler_redacted',
            severity: 'warning',
            subjectKind: 'chapter',
            subjectId: audit.chapterId,
            messageZh: `已开启公开脱敏：强制模糊保护内联插图「${cleaned}」（${forceBlurAuth.assetId}）已从公开手稿导出中剔除。`,
            blocking: false,
          },
        );
      }
      return null;
    }
  }
  const cached = inlineCache.get(cleaned);
  if (cached) return cached;
  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(validation.absPath);
  } catch {
    return null;
  }
  if (rawBytes.length === 0 || rawBytes.length > MAX_VISUAL_FILE_BYTES) return null;
  const mimeType = inferVisualMimeType(cleaned, rawBytes);
  if (!mimeType) return null;
  const dim = parseImageDimensions(rawBytes, mimeType);
  if (!dim) return null;
  const wipeOutcome = applyVisualMetadataWipePolicy({
    rawBytes,
    mimeType,
    options,
    assetId: cleaned,
    subjectKind: 'chapter',
    subjectId: audit?.chapterId ?? cleaned,
    hasPrivateMeta: hasPrivatePromptMetadata,
    wipePrivateMeta: wipeImagePrivateMetadata,
  });
  if (audit && wipeOutcome.issue && (wipeOutcome.skip || wipeOutcome.issue.severity !== 'info')) {
    const alreadyRecorded = audit.resolved.preflight.issues.some(
      (i) =>
        i.code === wipeOutcome.issue!.code &&
        i.subjectId === wipeOutcome.issue!.subjectId &&
        i.messageZh === wipeOutcome.issue!.messageZh,
    );
    if (!alreadyRecorded) {
      recordPreflightWipeOutcome(
        [audit.resolved.preflight, audit.resolved.bundle.preflight],
        wipeOutcome,
      );
    }
  }
  if (wipeOutcome.skip) return null;
  const finalBytes = wipeOutcome.bytes;
  const metadataWiped = wipeOutcome.metadataWiped;
  const digest = sha256Hex(finalBytes);
  const ext = extForMime(mimeType);
  const assetId = `inline-${digest.slice(0, 12)}`;
  const entry: ResolvedVisualMediaEntry = {
    assetId,
    relativePath: cleaned,
    fileName: `${assetId}.${ext}`,
    mimeType,
    bytes: finalBytes,
    sha256: digest,
    width: dim.width,
    height: dim.height,
    caption: alt || undefined,
    variant,
    metadataWiped,
  };
  inlineCache.set(cleaned, entry);
  return entry;
}

function renderFigureHtml(
  media: ResolvedVisualMediaEntry,
  imgSrc: string,
  captionOverride?: string,
  labels: ExportLocaleLabels = EXPORT_LOCALE_TABLE['zh-CN']!,
): string {
  const captionText = captionOverride ?? media.caption ?? '';
  const variantClass = media.variant === 'mono_sketch_plate' ? 'mono-sketch-plate' : 'color-cg';
  const badgeText =
    media.variant === 'mono_sketch_plate' ? labels.monoSketchPlate : labels.illustration;
  const alt = escapeHtml(captionText || badgeText);
  const figCaption = captionText ? `<figcaption>${escapeHtml(captionText)}</figcaption>` : '';
  return `<figure class="illustration ${variantClass}" data-variant="${media.variant}"><img src="${escapeHtml(imgSrc)}" alt="${alt}"/>${figCaption}</figure>`;
}

/**
 * Builds a standards-compliant EPUB 3 ZIP archive using existing `jszip`:
 * - Uncompressed `mimetype` ('application/epub+zip') first
 * - `META-INF/container.xml`
 * - `OEBPS/content.opf`, `OEBPS/nav.xhtml`, `OEBPS/styles/manuscript.css`
 * - `OEBPS/cover.xhtml`, `OEBPS/volume-*.xhtml`, `OEBPS/chapter-*.xhtml`, optional gallery/atlas
 * - `OEBPS/images/*` lossless media resources (private prompt metadata wiped per options)
 */
export async function buildEpub3ManuscriptBuffer(input: {
  projectPath: string;
  title: string;
  author?: string;
  locale?: string;
  chapters: readonly ExportChapterInput[];
  resolved: ResolvedVisualBundleResult;
  exportScope?: ManuscriptExportScope;
  bookDistributionProfile?: ManuscriptBookDistributionProfile;
}): Promise<{ buffer: Buffer; embeddedAssetCount: number }> {
  const zip = new JSZip();
  const labels = resolveExportLabels(input.locale);
  const { bundle, mediaByAssetId, volumeChapterStarts } = input.resolved;
  const effectiveChapters = filterAndSanitizeExportChapters(input.chapters, {
    projectPath: input.projectPath,
    exportScope: input.exportScope,
    bookDistributionProfile: input.bookDistributionProfile,
    publicOnlyRedaction: bundle.options.publicOnlyRedaction,
  });
  const bookTitle = input.title.trim() || labels.untitledWork;
  const author = input.author?.trim() || labels.anonymousAuthor;
  const bookUuid = `urn:uuid:${sha256Hex(Buffer.from(`${bookTitle}:${effectiveChapters.length}`)).slice(0, 32)}`;
  const modifiedIso = new Date(bundle.preflight.checkedAtMs)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');

  // 1. EPUB 3 OCF spec: uncompressed mimetype file FIRST
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });

  // 2. META-INF/container.xml
  zip.file(
    'META-INF/container.xml',
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
      '  <rootfiles>',
      '    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>',
      '  </rootfiles>',
      '</container>',
    ].join('\n'),
  );

  // 3. Shared stylesheet
  zip.file(
    'OEBPS/styles/manuscript.css',
    [
      'body { font-family: "Noto Serif SC", "Noto Serif TC", "Noto Serif JP", "Noto Serif KR", "Source Han Serif SC", "Songti SC", "Songti TC", "Hiragino Mincho ProN", "AppleMyungjo", "PingFang SC", "PingFang TC", "Hiragino Sans GB", "Apple SD Gothic Neo", "SimSun", "Noto Serif CJK SC", "WenQuanYi Zen Hei", "Noto Sans CJK SC", "WenQuanYi Micro Hei", Georgia, serif; line-height: 1.85; color: #18181b; margin: 1.2em; }',
      'code, pre { font-family: "SF Mono", Menlo, Consolas, monospace; }',
      'h1 { font-size: 1.5em; text-align: center; margin: 1.2em 0 1em; page-break-after: avoid; }',
      'h2 { font-size: 1.25em; margin: 1.2em 0 0.7em; page-break-after: avoid; }',
      'p { margin: 0 0 0.85em; text-indent: 2em; }',
      '.cover-page, .volume-cover-page { text-align: center; page-break-after: always; }',
      '.cover-page img, .volume-cover-page img { max-width: 100%; max-height: 88vh; height: auto; display: block; margin: 0 auto; }',
      'figure.illustration { margin: 1.4em auto; text-align: center; page-break-inside: avoid; }',
      'figure.illustration img { max-width: 100%; height: auto; display: block; margin: 0 auto; border-radius: 3px; }',
      'figure.illustration.mono-sketch-plate img { filter: grayscale(100%) contrast(1.06); border: 1px solid #d4d4d8; padding: 4px; background: #fafaf9; }',
      'figcaption { font-size: 0.88em; color: #52525b; margin-top: 0.5em; text-indent: 0; }',
      '.gallery-card { margin: 1.2em 0; page-break-inside: avoid; }',
      'hr { border: 0; border-top: 1px solid #d4d4d8; margin: 1.6em auto; width: 40%; }',
    ].join('\n'),
  );

  const manifestItems: Array<{ id: string; href: string; mediaType: string; properties?: string }> =
    [
      { id: 'style', href: 'styles/manuscript.css', mediaType: 'text/css' },
      { id: 'nav', href: 'nav.xhtml', mediaType: 'application/xhtml+xml', properties: 'nav' },
    ];
  const spineIds: string[] = [];
  const navEntries: Array<{ href: string; label: string }> = [];
  const embeddedMediaIds = new Map<string, { manifestId: string; href: string }>();
  const inlineImageCache = new Map<string, ResolvedVisualMediaEntry>();

  const registerMedia = (media: ResolvedVisualMediaEntry, isCover = false): string => {
    const existing = embeddedMediaIds.get(media.assetId);
    if (existing) return existing.href;
    const href = `images/${media.fileName}`;
    const manifestId = isCover ? 'cover-image' : `img-${embeddedMediaIds.size + 1}`;
    zip.file(`OEBPS/${href}`, media.bytes, { binary: true });
    manifestItems.push({
      id: manifestId,
      href,
      mediaType: media.mimeType,
      ...(isCover ? { properties: 'cover-image' } : {}),
    });
    embeddedMediaIds.set(media.assetId, { manifestId, href });
    return href;
  };

  const wrapXhtml = (pageTitle: string, bodyContent: string): string =>
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE html>',
      `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(labels.langTag)}" lang="${escapeXml(labels.langTag)}">`,
      '<head>',
      '  <meta charset="utf-8"/>',
      `  <title>${escapeXml(pageTitle)}</title>`,
      '  <link rel="stylesheet" type="text/css" href="styles/manuscript.css"/>',
      '</head>',
      `<body>${bodyContent}</body>`,
      '</html>',
    ].join('\n');

  // 4. Book cover page
  if (bundle.cover) {
    const coverMedia = mediaByAssetId.get(bundle.cover.assetId);
    if (coverMedia) {
      const href = registerMedia(coverMedia, true);
      const caption = coverMedia.caption ? `<p>${escapeXml(coverMedia.caption)}</p>` : '';
      zip.file(
        'OEBPS/cover.xhtml',
        wrapXhtml(
          `${bookTitle} - ${labels.cover}`,
          `<section class="cover-page" epub:type="cover"><img src="${escapeXml(href)}" alt="${escapeXml(bookTitle)}"/><h1>${escapeXml(bookTitle)}</h1>${caption}</section>`,
        ),
      );
      manifestItems.push({
        id: 'cover-page',
        href: 'cover.xhtml',
        mediaType: 'application/xhtml+xml',
      });
      spineIds.push('cover-page');
      navEntries.push({ href: 'cover.xhtml', label: labels.cover });
    }
  }

  // Index volume covers by volumeId & chapter illustrations by chapterId
  const volumeCoverById = new Map(bundle.volumeCovers.map((v) => [v.volumeId, v]));
  const emittedVolumes = new Set<string>();
  const illusByChapter = new Map<string, (typeof bundle.chapterIllustrations)[number][]>();
  for (const item of bundle.chapterIllustrations) {
    const list = illusByChapter.get(item.chapterId) ?? [];
    list.push(item);
    illusByChapter.set(item.chapterId, list);
  }

  const emitVolumeCoverPage = (
    volIndex: number,
    volumeId: string,
    volumeTitle: string,
  ): boolean => {
    const vc = volumeCoverById.get(volumeId);
    if (!vc || emittedVolumes.has(volumeId)) return false;
    const media = mediaByAssetId.get(vc.asset.assetId);
    if (!media) return false;
    emittedVolumes.add(volumeId);
    const imgHref = registerMedia(media, false);
    const pageHref = `volume-${volIndex}.xhtml`;
    const pageId = `volume-${volIndex}`;
    const caption = media.caption ? `<figcaption>${escapeXml(media.caption)}</figcaption>` : '';
    zip.file(
      `OEBPS/${pageHref}`,
      wrapXhtml(
        volumeTitle,
        `<section class="volume-cover-page" epub:type="part"><figure class="illustration"><img src="${escapeXml(imgHref)}" alt="${escapeXml(volumeTitle)}"/>${caption}</figure><h1>${escapeXml(volumeTitle)}</h1></section>`,
      ),
    );
    manifestItems.push({ id: pageId, href: pageHref, mediaType: 'application/xhtml+xml' });
    spineIds.push(pageId);
    navEntries.push({ href: pageHref, label: volumeTitle });
    return true;
  };

  // 5. Chapters + volume dividers + illustrations
  const preserveInlineImages =
    bundle.options.includeChapterIllustrations || bundle.options.includeSceneIllustrations;
  let volCounter = 1;
  let lastInlineVolumeTitle = '';
  for (let i = 0; i < effectiveChapters.length; i += 1) {
    const chapter = effectiveChapters[i];
    const displayTitle = formatChapterDisplayTitle(chapter, labels);
    const volStart = volumeChapterStarts.get(chapter.id);
    if (volStart && emitVolumeCoverPage(volCounter, volStart.volumeId, volStart.volumeTitle)) {
      volCounter += 1;
      lastInlineVolumeTitle = volStart.volumeTitle;
    }

    const chapterIllus = illusByChapter.get(chapter.id) ?? [];
    const headerIllus = chapterIllus.filter((x) => x.placement === 'chapter_header');
    const midIllus = chapterIllus.filter(
      (x) => x.placement === 'scene_break' || x.placement === 'inline_anchor',
    );
    const footerIllus = chapterIllus.filter((x) => x.placement === 'chapter_footer');

    const { blocks } = stripMarkdownPreservingVisuals(chapter.body, {
      preserveImages: preserveInlineImages,
      stripLeadingTitle: chapter.title,
      preserveInlineFormatting: true,
    });

    const htmlParts: string[] = [];
    const inlineVolume = chapter.volumeTitle?.trim() || '';
    if (inlineVolume && inlineVolume !== lastInlineVolumeTitle) {
      lastInlineVolumeTitle = inlineVolume;
      htmlParts.push(`<p class="volume-heading"><strong>${escapeXml(inlineVolume)}</strong></p>`);
    }
    htmlParts.push(`<h1>${escapeXml(displayTitle)}</h1>`);
    for (const item of headerIllus) {
      const media = mediaByAssetId.get(item.asset.assetId);
      if (!media) continue;
      const href = registerMedia(media);
      htmlParts.push(renderFigureHtml(media, href, item.asset.caption, labels));
    }

    let midIdx = 0;
    for (const block of blocks) {
      if (block.kind === 'heading') {
        const tag = block.level <= 2 ? 'h2' : 'h3';
        htmlParts.push(`<${tag}>${renderInlineMarkdownXhtml(block.text)}</${tag}>`);
      } else if (block.kind === 'hr') {
        htmlParts.push('<hr/>');
        if (midIdx < midIllus.length) {
          const item = midIllus[midIdx++];
          const media = mediaByAssetId.get(item.asset.assetId);
          if (media) {
            const href = registerMedia(media);
            htmlParts.push(renderFigureHtml(media, href, item.asset.caption, labels));
          }
        }
      } else if (block.kind === 'image') {
        const inlineMedia = resolveInlineMarkdownImage(
          input.projectPath,
          block.src,
          block.alt,
          block.variant,
          bundle.options,
          inlineImageCache,
          { resolved: input.resolved, chapterId: chapter.id },
        );
        if (inlineMedia) {
          const href = registerMedia(inlineMedia);
          htmlParts.push(renderFigureHtml(inlineMedia, href, block.alt || undefined, labels));
        }
      } else {
        htmlParts.push(`<p>${renderInlineMarkdownXhtml(block.text)}</p>`);
      }
    }

    // Any remaining scene_break / inline_anchor illustrations not matched to an <hr>
    while (midIdx < midIllus.length) {
      const item = midIllus[midIdx++];
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media) {
        const href = registerMedia(media);
        htmlParts.push(renderFigureHtml(media, href, item.asset.caption, labels));
      }
    }
    for (const item of footerIllus) {
      const media = mediaByAssetId.get(item.asset.assetId);
      if (!media) continue;
      const href = registerMedia(media);
      htmlParts.push(renderFigureHtml(media, href, item.asset.caption, labels));
    }

    const chapterHref = `chapter-${String(i + 1).padStart(4, '0')}.xhtml`;
    const chapterManifestId = `chapter-${i + 1}`;
    zip.file(
      `OEBPS/${chapterHref}`,
      wrapXhtml(displayTitle, `<section epub:type="chapter">${htmlParts.join('\n')}</section>`),
    );
    manifestItems.push({
      id: chapterManifestId,
      href: chapterHref,
      mediaType: 'application/xhtml+xml',
    });
    spineIds.push(chapterManifestId);
    navEntries.push({ href: chapterHref, label: displayTitle });
  }

  // Emit any remaining volume covers that had no explicit chapterIds mapping
  for (const vc of bundle.volumeCovers) {
    if (emitVolumeCoverPage(volCounter, vc.volumeId, vc.volumeTitle)) volCounter += 1;
  }

  // 6. Optional character gallery
  if (bundle.characterGallery.length > 0) {
    const cards: string[] = [`<h1>${escapeXml(labels.characterGallery)}</h1>`];
    for (const entry of bundle.characterGallery) {
      const media = mediaByAssetId.get(entry.asset.assetId);
      if (!media) continue;
      const href = registerMedia(media);
      cards.push(
        `<div class="gallery-card"><h2>${escapeXml(entry.name)}</h2>${renderFigureHtml(media, href, entry.asset.caption ?? entry.name, labels)}${entry.summary ? `<p>${escapeXml(entry.summary)}</p>` : ''}</div>`,
      );
    }
    zip.file(
      'OEBPS/gallery.xhtml',
      wrapXhtml(labels.characterGallery, `<section>${cards.join('\n')}</section>`),
    );
    manifestItems.push({
      id: 'gallery',
      href: 'gallery.xhtml',
      mediaType: 'application/xhtml+xml',
    });
    spineIds.push('gallery');
    navEntries.push({ href: 'gallery.xhtml', label: labels.characterGallery });
  }

  // 7. Optional atlas inserts
  if (bundle.atlasInserts.length > 0) {
    const maps: string[] = [`<h1>${escapeXml(labels.worldAtlas)}</h1>`];
    for (const entry of bundle.atlasInserts) {
      const media = mediaByAssetId.get(entry.asset.assetId);
      if (!media) continue;
      const href = registerMedia(media);
      maps.push(
        `<div class="gallery-card"><h2>${escapeXml(entry.mapTitle)}</h2>${renderFigureHtml(media, href, entry.asset.caption ?? entry.mapTitle, labels)}</div>`,
      );
    }
    zip.file(
      'OEBPS/atlas.xhtml',
      wrapXhtml(labels.worldAtlas, `<section>${maps.join('\n')}</section>`),
    );
    manifestItems.push({ id: 'atlas', href: 'atlas.xhtml', mediaType: 'application/xhtml+xml' });
    spineIds.push('atlas');
    navEntries.push({ href: 'atlas.xhtml', label: labels.worldAtlas });
  }

  // 8. OEBPS/nav.xhtml
  zip.file(
    'OEBPS/nav.xhtml',
    wrapXhtml(
      labels.toc,
      [
        '<nav epub:type="toc" id="toc">',
        `  <h1>${escapeXml(labels.toc)}</h1>`,
        '  <ol>',
        ...navEntries.map(
          (e) => `    <li><a href="${escapeXml(e.href)}">${escapeXml(e.label)}</a></li>`,
        ),
        '  </ol>',
        '</nav>',
      ].join('\n'),
    ),
  );

  // 9. OEBPS/content.opf
  const hasCoverImage = manifestItems.some((m) => m.id === 'cover-image');
  zip.file(
    'OEBPS/content.opf',
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="${escapeXml(labels.langTag)}">`,
      '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
      `    <dc:identifier id="book-id">${escapeXml(bookUuid)}</dc:identifier>`,
      `    <dc:title>${escapeXml(bookTitle)}</dc:title>`,
      `    <dc:creator>${escapeXml(author)}</dc:creator>`,
      `    <dc:language>${escapeXml(labels.langTag)}</dc:language>`,
      `    <meta property="dcterms:modified">${modifiedIso}</meta>`,
      ...(hasCoverImage ? ['    <meta name="cover" content="cover-image"/>'] : []),
      '  </metadata>',
      '  <manifest>',
      ...manifestItems.map(
        (m) =>
          `    <item id="${escapeXml(m.id)}" href="${escapeXml(m.href)}" media-type="${escapeXml(m.mediaType)}"${m.properties ? ` properties="${escapeXml(m.properties)}"` : ''}/>`,
      ),
      '  </manifest>',
      '  <spine>',
      ...spineIds.map((id) => `    <itemref idref="${escapeXml(id)}"/>`),
      '  </spine>',
      '</package>',
    ].join('\n'),
  );

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return { buffer, embeddedAssetCount: embeddedMediaIds.size };
}

function fitDocxEmu(widthPx: number, heightPx: number): { cx: number; cy: number } {
  let cx = widthPx * DOCX_EMU_PER_PX;
  let cy = heightPx * DOCX_EMU_PER_PX;
  const scaleW = cx > DOCX_MAX_WIDTH_EMU ? DOCX_MAX_WIDTH_EMU / cx : 1;
  const scaleH = cy > DOCX_MAX_HEIGHT_EMU ? DOCX_MAX_HEIGHT_EMU / cy : 1;
  const scale = Math.min(scaleW, scaleH);
  cx = Math.max(9525, Math.round(cx * scale));
  cy = Math.max(9525, Math.round(cy * scale));
  return { cx, cy };
}

function buildDocxParagraphXml(
  text: string,
  style?: 'Title' | 'Heading1' | 'Heading2' | 'Caption',
): string {
  if (style === 'Title') {
    const safe = escapeXml(text);
    return `<w:p><w:pPr><w:pStyle w:val="Title"/><w:jc w:val="center"/><w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="40"/></w:rPr><w:t xml:space="preserve">${safe}</w:t></w:r></w:p>`;
  }
  if (style === 'Heading1') {
    const safe = escapeXml(text);
    return `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:before="320" w:after="160"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t xml:space="preserve">${safe}</w:t></w:r></w:p>`;
  }
  if (style === 'Heading2') {
    const safe = escapeXml(text);
    return `<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:spacing w:before="240" w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="26"/></w:rPr><w:t xml:space="preserve">${safe}</w:t></w:r></w:p>`;
  }
  if (style === 'Caption') {
    const safe = escapeXml(text);
    return `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="200"/></w:pPr><w:r><w:rPr><w:i/><w:color w:val="52525B"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">${safe}</w:t></w:r></w:p>`;
  }
  return `<w:p><w:pPr><w:spacing w:after="140"/><w:ind w:firstLine="420"/></w:pPr>${renderDocxInlineRunsXml(text)}</w:p>`;
}

function buildDocxStylesXml(locale?: string): string {
  const l = (locale ?? '').trim().toLowerCase();
  const ea =
    l.startsWith('zh-tw') || l.startsWith('zh-hk')
      ? { serif: 'Songti TC', sans: 'PingFang TC' }
      : l.startsWith('ja')
        ? { serif: 'Hiragino Mincho ProN', sans: 'Hiragino Sans' }
        : l.startsWith('ko')
          ? { serif: 'AppleMyungjo', sans: 'Apple SD Gothic Neo' }
          : { serif: 'Songti SC', sans: 'PingFang SC' };
  const bf = `<w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:cs="Georgia" w:eastAsia="${ea.serif}"/>`;
  const hf = `<w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:cs="Georgia" w:eastAsia="${ea.sans}"/>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n  <w:docDefaults><w:rPrDefault><w:rPr>${bf}</w:rPr></w:rPrDefault></w:docDefaults>\n  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr>${bf}</w:rPr></w:style>\n  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:pPr><w:jc w:val="center"/></w:pPr><w:rPr>${hf}<w:b/><w:sz w:val="40"/></w:rPr></w:style>\n  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr>${hf}<w:b/><w:sz w:val="32"/></w:rPr></w:style>\n  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr>${hf}<w:b/><w:sz w:val="26"/></w:rPr></w:style>\n</w:styles>`;
}

function buildDocxInlineImageXml(
  relId: string,
  docPrId: number,
  media: ResolvedVisualMediaEntry,
  captionOverride?: string,
  labels: ExportLocaleLabels = EXPORT_LOCALE_TABLE['zh-CN']!,
): string {
  const { cx, cy } = fitDocxEmu(media.width, media.height);
  const label = captionOverride ?? media.caption ?? media.fileName;
  const colonSep = labels.captionPrefix.endsWith('：') ? '：' : ': ';
  const variantPrefix =
    media.variant === 'mono_sketch_plate'
      ? `${labels.monoSketchPlate}${colonSep}`
      : labels.captionPrefix;
  const drawingPara = [
    '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="160" w:after="80"/></w:pPr><w:r><w:drawing>',
    '<wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">',
    `<wp:extent cx="${cx}" cy="${cy}"/>`,
    `<wp:docPr id="${docPrId}" name="${escapeXml(media.fileName)}" descr="${escapeXml(label)}"/>`,
    '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">',
    '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">',
    '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">',
    `<pic:nvPicPr><pic:cNvPr id="${docPrId}" name="${escapeXml(media.fileName)}"/><pic:cNvPicPr/></pic:nvPicPr>`,
    `<pic:blipFill><a:blip r:embed="${escapeXml(relId)}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`,
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`,
    '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>',
  ].join('');
  const captionText = captionOverride ?? media.caption;
  return captionText
    ? `${drawingPara}\n${buildDocxParagraphXml(`${variantPrefix}${captionText}`, 'Caption')}`
    : drawingPara;
}

/**
 * Builds an OOXML `.docx` archive with real embedded DrawingML images (`word/media/*` +
 * `word/_rels/document.xml.rels`), Heading1/Heading2 styles, inline bold/italic runs, and localized captions.
 */
export async function buildDocxVisualPackage(input: {
  projectPath: string;
  title: string;
  locale?: string;
  chapters: readonly ExportChapterInput[];
  resolved: ResolvedVisualBundleResult;
  exportScope?: ManuscriptExportScope;
  bookDistributionProfile?: ManuscriptBookDistributionProfile;
}): Promise<{ buffer: Buffer; embeddedAssetCount: number }> {
  const zip = new JSZip();
  const labels = resolveExportLabels(input.locale);
  const { bundle, mediaByAssetId, volumeChapterStarts } = input.resolved;
  const effectiveChapters = filterAndSanitizeExportChapters(input.chapters, {
    projectPath: input.projectPath,
    exportScope: input.exportScope,
    bookDistributionProfile: input.bookDistributionProfile,
    publicOnlyRedaction: bundle.options.publicOnlyRedaction,
  });
  const bookTitle = input.title.trim() || labels.untitledWork;
  const rels: Array<{ id: string; target: string; type: string }> = [
    {
      id: 'rIdStyles',
      target: 'styles.xml',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
    },
  ];
  const relByAssetId = new Map<string, string>();
  const inlineImageCache = new Map<string, ResolvedVisualMediaEntry>();
  let docPrCounter = 1;

  const ensureRel = (media: ResolvedVisualMediaEntry): string => {
    const existing = relByAssetId.get(media.assetId);
    if (existing) return existing;
    const relId = `rId${rels.length + 1}`;
    const target = `media/${media.fileName}`;
    zip.file(`word/${target}`, media.bytes, { binary: true });
    rels.push({
      id: relId,
      target,
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
    });
    relByAssetId.set(media.assetId, relId);
    return relId;
  };

  const bodyNodes: string[] = [buildDocxParagraphXml(bookTitle, 'Title')];

  if (bundle.cover) {
    const coverMedia = mediaByAssetId.get(bundle.cover.assetId);
    if (coverMedia) {
      const relId = ensureRel(coverMedia);
      bodyNodes.push(
        buildDocxInlineImageXml(
          relId,
          docPrCounter++,
          coverMedia,
          coverMedia.caption ?? labels.bookCover,
          labels,
        ),
      );
    }
  }

  const volumeCoverById = new Map(bundle.volumeCovers.map((v) => [v.volumeId, v]));
  const emittedVolumes = new Set<string>();
  const illusByChapter = new Map<string, (typeof bundle.chapterIllustrations)[number][]>();
  for (const item of bundle.chapterIllustrations) {
    const list = illusByChapter.get(item.chapterId) ?? [];
    list.push(item);
    illusByChapter.set(item.chapterId, list);
  }

  const preserveInlineImages =
    bundle.options.includeChapterIllustrations || bundle.options.includeSceneIllustrations;
  let lastInlineVolumeTitle = '';
  const emitDocxVolumeCover = (volumeId: string, volumeTitle: string): void => {
    if (emittedVolumes.has(volumeId)) return;
    const vc = volumeCoverById.get(volumeId);
    const vMedia = vc ? mediaByAssetId.get(vc.asset.assetId) : undefined;
    if (!vMedia) return;
    emittedVolumes.add(volumeId);
    lastInlineVolumeTitle = volumeTitle;
    bodyNodes.push(buildDocxParagraphXml(volumeTitle, 'Heading1'));
    bodyNodes.push(
      buildDocxInlineImageXml(
        ensureRel(vMedia),
        docPrCounter++,
        vMedia,
        vMedia.caption ?? volumeTitle,
        labels,
      ),
    );
  };

  for (const chapter of effectiveChapters) {
    const displayTitle = formatChapterDisplayTitle(chapter, labels);
    const volStart = volumeChapterStarts.get(chapter.id);
    if (volStart) emitDocxVolumeCover(volStart.volumeId, volStart.volumeTitle);
    const inlineVolume = chapter.volumeTitle?.trim() || '';
    if (inlineVolume && inlineVolume !== lastInlineVolumeTitle) {
      lastInlineVolumeTitle = inlineVolume;
      bodyNodes.push(buildDocxParagraphXml(inlineVolume, 'Heading1'));
    }

    bodyNodes.push(buildDocxParagraphXml(displayTitle, 'Heading1'));
    const chapterIllus = illusByChapter.get(chapter.id) ?? [];
    for (const item of chapterIllus.filter((x) => x.placement === 'chapter_header')) {
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media)
        bodyNodes.push(
          buildDocxInlineImageXml(
            ensureRel(media),
            docPrCounter++,
            media,
            item.asset.caption,
            labels,
          ),
        );
    }

    const midIllus = chapterIllus.filter(
      (x) => x.placement === 'scene_break' || x.placement === 'inline_anchor',
    );
    let midIdx = 0;
    const { blocks } = stripMarkdownPreservingVisuals(chapter.body, {
      preserveImages: preserveInlineImages,
      stripLeadingTitle: chapter.title,
      preserveInlineFormatting: true,
    });
    for (const block of blocks) {
      if (block.kind === 'heading') {
        bodyNodes.push(buildDocxParagraphXml(block.text, 'Heading2'));
      } else if (block.kind === 'hr') {
        bodyNodes.push(buildDocxParagraphXml('***', 'Caption'));
        if (midIdx < midIllus.length) {
          const item = midIllus[midIdx++];
          const media = mediaByAssetId.get(item.asset.assetId);
          if (media)
            bodyNodes.push(
              buildDocxInlineImageXml(
                ensureRel(media),
                docPrCounter++,
                media,
                item.asset.caption,
                labels,
              ),
            );
        }
      } else if (block.kind === 'image') {
        const inlineMedia = resolveInlineMarkdownImage(
          input.projectPath,
          block.src,
          block.alt,
          block.variant,
          bundle.options,
          inlineImageCache,
          { resolved: input.resolved, chapterId: chapter.id },
        );
        if (inlineMedia) {
          bodyNodes.push(
            buildDocxInlineImageXml(
              ensureRel(inlineMedia),
              docPrCounter++,
              inlineMedia,
              block.alt || undefined,
              labels,
            ),
          );
        }
      } else {
        bodyNodes.push(buildDocxParagraphXml(block.text));
      }
    }
    while (midIdx < midIllus.length) {
      const item = midIllus[midIdx++];
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media)
        bodyNodes.push(
          buildDocxInlineImageXml(
            ensureRel(media),
            docPrCounter++,
            media,
            item.asset.caption,
            labels,
          ),
        );
    }
    for (const item of chapterIllus.filter((x) => x.placement === 'chapter_footer')) {
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media)
        bodyNodes.push(
          buildDocxInlineImageXml(
            ensureRel(media),
            docPrCounter++,
            media,
            item.asset.caption,
            labels,
          ),
        );
    }
  }
  for (const vc of bundle.volumeCovers) emitDocxVolumeCover(vc.volumeId, vc.volumeTitle);

  if (bundle.characterGallery.length > 0) {
    bodyNodes.push(buildDocxParagraphXml(labels.characterGallery, 'Heading1'));
    for (const entry of bundle.characterGallery) {
      const media = mediaByAssetId.get(entry.asset.assetId);
      if (!media) continue;
      bodyNodes.push(buildDocxParagraphXml(entry.name, 'Heading2'));
      bodyNodes.push(
        buildDocxInlineImageXml(
          ensureRel(media),
          docPrCounter++,
          media,
          entry.asset.caption ?? entry.name,
          labels,
        ),
      );
      if (entry.summary) bodyNodes.push(buildDocxParagraphXml(entry.summary));
    }
  }

  if (bundle.atlasInserts.length > 0) {
    bodyNodes.push(buildDocxParagraphXml(labels.worldAtlas, 'Heading1'));
    for (const entry of bundle.atlasInserts) {
      const media = mediaByAssetId.get(entry.asset.assetId);
      if (!media) continue;
      bodyNodes.push(buildDocxParagraphXml(entry.mapTitle, 'Heading2'));
      bodyNodes.push(
        buildDocxInlineImageXml(
          ensureRel(media),
          docPrCounter++,
          media,
          entry.asset.caption ?? entry.mapTitle,
          labels,
        ),
      );
    }
  }

  zip.file('word/styles.xml', buildDocxStylesXml(input.locale));

  zip.file(
    '[Content_Types].xml',
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
      '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
      '  <Default Extension="xml" ContentType="application/xml"/>',
      '  <Default Extension="png" ContentType="image/png"/>',
      '  <Default Extension="jpg" ContentType="image/jpeg"/>',
      '  <Default Extension="jpeg" ContentType="image/jpeg"/>',
      '  <Default Extension="webp" ContentType="image/webp"/>',
      '  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
      '  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
      '</Types>',
    ].join('\n'),
  );

  zip.file(
    '_rels/.rels',
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
      '</Relationships>',
    ].join('\n'),
  );

  zip.file(
    'word/_rels/document.xml.rels',
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      ...rels.map(
        (r) =>
          `  <Relationship Id="${escapeXml(r.id)}" Type="${escapeXml(r.type)}" Target="${escapeXml(r.target)}"/>`,
      ),
      '</Relationships>',
    ].join('\n'),
  );

  zip.file(
    'word/document.xml',
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      '  <w:body>',
      ...bodyNodes,
      '    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>',
      '  </w:body>',
      '</w:document>',
    ].join('\n'),
  );

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return { buffer, embeddedAssetCount: relByAssetId.size };
}

/**
 * Builds Markdown export with relative `assets/` links + optional ZIP bundle (when
 * `markdownImageMode === 'bundle_zip_with_images'`), or strips images cleanly in `plain_text_no_images` mode.
 */
export async function buildMarkdownVisualExport(input: {
  projectPath: string;
  title: string;
  locale?: string;
  chapters: readonly ExportChapterInput[];
  resolved: ResolvedVisualBundleResult;
  exportScope?: ManuscriptExportScope;
  bookDistributionProfile?: ManuscriptBookDistributionProfile;
}): Promise<{
  markdown: string;
  assets: ReadonlyArray<{
    relativePath: string;
    mimeType: SupportedVisualMimeType;
    byteLength: number;
  }>;
  zipBuffer?: Buffer;
}> {
  const labels = resolveExportLabels(input.locale);
  const { bundle, mediaByAssetId, volumeChapterStarts } = input.resolved;
  const effectiveChapters = filterAndSanitizeExportChapters(input.chapters, {
    projectPath: input.projectPath,
    exportScope: input.exportScope,
    bookDistributionProfile: input.bookDistributionProfile,
    publicOnlyRedaction: bundle.options.publicOnlyRedaction,
  });
  const bookTitle = input.title.trim() || labels.untitledWork;
  const embedImages = bundle.options.markdownImageMode === 'bundle_zip_with_images';
  const lines: string[] = [`# ${bookTitle}`, ''];
  const assetEntries = new Map<string, { relativePath: string; media: ResolvedVisualMediaEntry }>();
  const inlineImageCache = new Map<string, ResolvedVisualMediaEntry>();

  const linkMedia = (media: ResolvedVisualMediaEntry, altFallback: string): string => {
    const rel = `assets/${media.fileName}`;
    if (!assetEntries.has(media.assetId)) {
      assetEntries.set(media.assetId, { relativePath: rel, media });
    }
    const alt = (media.caption ?? altFallback).replace(/[\r\n\]]+/g, ' ').trim();
    const tag = media.variant === 'mono_sketch_plate' ? labels.monoSketchTag : '';
    return `![${alt}${tag}](${rel})`;
  };

  if (embedImages && bundle.cover) {
    const coverMedia = mediaByAssetId.get(bundle.cover.assetId);
    if (coverMedia) {
      lines.push(linkMedia(coverMedia, `${bookTitle} ${labels.bookCover}`), '');
    }
  }

  const volumeCoverById = new Map(bundle.volumeCovers.map((v) => [v.volumeId, v]));
  const emittedVolumes = new Set<string>();
  const illusByChapter = new Map<string, (typeof bundle.chapterIllustrations)[number][]>();
  for (const item of bundle.chapterIllustrations) {
    const list = illusByChapter.get(item.chapterId) ?? [];
    list.push(item);
    illusByChapter.set(item.chapterId, list);
  }

  const preserveInlineImages =
    embedImages &&
    (bundle.options.includeChapterIllustrations || bundle.options.includeSceneIllustrations);
  let lastInlineVolumeTitle = '';
  const emitMarkdownVolumeCover = (volumeId: string, volumeTitle: string): void => {
    if (!embedImages || emittedVolumes.has(volumeId)) return;
    const vc = volumeCoverById.get(volumeId);
    const vMedia = vc ? mediaByAssetId.get(vc.asset.assetId) : undefined;
    if (!vMedia) return;
    emittedVolumes.add(volumeId);
    lastInlineVolumeTitle = volumeTitle;
    lines.push(`## ${volumeTitle}`, '', linkMedia(vMedia, volumeTitle), '');
  };

  for (const chapter of effectiveChapters) {
    const displayTitle = formatChapterDisplayTitle(chapter, labels);
    const volStart = volumeChapterStarts.get(chapter.id);
    if (volStart) emitMarkdownVolumeCover(volStart.volumeId, volStart.volumeTitle);
    const inlineVolume = chapter.volumeTitle?.trim() || '';
    if (inlineVolume && inlineVolume !== lastInlineVolumeTitle) {
      lastInlineVolumeTitle = inlineVolume;
      lines.push(`## ${inlineVolume}`, '');
    }

    lines.push(`## ${displayTitle}`, '');
    const chapterIllus = embedImages ? (illusByChapter.get(chapter.id) ?? []) : [];
    for (const item of chapterIllus.filter((x) => x.placement === 'chapter_header')) {
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media) lines.push(linkMedia(media, item.asset.caption ?? displayTitle), '');
    }

    const midIllus = chapterIllus.filter(
      (x) => x.placement === 'scene_break' || x.placement === 'inline_anchor',
    );
    let midIdx = 0;
    const { blocks } = stripMarkdownPreservingVisuals(chapter.body, {
      preserveImages: preserveInlineImages,
      stripLeadingTitle: chapter.title,
      preserveInlineFormatting: true,
    });
    for (const block of blocks) {
      if (block.kind === 'heading') {
        lines.push(`${'#'.repeat(Math.min(6, Math.max(3, block.level + 1)))} ${block.text}`, '');
      } else if (block.kind === 'hr') {
        lines.push('---', '');
        if (midIdx < midIllus.length) {
          const item = midIllus[midIdx++];
          const media = mediaByAssetId.get(item.asset.assetId);
          if (media) lines.push(linkMedia(media, item.asset.caption ?? displayTitle), '');
        }
      } else if (block.kind === 'image') {
        const inlineMedia = resolveInlineMarkdownImage(
          input.projectPath,
          block.src,
          block.alt,
          block.variant,
          bundle.options,
          inlineImageCache,
          { resolved: input.resolved, chapterId: chapter.id },
        );
        if (inlineMedia) {
          lines.push(linkMedia(inlineMedia, block.alt || displayTitle), '');
        }
      } else {
        lines.push(block.text, '');
      }
    }
    while (midIdx < midIllus.length) {
      const item = midIllus[midIdx++];
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media) lines.push(linkMedia(media, item.asset.caption ?? displayTitle), '');
    }
    for (const item of chapterIllus.filter((x) => x.placement === 'chapter_footer')) {
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media) lines.push(linkMedia(media, item.asset.caption ?? displayTitle), '');
    }
  }
  for (const vc of bundle.volumeCovers) emitMarkdownVolumeCover(vc.volumeId, vc.volumeTitle);

  if (embedImages && bundle.characterGallery.length > 0) {
    lines.push(`## ${labels.characterGallery}`, '');
    for (const entry of bundle.characterGallery) {
      const media = mediaByAssetId.get(entry.asset.assetId);
      if (!media) continue;
      lines.push(`### ${entry.name}`, '', linkMedia(media, entry.name), '');
      if (entry.summary) lines.push(entry.summary, '');
    }
  }

  if (embedImages && bundle.atlasInserts.length > 0) {
    lines.push(`## ${labels.worldAtlas}`, '');
    for (const entry of bundle.atlasInserts) {
      const media = mediaByAssetId.get(entry.asset.assetId);
      if (!media) continue;
      lines.push(`### ${entry.mapTitle}`, '', linkMedia(media, entry.mapTitle), '');
    }
  }

  const markdown = lines.join('\n').trimEnd() + '\n';
  const assets = [...assetEntries.values()].map((item) => ({
    relativePath: item.relativePath,
    mimeType: item.media.mimeType,
    byteLength: item.media.bytes.length,
  }));

  if (!embedImages || assets.length === 0) {
    return { markdown, assets };
  }

  const zip = new JSZip();
  zip.file('manuscript.md', markdown);
  for (const item of assetEntries.values()) {
    zip.file(item.relativePath, item.media.bytes, { binary: true });
  }
  const zipBuffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return { markdown, assets, zipBuffer };
}

/**
 * Builds self-contained printable A4 HTML embedding data-URI covers and illustrations,
 * 100% compatible with `manuscriptExportIpc.ts` `PDF_EXPORT_CSP` (`img-src data:`).
 */
export function buildPrintableHtmlWithVisuals(input: {
  projectPath: string;
  title: string;
  author?: string;
  locale?: string;
  chapters: readonly ExportChapterInput[];
  resolved: ResolvedVisualBundleResult;
  exportScope?: ManuscriptExportScope;
  bookDistributionProfile?: ManuscriptBookDistributionProfile;
}): { html: string; embeddedAssetCount: number } {
  const labels = resolveExportLabels(input.locale);
  const { bundle, mediaByAssetId, volumeChapterStarts } = input.resolved;
  const effectiveChapters = filterAndSanitizeExportChapters(input.chapters, {
    projectPath: input.projectPath,
    exportScope: input.exportScope,
    bookDistributionProfile: input.bookDistributionProfile,
    publicOnlyRedaction: bundle.options.publicOnlyRedaction,
  });
  const bookTitle = input.title.trim() || labels.untitledWork;
  const embeddedIds = new Set<string>();
  const inlineImageCache = new Map<string, ResolvedVisualMediaEntry>();

  const toDataUri = (media: ResolvedVisualMediaEntry): string => {
    embeddedIds.add(media.assetId);
    return `data:${media.mimeType};base64,${media.bytes.toString('base64')}`;
  };

  const parts: string[] = [];

  if (bundle.cover) {
    const coverMedia = mediaByAssetId.get(bundle.cover.assetId);
    if (coverMedia) {
      parts.push(
        `<section class="book-cover-page"><img src="${toDataUri(coverMedia)}" alt="${escapeHtml(bookTitle)}"/><h1>${escapeHtml(bookTitle)}</h1>${input.author ? `<p class="book-author">${escapeHtml(input.author)}</p>` : ''}</section>`,
      );
    } else {
      parts.push(`<h1>${escapeHtml(bookTitle)}</h1>`);
    }
  } else {
    parts.push(`<h1>${escapeHtml(bookTitle)}</h1>`);
  }

  const volumeCoverById = new Map(bundle.volumeCovers.map((v) => [v.volumeId, v]));
  const emittedVolumes = new Set<string>();
  const illusByChapter = new Map<string, (typeof bundle.chapterIllustrations)[number][]>();
  for (const item of bundle.chapterIllustrations) {
    const list = illusByChapter.get(item.chapterId) ?? [];
    list.push(item);
    illusByChapter.set(item.chapterId, list);
  }
  const preserveInlineImages =
    bundle.options.includeChapterIllustrations || bundle.options.includeSceneIllustrations;
  let lastInlineVolumeTitle = '';
  const emitHtmlVolumeCover = (volumeId: string, volumeTitle: string): void => {
    if (emittedVolumes.has(volumeId)) return;
    const vc = volumeCoverById.get(volumeId);
    const vMedia = vc ? mediaByAssetId.get(vc.asset.assetId) : undefined;
    if (!vMedia) return;
    emittedVolumes.add(volumeId);
    lastInlineVolumeTitle = volumeTitle;
    parts.push(
      `<section class="volume-cover-page"><figure class="illustration"><img src="${toDataUri(vMedia)}" alt="${escapeHtml(volumeTitle)}"/>${vMedia.caption ? `<figcaption>${escapeHtml(vMedia.caption)}</figcaption>` : ''}</figure><h2>${escapeHtml(volumeTitle)}</h2></section>`,
    );
  };

  for (const chapter of effectiveChapters) {
    const displayTitle = formatChapterDisplayTitle(chapter, labels);
    const volStart = volumeChapterStarts.get(chapter.id);
    if (volStart) emitHtmlVolumeCover(volStart.volumeId, volStart.volumeTitle);
    const inlineVolume = chapter.volumeTitle?.trim() || '';
    if (inlineVolume && inlineVolume !== lastInlineVolumeTitle) {
      lastInlineVolumeTitle = inlineVolume;
      parts.push(
        `<section class="volume-divider"><h2 class="volume-title">${escapeHtml(inlineVolume)}</h2></section>`,
      );
    }

    const chapterParts: string[] = [`<h2>${escapeHtml(displayTitle)}</h2>`];
    const chapterIllus = illusByChapter.get(chapter.id) ?? [];
    for (const item of chapterIllus.filter((x) => x.placement === 'chapter_header')) {
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media)
        chapterParts.push(renderFigureHtml(media, toDataUri(media), item.asset.caption, labels));
    }

    const midIllus = chapterIllus.filter(
      (x) => x.placement === 'scene_break' || x.placement === 'inline_anchor',
    );
    let midIdx = 0;
    const { blocks } = stripMarkdownPreservingVisuals(chapter.body, {
      preserveImages: preserveInlineImages,
      stripLeadingTitle: chapter.title,
      preserveInlineFormatting: true,
    });
    for (const block of blocks) {
      if (block.kind === 'heading') {
        chapterParts.push(`<h3>${renderInlineMarkdownXhtml(block.text)}</h3>`);
      } else if (block.kind === 'hr') {
        chapterParts.push('<hr/>');
        if (midIdx < midIllus.length) {
          const item = midIllus[midIdx++];
          const media = mediaByAssetId.get(item.asset.assetId);
          if (media)
            chapterParts.push(
              renderFigureHtml(media, toDataUri(media), item.asset.caption, labels),
            );
        }
      } else if (block.kind === 'image') {
        const inlineMedia = resolveInlineMarkdownImage(
          input.projectPath,
          block.src,
          block.alt,
          block.variant,
          bundle.options,
          inlineImageCache,
          { resolved: input.resolved, chapterId: chapter.id },
        );
        if (inlineMedia) {
          chapterParts.push(
            renderFigureHtml(inlineMedia, toDataUri(inlineMedia), block.alt || undefined, labels),
          );
        }
      } else {
        chapterParts.push(`<p>${renderInlineMarkdownXhtml(block.text)}</p>`);
      }
    }
    while (midIdx < midIllus.length) {
      const item = midIllus[midIdx++];
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media)
        chapterParts.push(renderFigureHtml(media, toDataUri(media), item.asset.caption, labels));
    }
    for (const item of chapterIllus.filter((x) => x.placement === 'chapter_footer')) {
      const media = mediaByAssetId.get(item.asset.assetId);
      if (media)
        chapterParts.push(renderFigureHtml(media, toDataUri(media), item.asset.caption, labels));
    }
    parts.push(`<section class="manuscript-chapter">${chapterParts.join('\n')}</section>`);
  }
  for (const vc of bundle.volumeCovers) emitHtmlVolumeCover(vc.volumeId, vc.volumeTitle);

  if (bundle.characterGallery.length > 0) {
    const items = bundle.characterGallery
      .map((entry) => {
        const media = mediaByAssetId.get(entry.asset.assetId);
        if (!media) return '';
        return `<div class="gallery-item"><h3>${escapeHtml(entry.name)}</h3>${renderFigureHtml(media, toDataUri(media), entry.asset.caption ?? entry.name, labels)}${entry.summary ? `<p>${escapeHtml(entry.summary)}</p>` : ''}</div>`;
      })
      .filter(Boolean);
    if (items.length > 0) {
      parts.push(
        `<section class="gallery-section"><h2>${escapeHtml(labels.characterGallery)}</h2><div class="gallery-grid">${items.join('\n')}</div></section>`,
      );
    }
  }

  if (bundle.atlasInserts.length > 0) {
    const items = bundle.atlasInserts
      .map((entry) => {
        const media = mediaByAssetId.get(entry.asset.assetId);
        if (!media) return '';
        return `<div class="atlas-insert"><h3>${escapeHtml(entry.mapTitle)}</h3>${renderFigureHtml(media, toDataUri(media), entry.asset.caption ?? entry.mapTitle, labels)}</div>`;
      })
      .filter(Boolean);
    if (items.length > 0) {
      parts.push(
        `<section class="atlas-section"><h2>${escapeHtml(labels.worldAtlas)}</h2>${items.join('\n')}</section>`,
      );
    }
  }

  return { html: parts.join('\n'), embeddedAssetCount: embeddedIds.size };
}

/**
 * Unified Wave 9B manuscript visual export builder (EPUB 3 / DOCX / Markdown / PDF-HTML / TXT).
 * Used directly by `visualDirectorIpc.ts` and `manuscriptExportIpc.ts`.
 */
export async function buildManuscriptVisualExport(
  input: BuildManuscriptVisualExportInput,
): Promise<BuildManuscriptVisualExportResult> {
  const labels = resolveExportLabels(input.locale);
  const effectiveChapters = filterAndSanitizeExportChapters(input.chapters, {
    projectPath: input.projectPath,
    exportScope: input.exportScope,
    bookDistributionProfile: input.bookDistributionProfile,
    publicOnlyRedaction: input.visualOptions?.publicOnlyRedaction,
  });
  const resolved = resolveManuscriptVisualBundle({
    projectPath: input.projectPath,
    projectId: input.projectId,
    authoritativeAllowAdult: input.authoritativeAllowAdult,
    visualPathAuthority: input.visualPathAuthority,
    visualOptions: input.visualOptions,
    bindings: input.bindings,
    chapters: input.chapters,
    checkedAtMs: input.checkedAtMs,
    exportScope: input.exportScope,
    bookDistributionProfile: input.bookDistributionProfile,
  });
  const safeBase = sanitizeFileSegment(input.title, 'manuscript');

  if (input.format === 'epub3') {
    const { buffer, embeddedAssetCount } = await buildEpub3ManuscriptBuffer({
      projectPath: input.projectPath,
      title: input.title,
      author: input.author,
      locale: input.locale,
      chapters: effectiveChapters,
      resolved,
      exportScope: input.exportScope,
      bookDistributionProfile: input.bookDistributionProfile,
    });
    return {
      ok: true,
      format: 'epub3',
      mimeType: 'application/epub+zip',
      suggestedFileName: `${safeBase}.epub`,
      preflight: resolved.preflight,
      visualBundle: resolved.bundle,
      embeddedAssetCount,
      buffer,
    };
  }

  if (input.format === 'docx') {
    const { buffer, embeddedAssetCount } = await buildDocxVisualPackage({
      projectPath: input.projectPath,
      title: input.title,
      locale: input.locale,
      chapters: effectiveChapters,
      resolved,
      exportScope: input.exportScope,
      bookDistributionProfile: input.bookDistributionProfile,
    });
    return {
      ok: true,
      format: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      suggestedFileName: `${safeBase}.docx`,
      preflight: resolved.preflight,
      visualBundle: resolved.bundle,
      embeddedAssetCount,
      buffer,
    };
  }

  if (input.format === 'md') {
    const { markdown, assets, zipBuffer } = await buildMarkdownVisualExport({
      projectPath: input.projectPath,
      title: input.title,
      locale: input.locale,
      chapters: effectiveChapters,
      resolved,
      exportScope: input.exportScope,
      bookDistributionProfile: input.bookDistributionProfile,
    });
    return {
      ok: true,
      format: 'md',
      mimeType: zipBuffer ? 'application/zip' : 'text/markdown; charset=utf-8',
      suggestedFileName: zipBuffer ? `${safeBase}-markdown-bundle.zip` : `${safeBase}.md`,
      preflight: resolved.preflight,
      visualBundle: resolved.bundle,
      embeddedAssetCount: assets.length,
      text: markdown,
      ...(zipBuffer ? { buffer: zipBuffer } : {}),
      markdownAssets: assets,
    };
  }

  if (input.format === 'pdf') {
    const { html, embeddedAssetCount } = buildPrintableHtmlWithVisuals({
      projectPath: input.projectPath,
      title: input.title,
      author: input.author,
      locale: input.locale,
      chapters: effectiveChapters,
      resolved,
      exportScope: input.exportScope,
      bookDistributionProfile: input.bookDistributionProfile,
    });
    return {
      ok: true,
      format: 'pdf',
      mimeType: 'text/html; charset=utf-8',
      suggestedFileName: `${safeBase}.pdf`,
      preflight: resolved.preflight,
      visualBundle: resolved.bundle,
      embeddedAssetCount,
      html,
    };
  }

  // 'txt' plain text fallback (never blocked by visual warnings)
  let lastInlineVolumeTitle = '';
  const txtSections = effectiveChapters.map((chapter) => {
    const displayTitle = formatChapterDisplayTitle(chapter, labels);
    const { plainText } = stripMarkdownPreservingVisuals(chapter.body, {
      preserveImages: false,
      stripLeadingTitle: chapter.title,
    });
    const inlineVolume = chapter.volumeTitle?.trim() || '';
    if (inlineVolume && inlineVolume !== lastInlineVolumeTitle) {
      lastInlineVolumeTitle = inlineVolume;
      return `${inlineVolume}\n\n${displayTitle}\n\n${plainText}`;
    }
    return `${displayTitle}\n\n${plainText}`;
  });
  const text = `${input.title.trim() || labels.untitledWork}\n\n${txtSections.join('\n\n\n')}\n`;
  return {
    ok: true,
    format: 'txt',
    mimeType: 'text/plain; charset=utf-8',
    suggestedFileName: `${safeBase}.txt`,
    preflight: resolved.preflight,
    visualBundle: resolved.bundle,
    embeddedAssetCount: 0,
    text,
  };
}
