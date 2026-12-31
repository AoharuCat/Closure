import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  type BookDistributionProfile,
  type ExportVisualPreflightReport,
  type ManuscriptExportVisualOptions,
  type VisualAssetRecord,
  type VisualOperationProposal,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../store/visualStudioStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useToastStore } from '../../shared/store/toastStore';
import { useModalStackRegistration, useModalStackStore } from '../../shared/store/modalStackStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { normalizeRelativePathForCompare, stripPathPrefix } from '../store/canonicalProjectPath';
import { getAsyncShellBridge } from '../../shared/store/chapterDiskDerivation';
import { normalizePath } from '../../shared/utils/paths';
import {
  captureManuscriptExport,
  assertManuscriptExportCurrent,
  manuscriptExportErrorCode,
} from '../../shared/api/manuscriptExport';
import { visualStudioApi, type ExportVisualBundleInput } from '../../shared/api/visualStudioApi';
import { useVisualHostHydration } from '../../shared/hooks/useVisualHostHydration';
import {
  EXPORT_CJK_SERIF_FONT_STACK,
  EXPORT_MONOSPACE_FONT_STACK,
  buildDocxPackage,
  buildMarkdownManuscript,
  buildPdfHtmlManuscript,
  buildPlainTextManuscript,
  escapeXml,
  exportFilename,
  filterExportableChapters,
  hasKnownChapterPrefix,
  hasKnownSideStoryPrefix,
  markdownToSafeXhtml,
  prepareChapterBodyForExport,
  resolveChapterEntries,
  resolveExportLocaleLabels,
  type ChapterManuscript,
  type ExportLocaleLabels,
  type ManuscriptExportScope,
} from '../export/exportBuilder';
import {
  buildChapterHintMap,
  inspectSnapshotChapter,
  readDiskOverridesForProject,
  readLocalOverridesForProject,
  resolveFallbackProfile,
  resolveManuscriptExportScope,
  shouldExcludeSnapshotChapter,
  type DualTrackExportScope,
  type ParsedChapterOverrideMeta,
} from '../export/exportTrackFilter';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  Radio,
  RadioGroup,
  Switch,
} from './fluent';
import { useDialogMotion } from './settings/useDialogMotion';
import {
  getCachedWritingRules,
  resolveExportWritingRules,
  subscribeWritingRulesCache,
} from '../../features/writing-rules/writingRulesApi';
import { callDesktopOptional } from '../api/callDesktop';
import { FieldError, InlineNotice } from './feedback';
export { buildChapterHintMap };
type ExportFormat = 'md' | 'txt' | 'docx' | 'pdf' | 'epub3';
function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

const EPUB_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();
function epubCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = EPUB_CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createStoredZipBytes(
  entries: ReadonlyArray<{ name: string; bytes: Uint8Array; utf8Flag?: boolean }>,
): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const local: number[] = [];
  const central: number[] = [];
  const records: Array<{
    nameBytes: Uint8Array;
    data: Uint8Array;
    crc: number;
    offset: number;
    flags: number;
  }> = [];
  const pushU16 = (out: number[], v: number) => {
    out.push(v & 0xff, (v >>> 8) & 0xff);
  };
  const pushU32 = (out: number[], v: number) => {
    out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  };
  const pushBytes = (out: number[], b: Uint8Array) => {
    for (let i = 0; i < b.length; i++) out.push(b[i]!);
  };
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.bytes;
    const crc = epubCrc32(data);
    const offset = local.length;
    const flags = entry.utf8Flag === false ? 0 : 0x0800;
    records.push({ nameBytes, data, crc, offset, flags });
    pushU32(local, 0x04034b50); // PK\x03\x04
    pushU16(local, 20);
    pushU16(local, flags);
    pushU16(local, 0); // Stored (uncompressed)
    pushU16(local, 0);
    pushU16(local, 0);
    pushU32(local, crc);
    pushU32(local, data.length);
    pushU32(local, data.length);
    pushU16(local, nameBytes.length);
    pushU16(local, 0);
    pushBytes(local, nameBytes);
    pushBytes(local, data);
  }

  for (const rec of records) {
    pushU32(central, 0x02014b50); // PK\x01\x02
    pushU16(central, 20);
    pushU16(central, 20);
    pushU16(central, rec.flags);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU32(central, rec.crc);
    pushU32(central, rec.data.length);
    pushU32(central, rec.data.length);
    pushU16(central, rec.nameBytes.length);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU16(central, 0);
    pushU32(central, 0);
    pushU32(central, rec.offset);
    pushBytes(central, rec.nameBytes);
  }

  const centralOffset = local.length;
  const out = [...local, ...central];
  pushU32(out, 0x06054b50); // PK\x05\x06
  pushU16(out, 0);
  pushU16(out, 0);
  pushU16(out, records.length);
  pushU16(out, records.length);
  pushU32(out, central.length);
  pushU32(out, centralOffset);
  pushU16(out, 0);
  const buf = new ArrayBuffer(out.length);
  const view = new Uint8Array(buf);
  view.set(out);
  return view;
}

/**
 * Zero-dependency pure-TS EPUB 3.0 binary OCF ZIP fallback (spec-compliant stored `mimetype` entry 0,
 * `META-INF/container.xml`, `OEBPS/content.opf`, `OEBPS/nav.xhtml`, and chapter `.xhtml` files).
 */
export function buildEpub3FallbackPackage(input: {
  title: string;
  chapters: readonly ChapterManuscript[];
  locale?: string;
  labels?: Partial<ExportLocaleLabels>;
  exportScope?: ManuscriptExportScope;
}): Uint8Array<ArrayBuffer> {
  const exportScope = input.exportScope ?? 'public_only';
  const encoder = new TextEncoder();
  const localeLabels = resolveExportLocaleLabels(input.locale, input.labels);
  const langTag = localeLabels.langTag;
  const title = input.title.trim() || localeLabels.untitledWork;
  const modifiedIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const resolved = resolveChapterEntries(filterExportableChapters(input.chapters, exportScope), {
    locale: input.locale,
    labels: input.labels,
    exportScope,
  });
  let currentVolume = '';
  const chapterEntries = resolved.map(({ chapter: ch, heading }, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    const href = `ch-${num}.xhtml`;
    const itemId = `ch-${num}`;
    const volTitle = ch.volumeTitle?.trim() || '';
    const volumeBanner =
      volTitle && volTitle !== currentVolume
        ? `    <p class="volume-title"><strong>${escapeXml(volTitle)}</strong></p>`
        : '';
    if (volTitle) currentVolume = volTitle;
    const strippedHeadingBody = prepareChapterBodyForExport(ch.body, ch.title, exportScope);
    const xhtmlBody = markdownToSafeXhtml(strippedHeadingBody, '    ', {
      exportScope,
      frontmatterStripped: true,
    });
    const xhtml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE html>',
      `<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(langTag)}">`,
      `<head><meta charset="UTF-8"/><title>${escapeXml(heading)}</title><style>body{font-family:${EXPORT_CJK_SERIF_FONT_STACK};line-height:1.85;}code,pre{font-family:${EXPORT_MONOSPACE_FONT_STACK};}</style></head>`,
      '<body>',
      '  <section>',
      ...(volumeBanner ? [volumeBanner] : []),
      `    <h1>${escapeXml(heading)}</h1>`,
      xhtmlBody || '    <p></p>',
      '  </section>',
      '</body>',
      '</html>',
    ].join('\n');
    return { itemId, href, heading, xhtml };
  });
  const navItems = chapterEntries
    .map((c) => `      <li><a href="${c.href}">${escapeXml(c.heading)}</a></li>`)
    .join('\n');
  const navXhtml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE html>',
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(langTag)}">`,
    `<head><meta charset="UTF-8"/><title>${escapeXml(title)}</title></head>`,
    '<body>',
    '  <nav epub:type="toc" id="toc">',
    `    <h1>${escapeXml(title)}</h1>`,
    '    <ol>',
    navItems,
    '    </ol>',
    '  </nav>',
    '</body>',
    '</html>',
  ].join('\n');
  const manifestItems = [
    '    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    ...chapterEntries.map(
      (c) => `    <item id="${c.itemId}" href="${c.href}" media-type="application/xhtml+xml"/>`,
    ),
  ].join('\n');
  const spineItems = chapterEntries.map((c) => `    <itemref idref="${c.itemId}"/>`).join('\n');
  const contentOpf = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">',
    '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
    `    <dc:identifier id="bookid">urn:closure:export:${Date.now()}</dc:identifier>`,
    `    <dc:title>${escapeXml(title)}</dc:title>`,
    `    <dc:language>${escapeXml(langTag)}</dc:language>`,
    `    <meta property="dcterms:modified">${modifiedIso}</meta>`,
    '  </metadata>',
    '  <manifest>',
    manifestItems,
    '  </manifest>',
    '  <spine>',
    spineItems,
    '  </spine>',
    '</package>',
  ].join('\n');
  const containerXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
    '  <rootfiles>',
    '    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>',
    '  </rootfiles>',
    '</container>',
  ].join('\n');
  return createStoredZipBytes([
    // EPUB 3 OCF spec mandates entry 0 is uncompressed "mimetype" with no extra field and no UTF-8 flag.
    { name: 'mimetype', bytes: encoder.encode('application/epub+zip'), utf8Flag: false },
    { name: 'META-INF/container.xml', bytes: encoder.encode(containerXml) },
    { name: 'OEBPS/content.opf', bytes: encoder.encode(contentOpf) },
    { name: 'OEBPS/nav.xhtml', bytes: encoder.encode(navXhtml) },
    ...chapterEntries.map((c) => ({
      name: `OEBPS/${c.href}`,
      bytes: encoder.encode(c.xhtml),
    })),
  ]);
}

function coerceBinaryBuffer(raw: unknown): Uint8Array<ArrayBuffer> | null {
  if (!raw) return null;
  if (raw instanceof Uint8Array) {
    if (raw.byteLength === 0) return null;
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(raw);
    return copy;
  }
  if (raw instanceof ArrayBuffer) {
    if (raw.byteLength === 0) return null;
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(new Uint8Array(raw));
    return copy;
  }
  if (ArrayBuffer.isView(raw)) {
    if (raw.byteLength === 0) return null;
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    return copy;
  }
  if (
    typeof raw === 'object' &&
    (raw as { type?: unknown }).type === 'Buffer' &&
    Array.isArray((raw as { data?: unknown }).data)
  ) {
    const arr = (raw as { data: number[] }).data;
    if (arr.length === 0) return null;
    const copy = new Uint8Array(new ArrayBuffer(arr.length));
    copy.set(arr);
    return copy;
  }
  return null;
}

function toProjectRelativeAssetPath(
  projectPath: string,
  rawPath: string | undefined | null,
): string | null {
  if (!rawPath || !rawPath.trim()) return null;
  const cleanRaw = normalizePath(rawPath.trim())
    .replace(/^file:\/\/\/(?=[a-zA-Z]:\/)/i, '')
    .replace(/^file:\/\//i, '');
  const stripped = stripPathPrefix(cleanRaw, projectPath);
  if (stripped !== null) {
    const rel = stripped.replace(/^\/+/, '');
    return rel || null;
  }
  if (/^[a-zA-Z]:\//.test(cleanRaw) || cleanRaw.startsWith('/')) {
    return null;
  }
  return cleanRaw.replace(/^\.\/+/, '') || null;
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readUniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const s = readTrimmedString(item);
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function parsePositiveIntValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const n = Math.floor(value);
    return n >= 1 ? n : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const m = value.trim().match(/^(\d+)$/);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      return Number.isFinite(n) && n >= 1 ? n : null;
    }
  }
  return null;
}

function parsePhaseChapterRange(raw: unknown): { from: number; to: number } | null {
  if (!raw) return null;
  if (Array.isArray(raw) && raw.length >= 2) {
    const a = parsePositiveIntValue(raw[0]);
    const b = parsePositiveIntValue(raw[1]);
    if (a !== null && b !== null) return { from: Math.min(a, b), to: Math.max(a, b) };
    return null;
  }
  if (typeof raw === 'string') {
    const nums = raw
      .match(/\d+/g)
      ?.map((n) => Number.parseInt(n, 10))
      .filter((n) => Number.isFinite(n) && n >= 1);
    if (!nums || nums.length === 0) return null;
    if (nums.length === 1) return { from: nums[0]!, to: nums[0]! };
    return { from: Math.min(nums[0]!, nums[1]!), to: Math.max(nums[0]!, nums[1]!) };
  }
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const start = parsePositiveIntValue(
      rec.from ?? rec.start ?? rec.min ?? rec.startChapter ?? rec.start_chapter,
    );
    const end = parsePositiveIntValue(
      rec.to ?? rec.end ?? rec.max ?? rec.endChapter ?? rec.end_chapter,
    );
    if (start !== null && end !== null)
      return { from: Math.min(start, end), to: Math.max(start, end) };
    if (start !== null) return { from: start, to: start };
  }
  return null;
}

function escapeRegExpToken(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesVolumeCoverAsset(hay: string, normVolId: string, volumeNumber: number): boolean {
  if (!hay.includes('cover') && !hay.includes('vol')) return false;
  const numPattern = new RegExp(`(?:^|[^a-z0-9])(?:vol|volume)[-_]?${volumeNumber}(?:$|[^0-9])`);
  if (numPattern.test(hay)) return true;
  if (!normVolId) return false;
  const idPattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExpToken(normVolId)}(?:$|[^0-9])`);
  return idPattern.test(hay);
}

function extractPhaseEpisodeIds(phaseRec: Record<string, unknown>): Set<string> {
  const ids = new Set<string>([
    ...readUniqueStrings(phaseRec.episodeIds),
    ...readUniqueStrings(phaseRec.episode_ids),
  ]);
  const units = Array.isArray(phaseRec.story_units)
    ? phaseRec.story_units
    : Array.isArray(phaseRec.storyUnits)
      ? phaseRec.storyUnits
      : [];
  for (const unit of units) {
    if (!unit || typeof unit !== 'object') continue;
    const uRec = unit as Record<string, unknown>;
    for (const epId of [
      ...readUniqueStrings(uRec.episodeIds),
      ...readUniqueStrings(uRec.episode_ids),
    ]) {
      ids.add(epId);
    }
  }
  return ids;
}

export function buildExportVisualBindings(params: {
  projectPath: string;
  projectCoverImage?: string;
  visualAssets: readonly VisualAssetRecord[];
  creativeFields: Record<string, unknown> | undefined;
  novelChapters: readonly unknown[];
  selectedChapters?: readonly unknown[];
  visualProposals: readonly VisualOperationProposal[];
  formatVolumeNumber: (index: number) => string;
  publicOnlyRedaction?: boolean;
}): Record<string, unknown> {
  const activeAssets = params.visualAssets.filter(
    (a) => !a.deletedAt && a.blurOverride !== 'force_blur',
  );
  const toBindingAsset = (asset: VisualAssetRecord) => ({
    assetId: asset.assetId,
    relativePath: asset.relativePath,
    mimeType: asset.mimeType,
    width: asset.width,
    height: asset.height,
    adopted: true,
    adultOnly: asset.rail === 'adult_only',
  });
  const pickAsset = (
    predicate: (asset: VisualAssetRecord) => boolean,
  ): VisualAssetRecord | undefined => {
    if (params.publicOnlyRedaction) {
      const publicHit = activeAssets.find((a) => a.rail !== 'adult_only' && predicate(a));
      if (publicHit) return publicHit;
    }
    return activeAssets.find(predicate);
  };
  const relProjectCover = toProjectRelativeAssetPath(params.projectPath, params.projectCoverImage);
  const relProjectCoverKey = relProjectCover
    ? normalizeRelativePathForCompare(relProjectCover, { basePath: params.projectPath })
    : null;
  const matchedCoverByPath = relProjectCoverKey
    ? activeAssets.find(
        (a) =>
          normalizeRelativePathForCompare(a.relativePath, { basePath: params.projectPath }) ===
          relProjectCoverKey,
      )
    : undefined;
  const matchedCoverByName = pickAsset((a) => {
    const hay = `${a.assetId} ${a.relativePath}`.toLowerCase();
    return (
      (hay.includes('book-cover') || hay.includes('book_cover') || hay.includes('cover')) &&
      !hay.includes('volume') &&
      !hay.includes('vol-') &&
      !hay.includes('vol_') &&
      !/(?:^|[^a-z0-9])(?:vol|phase)[-_]?\d+(?:$|[^0-9])/.test(hay)
    );
  });
  const cover = relProjectCover
    ? matchedCoverByPath
      ? toBindingAsset(matchedCoverByPath)
      : {
          assetId: 'project-cover',
          relativePath: relProjectCover,
          adopted: true,
        }
    : matchedCoverByName
      ? toBindingAsset(matchedCoverByName)
      : null;
  const rawSelectedList = params.selectedChapters ?? params.novelChapters;
  const selectedIds: string[] = [];
  const selectedOrderMap = new Map<string, number>();
  const chapterRecById = new Map<string, Record<string, unknown>>();
  const allChapterOrder: string[] = [];
  const registerChapterRec = (raw: unknown, overlay: boolean): string => {
    if (!raw || typeof raw !== 'object') return '';
    const rec = raw as Record<string, unknown>;
    const id = readTrimmedString(rec.id);
    if (!id) return '';
    const existing = chapterRecById.get(id);
    if (!existing) {
      chapterRecById.set(id, { ...rec });
      allChapterOrder.push(id);
    } else if (overlay) {
      const merged: Record<string, unknown> = { ...existing };
      for (const [k, v] of Object.entries(rec)) {
        if (v !== undefined && v !== null && v !== '') merged[k] = v;
      }
      chapterRecById.set(id, merged);
    }
    return id;
  };
  for (const rawCh of params.novelChapters) registerChapterRec(rawCh, false);
  for (const rawCh of rawSelectedList) {
    const id = registerChapterRec(rawCh, true);
    if (id && !selectedOrderMap.has(id)) {
      selectedOrderMap.set(id, selectedIds.length);
      selectedIds.push(id);
    }
  }
  const selectedIdSet = new Set(selectedIds);
  const allChapters = allChapterOrder
    .map((id, idx) => ({ id, idx, rec: chapterRecById.get(id)! }))
    .sort((a, b) => {
      const ao = a.rec.order ?? a.rec.sortOrder ?? a.rec.sort_order;
      const bo = b.rec.order ?? b.rec.sortOrder ?? b.rec.sort_order;
      const aNum = typeof ao === 'number' && Number.isFinite(ao) ? ao : a.idx;
      const bNum = typeof bo === 'number' && Number.isFinite(bo) ? bo : b.idx;
      return aNum - bNum || a.idx - b.idx;
    });
  const explicitOrders = allChapters
    .map((c) => c.rec.order)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const explicitOrderZeroBased = explicitOrders.length > 0 && Math.min(...explicitOrders) === 0;
  const chapterOrdinalById = new Map<string, number>();
  let mainlineOrdinal = 0;
  for (const { id, rec } of allChapters) {
    const kind = readTrimmedString(rec.chapterKind ?? rec.chapter_kind);
    const isNonMainline = kind === 'interlude_bonus' || kind === 'side_story';
    const rawDisp = rec.displayNumber ?? rec.display_number;
    let dispNum: number | null = null;
    if (typeof rawDisp === 'number' && Number.isFinite(rawDisp) && rawDisp >= 1) {
      dispNum = Math.floor(rawDisp);
    } else if (typeof rawDisp === 'string' && rawDisp.trim()) {
      const m = rawDisp.trim().match(/(\d+)(?:\.\d+)?/);
      if (m) {
        const parsed = Number.parseInt(m[1]!, 10);
        if (Number.isFinite(parsed) && parsed >= 1) dispNum = parsed;
      }
    }
    let ord: number;
    if (dispNum !== null) {
      ord = dispNum;
      if (!isNonMainline) mainlineOrdinal = Math.max(mainlineOrdinal, dispNum);
    } else if (typeof rec.order === 'number' && Number.isFinite(rec.order)) {
      ord = explicitOrderZeroBased ? Math.floor(rec.order) + 1 : Math.max(1, Math.floor(rec.order));
      if (!isNonMainline) mainlineOrdinal = Math.max(mainlineOrdinal, ord);
    } else if (isNonMainline) {
      const anchorId = readTrimmedString(
        rec.sourceMainlineChapterId ?? rec.source_mainline_chapter_id,
      );
      ord =
        (anchorId ? chapterOrdinalById.get(anchorId) : undefined) ?? Math.max(1, mainlineOrdinal);
    } else {
      mainlineOrdinal += 1;
      ord = mainlineOrdinal;
    }
    chapterOrdinalById.set(id, ord);
  }

  const chapterToEpisodeIds = new Map<string, Set<string>>();
  const episodeToAllChapterIds = new Map<string, string[]>();
  const linkEpisodeChapter = (epId: string, chId: string) => {
    if (!epId || !chId) return;
    let chEps = chapterToEpisodeIds.get(chId);
    if (!chEps) {
      chEps = new Set<string>();
      chapterToEpisodeIds.set(chId, chEps);
    }
    chEps.add(epId);
    const list = episodeToAllChapterIds.get(epId) ?? [];
    if (!list.includes(chId)) list.push(chId);
    episodeToAllChapterIds.set(epId, list);
  };
  for (const { id, rec } of allChapters) {
    const singleEp = readTrimmedString(rec.episodeId ?? rec.episode_id);
    if (singleEp) linkEpisodeChapter(singleEp, id);
    for (const epId of [
      ...readUniqueStrings(rec.episodeRefs),
      ...readUniqueStrings(rec.episode_refs),
      ...readUniqueStrings(rec.episodeIds),
      ...readUniqueStrings(rec.episode_ids),
    ]) {
      linkEpisodeChapter(epId, id);
    }
  }

  const episodeToPhaseId = new Map<string, string>();
  const episodeToVolumeTitle = new Map<string, string>();
  const rawEpisodes = params.creativeFields?.episode_outlines;
  if (Array.isArray(rawEpisodes)) {
    const orderedEpisodes = rawEpisodes
      .map((raw, arrayIndex) => ({ raw, arrayIndex }))
      .filter((entry) => entry.raw && typeof entry.raw === 'object')
      .sort((a, b) => {
        const ai = (a.raw as Record<string, unknown>).index;
        const bi = (b.raw as Record<string, unknown>).index;
        const aNum = typeof ai === 'number' && Number.isFinite(ai) ? ai : a.arrayIndex;
        const bNum = typeof bi === 'number' && Number.isFinite(bi) ? bi : b.arrayIndex;
        return aNum - bNum || a.arrayIndex - b.arrayIndex;
      });
    const usedFallbackChapters = new Set<string>();
    for (let epPos = 0; epPos < orderedEpisodes.length; epPos += 1) {
      const epRec = orderedEpisodes[epPos]!.raw as Record<string, unknown>;
      const epId = readTrimmedString(epRec.id);
      const epPhaseId = readTrimmedString(
        epRec.phase_ref ?? epRec.phaseId ?? epRec.phase_id ?? epRec.volumeId ?? epRec.volume_id,
      );
      const epVolTitle = readTrimmedString(epRec.volumeTitle ?? epRec.volume_title);
      if (epId && epPhaseId) episodeToPhaseId.set(epId, epPhaseId);
      if (epId && epVolTitle) episodeToVolumeTitle.set(epId, epVolTitle);

      let matchedChId = readTrimmedString(epRec.chapterId ?? epRec.chapter_id);
      if (!matchedChId && epId && chapterRecById.has(epId)) matchedChId = epId;
      if (!matchedChId && epId && (episodeToAllChapterIds.get(epId)?.length ?? 0) > 0) {
        matchedChId = episodeToAllChapterIds.get(epId)![0]!;
      }
      if (!matchedChId && allChapters.length > 0) {
        const rawIndex =
          typeof epRec.index === 'number' && Number.isInteger(epRec.index) ? epRec.index : -1;
        const candidate =
          (rawIndex >= 0 && rawIndex < allChapters.length
            ? allChapters[rawIndex]!.id
            : undefined) ?? (epPos < allChapters.length ? allChapters[epPos]!.id : undefined);
        if (candidate && !usedFallbackChapters.has(candidate)) {
          matchedChId = candidate;
          usedFallbackChapters.add(candidate);
        }
      }
      if (epId && matchedChId) linkEpisodeChapter(epId, matchedChId);
    }
  }

  const outline = params.creativeFields?.outline;
  const rawPhases =
    outline &&
    typeof outline === 'object' &&
    Array.isArray((outline as { phases?: unknown }).phases)
      ? (outline as { phases: unknown[] }).phases
      : [];
  let rangeCursor = 1;
  const parsedPhases = rawPhases
    .map((raw, idx) => {
      if (!raw || typeof raw !== 'object') return null;
      const rec = raw as Record<string, unknown>;
      const volumeId = readTrimmedString(rec.id) || `phase-${idx + 1}`;
      const volumeTitle = readTrimmedString(rec.title) || params.formatVolumeNumber(idx + 1);
      const explicitChapterIds = new Set<string>([
        ...readUniqueStrings(rec.chapterIds),
        ...readUniqueStrings(rec.chapter_ids),
      ]);
      const explicitEpisodeIds = extractPhaseEpisodeIds(rec);
      const explicitRange = parsePhaseChapterRange(rec.chapterRange ?? rec.chapter_range);
      let estimatedRange: { from: number; to: number } | null = null;
      if (explicitRange) {
        rangeCursor = Math.max(rangeCursor, explicitRange.to + 1);
      } else {
        const est = parsePositiveIntValue(rec.estimated_chapters ?? rec.estimatedChapters);
        if (est !== null) {
          estimatedRange = { from: rangeCursor, to: rangeCursor + est - 1 };
          rangeCursor += est;
        }
      }

      const explicitCoverAssetId = readTrimmedString(rec.coverAssetId ?? rec.cover_asset_id);
      const explicitCoverRel = toProjectRelativeAssetPath(
        params.projectPath,
        readTrimmedString(rec.coverImage ?? rec.cover_image),
      );
      const explicitCoverRelKey = explicitCoverRel
        ? normalizeRelativePathForCompare(explicitCoverRel, { basePath: params.projectPath })
        : null;
      const normVolId = volumeId.toLowerCase();
      const matchedVolCover =
        (explicitCoverAssetId
          ? activeAssets.find((a) => a.assetId === explicitCoverAssetId)
          : undefined) ??
        (explicitCoverRelKey
          ? activeAssets.find(
              (a) =>
                normalizeRelativePathForCompare(a.relativePath, {
                  basePath: params.projectPath,
                }) === explicitCoverRelKey,
            )
          : undefined) ??
        (!explicitCoverAssetId && !explicitCoverRel
          ? pickAsset((a) =>
              matchesVolumeCoverAsset(
                `${a.assetId} ${a.relativePath}`.toLowerCase(),
                normVolId,
                idx + 1,
              ),
            )
          : undefined);

      return {
        volumeId,
        normVolId,
        volumeTitle,
        explicitChapterIds,
        explicitEpisodeIds,
        explicitRange,
        estimatedRange,
        cover: matchedVolCover
          ? toBindingAsset(matchedVolCover)
          : explicitCoverRel
            ? { assetId: `volume-cover-${volumeId}`, relativePath: explicitCoverRel, adopted: true }
            : null,
        allMatchedChapterIds: [] as string[],
      };
    })
    .filter((v): v is NonNullable<typeof v> => Boolean(v));

  if (parsedPhases.length > 0) {
    const phaseByNormId = new Map(parsedPhases.map((p) => [p.normVolId, p]));
    const phaseByTitle = new Map(parsedPhases.map((p) => [p.volumeTitle, p]));
    const assignChapterToPhase = (chId: string, rec: Record<string, unknown>) => {
      const directPhaseId = readTrimmedString(
        rec.volumeId ?? rec.volume_id ?? rec.phaseId ?? rec.phase_id ?? rec.phase_ref,
      ).toLowerCase();
      if (directPhaseId) {
        const hit = phaseByNormId.get(directPhaseId);
        if (hit) return hit;
      }
      for (const p of parsedPhases) {
        if (p.explicitChapterIds.has(chId)) return p;
      }
      const chEpIds = chapterToEpisodeIds.get(chId);
      if (chEpIds) {
        for (const epId of chEpIds) {
          for (const p of parsedPhases) {
            if (p.explicitEpisodeIds.has(epId)) return p;
          }
          const epPhase = episodeToPhaseId.get(epId)?.toLowerCase();
          if (epPhase) {
            const hit = phaseByNormId.get(epPhase);
            if (hit) return hit;
          }
          const epTitle = episodeToVolumeTitle.get(epId);
          if (epTitle) {
            const hit = phaseByTitle.get(epTitle);
            if (hit) return hit;
          }
        }
      }
      const ord = chapterOrdinalById.get(chId);
      if (ord !== undefined) {
        for (const p of parsedPhases) {
          if (p.explicitRange && ord >= p.explicitRange.from && ord <= p.explicitRange.to) return p;
        }
      }
      const chVolTitle = readTrimmedString(rec.volumeTitle ?? rec.volume_title);
      if (chVolTitle) {
        const hit = phaseByTitle.get(chVolTitle);
        if (hit) return hit;
      }
      if (ord !== undefined) {
        for (const p of parsedPhases) {
          if (p.estimatedRange && ord >= p.estimatedRange.from && ord <= p.estimatedRange.to)
            return p;
        }
      }
      return undefined;
    };

    for (const { id, rec } of allChapters) {
      const owner = assignChapterToPhase(id, rec);
      if (owner && !owner.allMatchedChapterIds.includes(id)) {
        owner.allMatchedChapterIds.push(id);
      }
    }
  }

  const volumes = parsedPhases
    .map((p) => {
      const selectedForVol = p.allMatchedChapterIds
        .filter((id) => selectedIdSet.has(id))
        .sort((a, b) => (selectedOrderMap.get(a) ?? 0) - (selectedOrderMap.get(b) ?? 0));
      // If this volume owned chapters in the book and ALL of them were filtered out
      // (e.g. adult-only volume in public_only export or deselected), omit it so nothing leaks.
      if (
        params.selectedChapters !== undefined &&
        p.allMatchedChapterIds.length > 0 &&
        selectedForVol.length === 0
      ) {
        return null;
      }
      return {
        volumeId: p.volumeId,
        volumeTitle: p.volumeTitle,
        ...(selectedForVol.length > 0 ? { chapterIds: selectedForVol } : {}),
        cover: p.cover,
      };
    })
    .filter((v): v is NonNullable<typeof v> => Boolean(v));

  const chapterIds = selectedIds;
  const defaultChapterId = chapterIds[0] ?? 'ch-1';

  const sceneGraph = params.creativeFields?.scene_graph;
  const sceneNodes =
    sceneGraph &&
    typeof sceneGraph === 'object' &&
    Array.isArray((sceneGraph as { nodes?: unknown }).nodes)
      ? (sceneGraph as { nodes: Array<Record<string, unknown>> }).nodes
      : [];
  const episodeToChapterId = new Map<string, string>();
  for (const [epId, chList] of episodeToAllChapterIds.entries()) {
    const firstSelected = chList.find((cid) => selectedIdSet.has(cid));
    if (firstSelected) episodeToChapterId.set(epId, firstSelected);
  }

  const usedCoverIds = new Set<string>([
    ...(cover ? [cover.assetId] : []),
    ...volumes.map((v) => v.cover?.assetId).filter((id): id is string => Boolean(id)),
  ]);
  const buildIdBoundaryPattern = (id: string) =>
    new RegExp(`(?:^|[^a-z0-9])${escapeRegExpToken(id.toLowerCase())}(?:$|[^a-z0-9])`);
  const chapterIdMatchers = [...chapterIds]
    .filter((cid) => cid.length > 0)
    .sort((a, b) => b.length - a.length)
    .map((cid) => ({ cid, pattern: buildIdBoundaryPattern(cid) }));
  const sceneNodeMatchers = sceneNodes
    .filter(
      (n): n is Record<string, unknown> & { id: string } =>
        typeof n.id === 'string' && n.id.trim().length > 0,
    )
    .map((node) => ({ node, normId: node.id.trim().toLowerCase() }))
    .sort((a, b) => b.normId.length - a.normId.length)
    .map(({ node, normId }) => ({ node, pattern: buildIdBoundaryPattern(normId) }));
  const chapterIllustrations: Array<Record<string, unknown>> = [];
  for (const asset of activeAssets) {
    if (usedCoverIds.has(asset.assetId)) continue;
    const hay = `${asset.assetId} ${asset.relativePath}`.toLowerCase();
    const isCharAvatarOrSheet =
      hay.includes('avatar') ||
      hay.includes('sheet') ||
      hay.includes('turnaround') ||
      hay.includes('portrait') ||
      hay.includes('char-') ||
      hay.includes('char_');
    const matchedChapterId = chapterIdMatchers.find(({ pattern }) => pattern.test(hay))?.cid;
    const matchedScene = sceneNodeMatchers.find(({ pattern }) => pattern.test(hay))?.node;
    const isIllustrationHint =
      hay.includes('cg') ||
      hay.includes('event') ||
      hay.includes('scene') ||
      hay.includes('illust') ||
      hay.includes('plate');

    if (!matchedChapterId && !matchedScene && (!isIllustrationHint || isCharAvatarOrSheet)) {
      continue;
    }

    const sceneEpId =
      matchedScene && typeof matchedScene.episodeId === 'string'
        ? matchedScene.episodeId
        : undefined;
    const targetChapterId =
      matchedChapterId ??
      (sceneEpId ? episodeToChapterId.get(sceneEpId) : undefined) ??
      defaultChapterId;
    chapterIllustrations.push({
      chapterId: targetChapterId,
      ...(matchedScene && typeof matchedScene.id === 'string' ? { sceneId: matchedScene.id } : {}),
      placement: 'chapter_header',
      variant: hay.includes('mono') || hay.includes('sketch') ? 'mono_sketch_plate' : 'color_cg',
      asset: toBindingAsset(asset),
    });
  }

  const pendingDrafts = params.visualProposals
    .filter((p) => p.opStatus === 'draft' || p.opStatus === 'awaiting_author_approval')
    .map((p) => ({
      proposalId: p.proposalId,
      title: p.title,
      targetSubjectKind: p.targetSubjectKind,
      targetSubjectId: p.targetSubjectId,
    }));

  return {
    ...(cover ? { cover } : { cover: null }),
    ...(volumes.length > 0 ? { volumes } : {}),
    ...(chapterIllustrations.length > 0 ? { chapterIllustrations } : {}),
    ...(pendingDrafts.length > 0 ? { pendingDrafts } : {}),
  };
}

function ExportVisualHydrationGate({
  projectId,
  projectPath,
}: {
  projectId: string | null;
  projectPath: string | null;
}) {
  useVisualHostHydration({ projectId, projectPath });
  return null;
}

export function ExportDialog({ open = true, onClose }: { open?: boolean; onClose: () => void }) {
  const { resolvedLocale, project, projectOpenEpoch, novelChapters, creativeFields } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      project: s.currentProject,
      projectOpenEpoch: s.projectOpenEpoch,
      novelChapters: s.novelChapters,
      creativeFields: s.creativeFields,
    })),
  );
  const { visualAssets, visualProposals } = useVisualStudioStore(
    useShallow((s) => ({
      visualAssets: s.visualAssets,
      visualProposals: s.visualProposals,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const [format, setFormat] = useState<ExportFormat>('md');
  const [includeVisuals, setIncludeVisuals] = useState(false);
  const [includeCover, setIncludeCover] = useState(true);
  const [includeIllustrations, setIncludeIllustrations] = useState(true);
  const [publicSafeVisuals, setPublicSafeVisuals] = useState(true);
  const [preflightReport, setPreflightReport] = useState<ExportVisualPreflightReport | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [preflightSeq, setPreflightSeq] = useState(0);
  const [dualTrackScope, setDualTrackScope] = useState<DualTrackExportScope>('public_only');
  const [ipcProfile, setIpcProfile] = useState<BookDistributionProfile | null>(null);
  const [diskOverrides, setDiskOverrides] = useState<Record<string, ParsedChapterOverrideMeta>>({});
  const [cacheTick, setCacheTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<'saving' | 'capturing' | 'building' | 'checking'>('saving');
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const alive = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const openedProjectPathRef = useRef<string | null>(project?.path ?? null);
  const motion = useDialogMotion(open);

  useModalStackRegistration('export-dialog', open, 'dialog', () => {
    if (!busyRef.current) onCloseRef.current();
  });

  useEffect(() => {
    if (!open) {
      openedProjectPathRef.current = null;
      return;
    }
    const currentPath = project?.path ?? null;
    if (!currentPath) {
      if (!busyRef.current) onCloseRef.current();
      return;
    }
    if (
      openedProjectPathRef.current &&
      !sameProjectPath(openedProjectPathRef.current, currentPath)
    ) {
      if (!busyRef.current) onCloseRef.current();
      return;
    }
    if (!openedProjectPathRef.current) {
      openedProjectPathRef.current = currentPath;
    }
  }, [open, project?.path]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (busyRef.current) return;
      if (!useModalStackStore.getState().isTopModal('export-dialog')) return;
      if (document.querySelector('[role="alertdialog"], [role="listbox"], [role="menu"]')) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const exportLocaleLabels = useMemo<ExportLocaleLabels>(() => {
    const fallback = resolveExportLocaleLabels(resolvedLocale);
    const untitled = t('export.builder.untitledBook');
    return {
      langTag: resolvedLocale || fallback.langTag,
      untitledWork: untitled !== 'export.builder.untitledBook' ? untitled : fallback.untitledWork,
      formatChapterNumber: (num: string) => {
        const trimmed = num.trim();
        if (hasKnownChapterPrefix(trimmed)) return trimmed;
        const rendered = t('export.builder.chapterPrefix', { number: trimmed });
        return rendered !== 'export.builder.chapterPrefix'
          ? rendered
          : fallback.formatChapterNumber(trimmed);
      },
      formatSideStoryNumber: (num: string) => {
        const trimmed = num.trim();
        if (hasKnownSideStoryPrefix(trimmed)) return trimmed;
        const rendered = t('export.builder.sideStoryPrefix', { number: trimmed });
        return rendered !== 'export.builder.sideStoryPrefix'
          ? rendered
          : fallback.formatSideStoryNumber(trimmed);
      },
      formatVolumeNumber: (num: number) => {
        const rendered = t('export.builder.volumeTitle', { number: num });
        return rendered !== 'export.builder.volumeTitle'
          ? rendered
          : fallback.formatVolumeNumber(num);
      },
    };
  }, [resolvedLocale, t]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const prevOpenRef = useRef(open);
  useEffect(() => {
    const opened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!opened) return;
    setError(null);
    setPreflightError(null);
    setPreflightLoading(false);
  }, [open]);
  useEffect(() => {
    if (!open) return undefined;
    return subscribeWritingRulesCache(() => {
      if (!getCachedWritingRules(project?.path)) setIpcProfile(null);
      setCacheTick((n) => n + 1);
    });
  }, [open, project?.path]);
  useEffect(() => {
    let cancelled = false;
    if (!open) return undefined;
    setIpcProfile(null);
    if (!project?.path)
      return () => {
        cancelled = true;
      };
    void resolveExportWritingRules(project.path).then((cfg) => {
      if (!cancelled && cfg) {
        setIpcProfile(cfg.bookDistributionProfile);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, project?.path, projectOpenEpoch]);
  const effectiveProfile: BookDistributionProfile = useMemo(() => {
    const cached = getCachedWritingRules(project?.path);
    if (cached) return cached.bookDistributionProfile;
    if (ipcProfile) return ipcProfile;
    return resolveFallbackProfile(project, creativeFields as Record<string, unknown> | undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, creativeFields, ipcProfile, cacheTick]);
  useEffect(() => {
    let cancelled = false;
    if (!open) return undefined;
    if (effectiveProfile !== 'dual_track_hybrid' || !project?.path) {
      setDiskOverrides({});
      return () => {
        cancelled = true;
      };
    }
    void readDiskOverridesForProject(project.path).then((loaded) => {
      if (!cancelled) {
        setDiskOverrides(loaded);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, effectiveProfile, project?.path]);
  const externalOverrides = useMemo<Record<string, ParsedChapterOverrideMeta>>(() => {
    if (effectiveProfile === 'adult_native_r18') return {};
    if (effectiveProfile === 'dual_track_hybrid') {
      return {
        ...readLocalOverridesForProject(project?.path),
        ...diskOverrides,
      };
    }
    return readLocalOverridesForProject(project?.path);
  }, [effectiveProfile, project?.path, diskOverrides]);
  const chapterHintMap = useMemo(
    () =>
      buildChapterHintMap(
        novelChapters ?? [],
        creativeFields as Record<string, unknown> | undefined,
        externalOverrides,
      ),
    [novelChapters, creativeFields, externalOverrides],
  );
  const previewExcludedLabels = useMemo(() => {
    const out: string[] = [];
    for (const item of chapterHintMap.values()) {
      if (item.isInternalUnlocked) out.push(item.label);
    }
    return out;
  }, [chapterHintMap]);
  const visualOptions = useMemo<ManuscriptExportVisualOptions>(
    () => ({
      includeCover,
      includeVolumeCovers: includeIllustrations,
      includeChapterIllustrations: includeIllustrations,
      includeSceneIllustrations: includeIllustrations,
      includeCharacterGallery: false,
      includeAtlasInserts: false,
      publicOnlyRedaction: publicSafeVisuals,
      wipePrivatePromptMetadata: publicSafeVisuals,
      maxImageLongEdgePx: 1600,
      markdownImageMode: 'bundle_zip_with_images',
    }),
    [includeCover, includeIllustrations, publicSafeVisuals],
  );

  const unadoptedDraftCount = useMemo(
    () =>
      visualProposals.filter(
        (p) => p.opStatus === 'draft' || p.opStatus === 'awaiting_author_approval',
      ).length,
    [visualProposals],
  );

  const previewExportScope = useMemo(
    () => resolveManuscriptExportScope(effectiveProfile, dualTrackScope),
    [effectiveProfile, dualTrackScope],
  );

  const previewVisualOptions = useMemo<ManuscriptExportVisualOptions>(
    () =>
      previewExportScope === 'public_only'
        ? {
            ...visualOptions,
            publicOnlyRedaction: true,
            wipePrivatePromptMetadata: true,
          }
        : visualOptions,
    [previewExportScope, visualOptions],
  );

  const previewSelectedChapters = useMemo(() => {
    const list = novelChapters ?? [];
    return list.filter((ch) => {
      const hint = chapterHintMap.get(ch.id);
      if (hint?.isAuthorOnly) return false;
      return previewExportScope !== 'public_only' || !hint?.isInternalUnlocked;
    });
  }, [novelChapters, previewExportScope, chapterHintMap]);

  const exportVisualBindings = useMemo(() => {
    if (!project?.path) return undefined;
    return buildExportVisualBindings({
      projectPath: project.path,
      projectCoverImage: project.coverImage,
      visualAssets,
      creativeFields: creativeFields as Record<string, unknown> | undefined,
      novelChapters: novelChapters ?? [],
      selectedChapters: previewSelectedChapters,
      visualProposals,
      formatVolumeNumber: exportLocaleLabels.formatVolumeNumber,
      publicOnlyRedaction: previewVisualOptions.publicOnlyRedaction,
    });
  }, [
    project?.path,
    project?.coverImage,
    visualAssets,
    creativeFields,
    novelChapters,
    previewSelectedChapters,
    visualProposals,
    exportLocaleLabels.formatVolumeNumber,
    previewVisualOptions.publicOnlyRedaction,
  ]);

  const preflightActive = includeVisuals || format === 'epub3';

  useEffect(() => {
    let cancelled = false;
    if (!open) return undefined;
    if (!preflightActive || !project?.path) {
      setPreflightReport(null);
      setPreflightError(null);
      setPreflightLoading(false);
      return () => {
        cancelled = true;
      };
    }
    setPreflightLoading(true);
    setPreflightError(null);
    void visualStudioApi
      .exportVisualPreflight({
        projectPath: project.path,
        visualOptions: previewVisualOptions,
        exportScope: previewExportScope,
        bookDistributionProfile: effectiveProfile,
        ...(exportVisualBindings ? { bindings: exportVisualBindings } : {}),
      })
      .then((res) => {
        if (cancelled) return;
        setPreflightLoading(false);
        if (res.ok) {
          setPreflightReport(res.data);
          setPreflightError(null);
        } else {
          setPreflightReport(null);
          setPreflightError(res.unavailable ? null : res.error);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    preflightActive,
    project?.path,
    previewVisualOptions,
    previewExportScope,
    effectiveProfile,
    exportVisualBindings,
    preflightSeq,
  ]);

  const handleExport = async () => {
    if (busyRef.current) return;
    const original = useAppStore.getState().currentProject;
    let scopeChanged = false;
    const unsubscribe = useAppStore.subscribe((state) => {
      if (
        !sameProjectPath(state.currentProject?.path, original?.path) ||
        state.currentProject?.projectId !== original?.projectId
      ) {
        scopeChanged = true;
      }
    });
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setPhase('saving');
    try {
      if (
        !original?.path ||
        !original.projectId ||
        !sameProjectPath(original.path, project?.path)
      ) {
        throw new Error('manuscript-export:identity-mismatch');
      }
      const ensureScope = () => {
        const state = useAppStore.getState();
        if (
          !alive.current ||
          scopeChanged ||
          !sameProjectPath(state.currentProject?.path, original.path) ||
          state.currentProject?.projectId !== original.projectId
        ) {
          throw new Error('manuscript-export:project-changed');
        }
        return state;
      };
      const resolvedRules = await resolveExportWritingRules(original.path);
      const stateAfterRules = ensureScope();
      if (alive.current && resolvedRules) {
        setIpcProfile(resolvedRules.bookDistributionProfile);
      }
      const resolvedProfile: BookDistributionProfile =
        resolvedRules?.bookDistributionProfile ??
        getCachedWritingRules(original.path)?.bookDistributionProfile ??
        ipcProfile ??
        resolveFallbackProfile(
          stateAfterRules.currentProject,
          stateAfterRules.creativeFields as Record<string, unknown> | undefined,
        );
      const exportScope = resolveManuscriptExportScope(resolvedProfile, dualTrackScope);

      const saved = await stateAfterRules.flushDirty();
      if (saved.failed.length || saved.error) throw new Error('manuscript-export:save-failed');
      if (ensureScope().hasUnsavedProjectChanges())
        throw new Error('manuscript-export:edits-pending');
      const wantsVisualBundle = (includeVisuals && format !== 'txt') || format === 'epub3';
      const effectiveVisualOptions: ManuscriptExportVisualOptions =
        exportScope === 'public_only'
          ? {
              ...visualOptions,
              publicOnlyRedaction: true,
              wipePrivatePromptMetadata: true,
            }
          : visualOptions;
      setPhase('capturing');
      const snapshot = await captureManuscriptExport(
        wantsVisualBundle
          ? {
              projectPath: original.path,
              registryId: original.projectId,
              visualOptions: effectiveVisualOptions,
            }
          : { projectPath: original.path, registryId: original.projectId },
      );
      if (ensureScope().hasUnsavedProjectChanges())
        throw new Error('manuscript-export:edits-pending');

      let activeOverrides = externalOverrides;
      let activeHintMap = chapterHintMap;
      if (resolvedProfile === 'dual_track_hybrid') {
        const freshLocal = readLocalOverridesForProject(original.path);
        const freshDisk = await readDiskOverridesForProject(original.path);
        const liveState = ensureScope();
        if (liveState.hasUnsavedProjectChanges())
          throw new Error('manuscript-export:edits-pending');
        activeOverrides = { ...freshLocal, ...diskOverrides, ...freshDisk };
        activeHintMap = buildChapterHintMap(
          liveState.novelChapters ?? [],
          liveState.creativeFields as Record<string, unknown> | undefined,
          activeOverrides,
        );
      } else if (exportScope === 'public_only') {
        const freshLocal = readLocalOverridesForProject(original.path);
        const liveState = ensureScope();
        activeOverrides = freshLocal;
        activeHintMap = buildChapterHintMap(
          liveState.novelChapters ?? [],
          liveState.creativeFields as Record<string, unknown> | undefined,
          activeOverrides,
        );
      }

      const inspectedSnapshotChapters = snapshot.chapters.map((chapter) => ({
        chapter,
        meta: inspectSnapshotChapter(chapter, activeHintMap, activeOverrides),
      }));

      const filteredEntries = inspectedSnapshotChapters.filter(
        (entry) => !shouldExcludeSnapshotChapter(entry.meta, exportScope),
      );

      if (
        exportScope === 'public_only' &&
        snapshot.chapters.length > 0 &&
        filteredEntries.length === 0
      ) {
        setError(t('writingRulesStudio.export.allExcludedError'));
        return;
      }

      const chapters: ChapterManuscript[] = filteredEntries.map(({ chapter, meta }) => ({
        id: chapter.id,
        title: chapter.title,
        body: chapter.body,
        displayNumber: meta.displayNumber,
        chapterKind: meta.chapterKind,
        volumeTitle: meta.volumeTitle,
      }));
      if (
        !chapters.some(
          (chapter) =>
            prepareChapterBodyForExport(chapter.body, chapter.title, exportScope).length > 0,
        )
      ) {
        setError(t('export.empty'));
        return;
      }
      const filename = exportFilename(snapshot.project.name, format === 'epub3' ? 'epub' : format);
      setPhase('building');
      const asyncBridge = getAsyncShellBridge();
      const canNativePdf =
        format === 'pdf' && typeof asyncBridge?.fs?.exportManuscriptPdf === 'function';
      const liveStateForBindings = ensureScope();
      const liveVisualBindings = wantsVisualBundle
        ? buildExportVisualBindings({
            projectPath: original.path,
            projectCoverImage: liveStateForBindings.currentProject?.coverImage,
            visualAssets: useVisualStudioStore.getState().visualAssets,
            creativeFields: liveStateForBindings.creativeFields as
              | Record<string, unknown>
              | undefined,
            novelChapters: liveStateForBindings.novelChapters ?? [],
            selectedChapters: chapters,
            visualProposals: useVisualStudioStore.getState().visualProposals,
            formatVolumeNumber: exportLocaleLabels.formatVolumeNumber,
            publicOnlyRedaction: effectiveVisualOptions.publicOnlyRedaction,
          })
        : undefined;
      const bundleInput: ExportVisualBundleInput = {
        projectPath: original.path,
        title: snapshot.project.name,
        locale: resolvedLocale,
        format,
        exportScope,
        bookDistributionProfile: resolvedProfile,
        chapters: chapters.map((ch, idx) => ({
          id: ch.id ?? `ch-${idx + 1}`,
          title: ch.title,
          body: prepareChapterBodyForExport(ch.body, ch.title, exportScope),
          ...(ch.displayNumber ? { displayNumber: ch.displayNumber } : {}),
          ...(ch.chapterKind ? { chapterKind: ch.chapterKind } : {}),
          ...(ch.volumeTitle ? { volumeTitle: ch.volumeTitle } : {}),
        })),
        visualOptions: effectiveVisualOptions,
        ...(liveVisualBindings ? { bindings: liveVisualBindings } : {}),
      };
      let bundleResult: Awaited<ReturnType<typeof visualStudioApi.exportVisualBundle>> | null =
        null;
      if (wantsVisualBundle) {
        try {
          bundleResult = await visualStudioApi.exportVisualBundle(bundleInput);
        } catch (bundleErr) {
          bundleResult = {
            ok: false,
            error: bundleErr instanceof Error ? bundleErr.message : String(bundleErr),
          };
        }
        const rawData =
          bundleResult.ok && bundleResult.data && typeof bundleResult.data === 'object'
            ? (bundleResult.data as unknown as Record<string, unknown>)
            : null;
        const payloadFailed = rawData !== null && rawData.ok === false;
        const payloadExplicitError =
          payloadFailed && typeof rawData.error === 'string' && rawData.error.trim().length > 0
            ? rawData.error.trim()
            : null;
        const allowEpubFallbackOnUnavailable =
          format === 'epub3' && bundleResult.ok === false && bundleResult.unavailable === true;
        if ((!bundleResult.ok && !allowEpubFallbackOnUnavailable) || payloadFailed) {
          const detail =
            payloadExplicitError ?? (!bundleResult.ok ? bundleResult.error.trim() : '');
          const mappedCode = manuscriptExportErrorCode(new Error(detail));
          const message =
            mappedCode !== 'unknown'
              ? t(`export.errors.${mappedCode}`)
              : detail
                ? `${t('export.failed')}: ${detail}`
                : t('export.errors.unknown');
          if (alive.current) {
            setError(message);
            showToast(message, 'error');
          }
          return;
        }
      }
      const bundlePayload =
        bundleResult &&
        bundleResult.ok &&
        bundleResult.data &&
        typeof bundleResult.data === 'object'
          ? (bundleResult.data as unknown as Record<string, unknown>)
          : null;
      const nativeBinaryBuffer = coerceBinaryBuffer(bundlePayload?.buffer);
      const nativeHtml = typeof bundlePayload?.html === 'string' ? bundlePayload.html : null;
      const nativeText = typeof bundlePayload?.text === 'string' ? bundlePayload.text : null;
      const buildOpts = { locale: resolvedLocale, labels: exportLocaleLabels, exportScope };

      const content =
        format === 'md'
          ? (nativeBinaryBuffer ?? nativeText ?? buildMarkdownManuscript(chapters, buildOpts))
          : format === 'docx'
            ? (nativeBinaryBuffer ?? buildDocxPackage(chapters, buildOpts))
            : format === 'epub3'
              ? (nativeBinaryBuffer ??
                buildEpub3FallbackPackage({
                  title: snapshot.project.name,
                  chapters,
                  locale: resolvedLocale,
                  labels: exportLocaleLabels,
                  exportScope,
                }))
              : canNativePdf
                ? (nativeHtml ??
                  buildPdfHtmlManuscript({
                    title: snapshot.project.name,
                    chapters,
                    locale: resolvedLocale,
                    labels: exportLocaleLabels,
                    exportScope,
                  }))
                : buildPlainTextManuscript(chapters, buildOpts);
      setPhase('checking');
      await assertManuscriptExportCurrent(snapshot);
      if (ensureScope().hasUnsavedProjectChanges())
        throw new Error('manuscript-export:edits-pending');
      if (format === 'md') {
        if (content instanceof Uint8Array) {
          const zipFilename = exportFilename(snapshot.project.name, 'zip');
          downloadBlob(new Blob([content], { type: 'application/zip' }), zipFilename);
        } else {
          downloadBlob(new Blob([content], { type: 'text/markdown' }), filename);
        }
      } else if (format === 'txt') {
        downloadBlob(new Blob([content], { type: 'text/plain' }), filename);
      } else if (format === 'epub3') {
        downloadBlob(new Blob([content], { type: 'application/epub+zip' }), filename);
      } else if (format === 'docx') {
        downloadBlob(
          new Blob([content], {
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          }),
          filename,
        );
      } else if (canNativePdf) {
        const pdfRes = await asyncBridge!.fs.exportManuscriptPdf({
          suggestedFileName: filename,
          locale: resolvedLocale,
          title: snapshot.project.name,
          html: String(content),
        });
        if (pdfRes?.cancelled) {
          return;
        }
        if (!pdfRes?.ok) {
          throw new Error(pdfRes?.error || 'manuscript-export:unknown');
        }
        if (pdfRes.outputPath) {
          callDesktopOptional('system', 'showItemInFolder', pdfRes.outputPath);
        }
      } else {
        // Legacy fallback when preload bridge lacks exportManuscriptPdf (e.g. DOM print boundary tests).
        const win = window.open('', '_blank');
        if (!win) throw new Error('manuscript-export:print-blocked');
        win.document.write(
          '<html><head><style>body{font-family:"Noto Serif SC","Noto Serif CJK SC","Noto Serif CJK TC","Noto Serif CJK JP","Source Han Serif SC","Songti SC","SimSun","WenQuanYi Zen Hei",Georgia,serif;padding:2rem;line-height:1.6;}</style></head><body><pre style="white-space:pre-wrap;"></pre></body></html>',
        );
        win.document.close();
        win.document.title = filename;
        win.document.querySelector('pre')!.textContent = String(content);
        win.print();
      }
      onClose();
    } catch (err) {
      if (alive.current) {
        const message = t(`export.errors.${manuscriptExportErrorCode(err)}`);
        setError(message);
        showToast(message, 'error');
      }
    } finally {
      unsubscribe();
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };

  return (
    <>
      {open && (
        <ExportVisualHydrationGate
          projectId={project?.projectId ?? null}
          projectPath={project?.path ?? null}
        />
      )}
      <Dialog
        open={open}
        onOpenChange={(_, data) => {
          if (!data.open && !busy) onClose();
        }}
        {...motion.dialog}
      >
        <DialogSurface
          className="closure-global-dialog closure-global-dialog--sm"
          {...motion.surface}
        >
          <DialogBody>
            <DialogTitle
              action={
                <Button
                  appearance="subtle"
                  size="small"
                  icon={<FluentIcon name="close" />}
                  aria-label={t('fluent.close')}
                  disabled={busy}
                  onClick={onClose}
                />
              }
            >
              {t('export.title')}
            </DialogTitle>
            <DialogContent>
              <p>{t('export.saveBoundary')}</p>
              {error && <FieldError role="alert">{error}</FieldError>}
              {busy && (
                <InlineNotice intent="neutral" compact animated={false} role="status">
                  {t(`export.phases.${phase}`)}
                </InlineNotice>
              )}
              {effectiveProfile === 'dual_track_hybrid' && (
                <div
                  data-testid="export-dual-track-guard"
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    padding: '10px 12px',
                    marginBottom: 10,
                    borderRadius: 'var(--borderRadiusMedium)',
                    border: '1px solid var(--colorNeutralStroke2)',
                    background: 'var(--colorNeutralBackground2)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <strong style={{ fontSize: 12.5 }}>
                      {t('writingRulesStudio.export.dualTrackTitle')}
                    </strong>
                    {dualTrackScope === 'public_only' && (
                      <Badge
                        size="small"
                        appearance="tint"
                        color={previewExcludedLabels.length > 0 ? 'warning' : 'subtle'}
                        data-testid="export-excluded-badge"
                      >
                        {previewExcludedLabels.length > 0
                          ? t('writingRulesStudio.export.excludedBadge', {
                              count: previewExcludedLabels.length,
                              chapters: previewExcludedLabels.join(', '),
                            })
                          : t('writingRulesStudio.export.excludedNoneBadge')}
                      </Badge>
                    )}
                  </div>
                  <RadioGroup
                    disabled={busy}
                    value={dualTrackScope}
                    aria-label={t('writingRulesStudio.export.dualTrackTitle')}
                    onChange={(_, data) => setDualTrackScope(data.value as DualTrackExportScope)}
                  >
                    <Radio
                      value="public_only"
                      data-testid="export-scope-public-only"
                      label={t('writingRulesStudio.export.scopePublicOnly')}
                    />
                    <Radio
                      value="full_archive"
                      data-testid="export-scope-full-archive"
                      label={t('writingRulesStudio.export.scopeFullArchive')}
                    />
                  </RadioGroup>
                </div>
              )}
              {effectiveProfile === 'adult_native_r18' && (
                <div data-testid="export-r18-native-status" style={{ marginBottom: 10 }}>
                  <Badge
                    size="small"
                    appearance="tint"
                    color="informative"
                    data-testid="export-r18-native-badge"
                  >
                    {t('writingRulesStudio.export.r18NativeBadge', {
                      count: Array.isArray(novelChapters) ? novelChapters.length : 0,
                    })}
                  </Badge>
                </div>
              )}
              <RadioGroup
                className="export-format-options"
                disabled={busy}
                value={format}
                onChange={(_, data) => {
                  const next = data.value as ExportFormat;
                  setFormat(next);
                  if (next === 'epub3') setIncludeVisuals(true);
                }}
                aria-label={t('export.title')}
              >
                {(['md', 'txt', 'docx', 'pdf', 'epub3'] as ExportFormat[]).map((value) => (
                  <Radio
                    key={value}
                    value={value}
                    label={value === 'epub3' ? 'EPUB 3' : value.toUpperCase()}
                  />
                ))}
              </RadioGroup>
              {/* Wave 9B: Visual export toggle & non-blocking visual preflight checklist */}
              <div
                data-testid="export-visual-section"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  marginTop: 12,
                  padding: '10px 12px',
                  borderRadius: 'var(--borderRadiusMedium)',
                  border: '1px solid var(--colorNeutralStroke2)',
                  background: 'var(--colorNeutralBackground2)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <Switch
                    checked={includeVisuals}
                    disabled={busy}
                    data-testid="export-include-visuals-switch"
                    label={t('export.visual.includeSwitch')}
                    onChange={(_, data) => setIncludeVisuals(Boolean(data.checked))}
                  />
                </div>
                {preflightActive && (
                  <div
                    data-testid="export-visual-preflight"
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      paddingTop: 6,
                      borderTop: '1px solid var(--colorNeutralStroke2)',
                      fontSize: 'var(--fontSizeBase200)',
                    }}
                  >
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      <Checkbox
                        checked={includeCover}
                        disabled={busy}
                        label={t('export.visual.includeCover')}
                        onChange={(_, data) => setIncludeCover(Boolean(data.checked))}
                      />
                      <Checkbox
                        checked={includeIllustrations}
                        disabled={busy}
                        label={t('export.visual.includeIllustrations')}
                        onChange={(_, data) => setIncludeIllustrations(Boolean(data.checked))}
                      />
                      <Checkbox
                        checked={publicSafeVisuals}
                        disabled={busy}
                        label={t('export.visual.publicSafeVisuals')}
                        onChange={(_, data) => setPublicSafeVisuals(Boolean(data.checked))}
                      />
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <FluentIcon name="sparkle" width={14} height={14} />
                        <span>{t('export.visual.preflightTitle')}</span>
                      </strong>
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={busy || preflightLoading}
                        data-testid="export-visual-preflight-refresh"
                        onClick={() => setPreflightSeq((n) => n + 1)}
                      >
                        {preflightLoading
                          ? t('export.visual.checking')
                          : t('export.visual.recheck')}
                      </Button>
                    </div>
                    {format === 'txt' && (
                      <p style={{ margin: 0, color: 'var(--colorNeutralForeground3)' }}>
                        {t('export.visual.txtPlainHint')}
                      </p>
                    )}
                    {preflightError && (
                      <InlineNotice
                        intent="neutral"
                        compact
                        animated={false}
                        style={{ margin: 0, color: 'var(--warning)' }}
                        role="status"
                      >
                        {preflightError}
                      </InlineNotice>
                    )}
                    {preflightReport && (
                      <div
                        data-testid="export-preflight-summary"
                        style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}
                      >
                        <Badge
                          size="small"
                          appearance="tint"
                          color={preflightReport.hasCover ? 'success' : 'warning'}
                        >
                          {preflightReport.hasCover
                            ? preflightReport.coverDimensions
                              ? t('export.visual.coverDimensions', {
                                  width: preflightReport.coverDimensions.width,
                                  height: preflightReport.coverDimensions.height,
                                })
                              : t('export.visual.coverReady')
                            : t('export.visual.coverMissing')}
                        </Badge>
                        <Badge size="small" appearance="tint" color="informative">
                          {t('export.visual.volumeCovers', {
                            covered: preflightReport.volumeCoverCoverage.covered,
                            total: preflightReport.volumeCoverCoverage.total,
                          })}
                        </Badge>
                        <Badge size="small" appearance="tint" color="subtle">
                          {t('export.visual.illustrationsCount', {
                            count:
                              preflightReport.chapterIllustrationCount +
                              preflightReport.sceneIllustrationCount,
                          })}
                        </Badge>
                      </div>
                    )}
                    {((preflightReport?.issues.length ?? 0) > 0 || unadoptedDraftCount > 0) && (
                      <ul
                        data-testid="export-preflight-issues"
                        style={{
                          margin: 0,
                          paddingLeft: 16,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 4,
                        }}
                      >
                        {preflightReport?.issues.map((issue, idx) => {
                          const issueKey = `export.visual.issues.${issue.code}`;
                          const localizedIssue = t(issueKey);
                          const issueText =
                            localizedIssue !== issueKey ? localizedIssue : issue.messageZh; // i18n-guard-allow: fallback when key absent
                          return (
                            <li
                              key={`${issue.code}-${issue.subjectId}-${idx}`}
                              data-preflight-issue={issue.code}
                              style={{
                                color:
                                  issue.severity === 'error'
                                    ? 'var(--error)'
                                    : issue.severity === 'warning'
                                      ? 'var(--warning)'
                                      : 'var(--colorNeutralForeground2)',
                              }}
                            >
                              {issueText}
                            </li>
                          );
                        })}
                        {unadoptedDraftCount > 0 && (
                          <li
                            data-preflight-issue="unadopted_draft_proposals"
                            style={{ color: 'var(--warning)' }}
                          >
                            {t('export.visual.unadoptedDrafts', { count: unadoptedDraftCount })}
                          </li>
                        )}
                      </ul>
                    )}
                    <p
                      data-testid="export-preflight-nonblocking-note"
                      style={{ margin: 0, color: 'var(--colorNeutralForeground3)' }}
                    >
                      {t('export.visual.nonblockingNote')}
                    </p>
                  </div>
                )}
              </div>
            </DialogContent>
            <DialogActions>
              <Button onClick={onClose} disabled={busy}>
                {t('common.cancel')}
              </Button>
              <Button
                appearance="primary"
                onClick={() => {
                  void handleExport();
                }}
                disabled={busy}
              >
                {busy ? t('export.exporting') : t('export.download')}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}
