/**
 * Pure material path, normalization, hashing, paragraph-range & marker-rebuild helpers.
 * Extracted from `ipc/toolHandlers/materialIngest.ts` and `db/materialIndexer.ts`
 * so `db/`, `research/`, and `runtime/` share a single zero-upward-dep source.
 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import type {
  MaterialChapterConfidence,
  MaterialChapterMethod,
  MaterialFormat,
  ParsedChapterMarker,
  SubtitleFormat,
} from '@closure/shared-contracts';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';
import { mapChaptersToBlockRanges } from './materialParagraphMap';

export const MATERIAL_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MATERIAL_IMPORT_MAX_BATCH = 250;

export const MATERIAL_ALLOWED_EXTENSIONS = [
  '.txt',
  '.md',
  '.markdown',
  '.docx',
  '.pdf',
  '.epub',
  '.pptx',
  '.xlsx',
  '.csv',
  '.tsv',
  '.html',
  '.htm',
  '.srt',
  '.ass',
  '.vtt',
] as const;

export const MATERIAL_REJECTION_KINDS = [
  'unsupported-format',
  'too-large',
  'batch-overflow',
] as const;
export type MaterialRejectionKind = (typeof MATERIAL_REJECTION_KINDS)[number];

export function materialIdFor(scope: 'global', sourcePath: string): string;
export function materialIdFor(
  scope: 'project' | 'global',
  sourcePath: string,
  projectId: string,
): string;
export function materialIdFor(
  scope: 'project' | 'global',
  sourcePath: string,
  projectId?: string,
): string {
  if (scope === 'project') {
    if (projectId === undefined || projectId === null || projectId === '') {
      throw new Error(
        'materialIdFor: project lane requires registry projectId (S1/S2 cross-project material collision fix)',
      );
    }
    return `mat-${createHash('sha256')
      .update(`project\0${projectId}\0${sourcePath}`, 'utf-8')
      .digest('hex')
      .slice(0, 12)}`;
  }
  return `mat-${createHash('sha256').update(`global\0${sourcePath}`, 'utf-8').digest('hex').slice(0, 12)}`;
}

export function materialSourcePath(scope: 'project' | 'global', relInMaterials: string): string {
  return scope === 'project' ? `materials/${relInMaterials}` : relInMaterials;
}

export function normalizeMaterialRelPath(input: string): string | null {
  const rel = input.replace(/^[\\]+/, '').replace(/\\/g, '/');
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return null;
  if (!rel) return null;
  const normalized = path.posix.normalize(rel);
  if (normalized === '.' || normalized === '' || normalized.startsWith('../')) return null;
  if (normalized.split('/').some((seg) => seg.startsWith('.'))) return null;
  return normalized;
}

export function derivedRelPathFor(relInMaterials: string): string {
  const dir = path.posix.dirname(relInMaterials);
  const rawStem = path.posix.basename(relInMaterials, path.posix.extname(relInMaterials));
  const stem = sanitizeDiskName(rawStem) || 'untitled';
  return dir === '.' ? `.derived/${stem}.md` : `.derived/${dir}/${stem}.md`;
}

export function normalizeMaterialText(content: string): string {
  const bomStripped = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  return bomStripped.replace(/\r\n?/g, '\n');
}

export function isSubtitleFormat(format: MaterialFormat): format is SubtitleFormat {
  return format === 'srt' || format === 'ass' || format === 'vtt';
}

export function hashSourceFileBytes(absPath: string): string | undefined {
  try {
    const hash = createHash('sha256');
    // sync-fs-allow: moved-stat-cache
    const fd = openSync(absPath, 'r');
    try {
      const window = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        // sync-fs-allow: moved-stat-cache
        const read = readSync(fd, window, 0, window.length, null);
        if (read === 0) break;
        hash.update(window.subarray(0, read));
      }
    } finally {
      // sync-fs-allow: moved-stat-cache
      closeSync(fd);
    }
    return `sha256:${hash.digest('hex')}`;
  } catch {
    return undefined;
  }
}

const THEMATIC_BREAK_RE = /^([-_*])(?:[ \t]*\1){2,}$/;
const MARKER_LINE_RE = /^<!--\s*mat-chapter\s+(.*?)\s*-->$/;

function isWsCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0b || code === 0x0c || code === 0x0d;
}

export interface MaterialParagraphBlock {
  start: number;
  end: number;
}

export function splitParagraphBlocks(text: string): MaterialParagraphBlock[] {
  const blocks: MaterialParagraphBlock[] = [];
  const len = text.length;
  let runStart = -1;
  let runEnd = -1;
  let runLines = 0;

  const flush = () => {
    if (runStart >= 0) {
      const body = text.slice(runStart, runEnd);
      const noNumber =
        runLines === 1 && (THEMATIC_BREAK_RE.test(body) || MARKER_LINE_RE.test(body));
      if (!noNumber) blocks.push({ start: runStart, end: runEnd });
      runStart = -1;
      runEnd = -1;
      runLines = 0;
    }
  };

  let lineStart = 0;
  while (lineStart <= len) {
    const nl = text.indexOf('\n', lineStart);
    const lineEnd = nl === -1 ? len : nl;
    let s = lineStart;
    while (s < lineEnd && isWsCode(text.charCodeAt(s))) s++;
    if (s >= lineEnd) {
      flush();
    } else {
      let e = lineEnd;
      while (e > s && isWsCode(text.charCodeAt(e - 1))) e--;
      if (runStart < 0) runStart = s;
      runEnd = e;
      runLines += 1;
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  flush();
  return blocks;
}

export function stripChapterMarkerLines(derived: string): string {
  const lines = derived.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (MARKER_LINE_RE.test(lines[i]!.trim())) {
      if (lines[i + 1] !== undefined && lines[i + 1]!.trim() === '') i += 1;
      continue;
    }
    kept.push(lines[i]!);
  }
  return kept.join('\n');
}

function lineStartOffsets(text: string): number[] {
  const starts: number[] = [0];
  let i = text.indexOf('\n');
  while (i !== -1) {
    starts.push(i + 1);
    i = text.indexOf('\n', i + 1);
  }
  return starts;
}

export interface ComposedChapterSpan {
  charStart: number;
  charEnd: number;
  paraStart: number;
  paraEnd: number;
}

export function mapParagraphRanges(
  derived: string,
  spans: ReadonlyArray<{ charStart: number; charEnd: number }>,
): ComposedChapterSpan[] {
  const blocks = splitParagraphBlocks(derived);
  const ranges = mapChaptersToBlockRanges(blocks, spans);
  return spans.map(({ charStart, charEnd }, i) => {
    const hit = ranges[i];
    if (hit !== null) {
      return { charStart, charEnd, paraStart: hit.first, paraEnd: hit.last + 1 };
    }
    const next = blocks.findIndex((b) => b.start >= charStart);
    const pos = next === -1 ? blocks.length : next;
    return { charStart, charEnd, paraStart: pos, paraEnd: pos };
  });
}

export interface RebuiltChapter {
  charStart: number;
  charEnd: number;
  paraStart: number;
  paraEnd: number;
  title: string | null;
  method: MaterialChapterMethod;
  confidence: MaterialChapterConfidence;
}

export interface MarkerRebuild {
  derived: string;
  chapters: RebuiltChapter[];
  docMethod: MaterialChapterMethod;
  docConfidence: MaterialChapterConfidence;
}

export function rebuildChaptersFromMarkers(
  derived: string,
  markers: readonly ParsedChapterMarker[],
): MarkerRebuild {
  const lines = derived.split('\n');
  const lineStarts = lineStartOffsets(derived);
  const isSkippable = (lineIndex: number) =>
    lineIndex >= lines.length ||
    lines[lineIndex]!.trim() === '' ||
    MARKER_LINE_RE.test(lines[lineIndex]!.trim());

  let contentStartLine = 0;
  while (contentStartLine < lines.length && isSkippable(contentStartLine)) contentStartLine++;

  const raw: Array<{
    charStart: number;
    charEnd: number;
    title: string | null;
    method: MaterialChapterMethod;
    confidence: MaterialChapterConfidence;
  }> = [];

  if (markers.length > 0 && contentStartLine < lines.length) {
    const firstMarkerStart = lineStarts[markers[0]!.lineIndex] ?? derived.length;
    const leadingStart = lineStarts[contentStartLine]!;
    if (
      leadingStart < firstMarkerStart &&
      derived.slice(leadingStart, firstMarkerStart).trim() !== ''
    ) {
      raw.push({
        charStart: leadingStart,
        charEnd: firstMarkerStart,
        title: null,
        method: 'manual',
        confidence: 'manual',
      });
    }
  }

  markers.forEach((marker, i) => {
    let startLine = marker.lineIndex + 1;
    while (startLine < lines.length && isSkippable(startLine)) startLine++;
    const endOffset =
      i + 1 < markers.length ? lineStarts[markers[i + 1]!.lineIndex]! : derived.length;
    if (startLine >= lines.length || (lineStarts[startLine] ?? derived.length) >= endOffset) return;
    raw.push({
      charStart: lineStarts[startLine]!,
      charEnd: endOffset,
      title: marker.title,
      method: marker.method,
      confidence: marker.confidence ?? (marker.method === 'manual' ? 'manual' : 'low'),
    });
  });

  const paras = mapParagraphRanges(
    derived,
    raw.map(({ charStart, charEnd }) => ({ charStart, charEnd })),
  );
  const chapters: RebuiltChapter[] = raw.map((c, i) => ({
    ...c,
    paraStart: paras[i]!.paraStart,
    paraEnd: paras[i]!.paraEnd,
  }));
  const anyManual = chapters.some((c) => c.method === 'manual');
  return {
    derived,
    chapters,
    docMethod: anyManual ? 'manual' : (markers[0]?.method ?? 'manual'),
    docConfidence: anyManual ? 'manual' : (markers[0]?.confidence ?? 'low'),
  };
}
