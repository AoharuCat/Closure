import {
  SETTING_MD_LOCK_CLOSE_MARKER,
  SETTING_MD_LOCK_OPEN_MARKER,
  parseSettingMdLockedSegments,
  type LockedSegmentSpan,
} from '@closure/shared-contracts/renderer';

const LOCK_OPEN_MARKER_RE =
  /^<!--\s*(?:CLOSURE_)?LOCKED(?:\s*[:：](?:(?!-->)[^\r\n]){0,64})?\s*-->/i;
const LOCK_CLOSE_MARKER_RE = /<!--\s*\/\s*(?:CLOSURE_)?LOCKED\s*-->$/i;
const HEADING_LOCK_SUFFIX_RE = /[ \t]*<!--\s*(?:closure_)?lock(?:ed)?\s*-->[ \t]*$/im;

export function isMarkdownLockableFile(fileName: string): boolean {
  const lower = fileName.trim().toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

function normalizeForOffsets(text: string): { normalized: string; hadCrlf: boolean } {
  const hadCrlf = text.includes('\r\n');
  return { normalized: hadCrlf ? text.replace(/\r\n/g, '\n') : text, hadCrlf };
}

function toNormalizedOffset(raw: string, rawOffset: number): number {
  const clamped = Math.max(0, Math.min(rawOffset, raw.length));
  let crCount = 0;
  for (let i = 0; i < clamped; i += 1) {
    if (raw.charCodeAt(i) === 13 && raw.charCodeAt(i + 1) === 10) crCount += 1;
  }
  return clamped - crCount;
}

function restoreLineEndings(text: string, hadCrlf: boolean): string {
  return hadCrlf ? text.replace(/\n/g, '\r\n') : text;
}

export function getMdLockedSegments(content: string): readonly LockedSegmentSpan[] {
  if (!content) return [];
  const { normalized } = normalizeForOffsets(content);
  return parseSettingMdLockedSegments(normalized).segments;
}

export function countMdLockedSegments(content: string): number {
  return getMdLockedSegments(content).length;
}

export function findContainingLockSegment(
  content: string,
  selectionStart: number,
  selectionEnd: number,
): LockedSegmentSpan | null {
  if (!content) return null;
  const { normalized } = normalizeForOffsets(content);
  const start = toNormalizedOffset(content, Math.min(selectionStart, selectionEnd));
  const end = toNormalizedOffset(content, Math.max(selectionStart, selectionEnd));
  const { segments } = parseSettingMdLockedSegments(normalized);
  for (const seg of segments) {
    if (start >= seg.start && end <= seg.end) {
      return seg;
    }
    if (start < seg.end && end > seg.start) {
      return seg;
    }
  }
  return null;
}

/** Computes 1-based line numbers covered by locked segments for gutter highlight rendering. */
export function getLockedLineNumbers(content: string): Set<number> {
  const locked = new Set<number>();
  if (!content) return locked;
  const { normalized } = normalizeForOffsets(content);
  const { segments } = parseSettingMdLockedSegments(normalized);
  if (segments.length === 0) return locked;

  let pos = 0;
  let line = 1;
  for (const seg of segments) {
    while (pos < seg.start) {
      if (normalized.charCodeAt(pos) === 10) line += 1;
      pos += 1;
    }
    const startLine = line;
    while (pos < seg.end) {
      if (normalized.charCodeAt(pos) === 10) line += 1;
      pos += 1;
    }
    // Exclude trailing empty line if segment ends cleanly at start of a newline.
    const endLine =
      seg.end > seg.start && normalized.charCodeAt(seg.end - 1) === 10 ? line - 1 : line;
    for (let ln = startLine; ln <= Math.max(startLine, endLine); ln += 1) {
      locked.add(ln);
    }
  }
  return locked;
}

export interface MdSectionLockToggleResult {
  readonly nextContent: string;
  readonly action: 'locked' | 'unlocked' | 'noop';
  readonly nextSelection?: { readonly start: number; readonly end: number };
}

function unwrapCommentFence(segmentRaw: string): string {
  let inner = segmentRaw;
  const openMatch = LOCK_OPEN_MARKER_RE.exec(inner);
  if (openMatch) {
    inner = inner.slice(openMatch[0].length);
    if (inner.startsWith('\n')) inner = inner.slice(1);
  }
  const closeMatch = LOCK_CLOSE_MARKER_RE.exec(inner);
  if (closeMatch) {
    inner = inner.slice(0, closeMatch.index);
    if (inner.endsWith('\n')) inner = inner.slice(0, -1);
  }
  return inner;
}

export function toggleMdSectionLock(
  content: string,
  selectionStart: number,
  selectionEnd: number,
): MdSectionLockToggleResult {
  const { normalized, hadCrlf } = normalizeForOffsets(content);
  const start = toNormalizedOffset(content, Math.min(selectionStart, selectionEnd));
  const end = toNormalizedOffset(content, Math.max(selectionStart, selectionEnd));
  const containing = findContainingLockSegment(normalized, start, end);

  if (containing) {
    if (containing.kind === 'comment_fence') {
      const unwrapped = unwrapCommentFence(containing.rawText);
      const nextNorm =
        normalized.slice(0, containing.start) + unwrapped + normalized.slice(containing.end);
      const nextContent = restoreLineEndings(nextNorm, hadCrlf);
      const caretStart = hadCrlf
        ? containing.start + normalized.slice(0, containing.start).split('\n').length - 1
        : containing.start;
      const unwrappedLen = hadCrlf ? unwrapped.replace(/\n/g, '\r\n').length : unwrapped.length;
      return {
        nextContent,
        action: 'unlocked',
        nextSelection: { start: caretStart, end: caretStart + unwrappedLen },
      };
    }
    if (containing.kind === 'heading_section') {
      const stripped = containing.rawText.replace(HEADING_LOCK_SUFFIX_RE, '');
      if (stripped === containing.rawText) return { nextContent: content, action: 'noop' };
      const nextNorm =
        normalized.slice(0, containing.start) + stripped + normalized.slice(containing.end);
      return {
        nextContent: restoreLineEndings(nextNorm, hadCrlf),
        action: 'unlocked',
      };
    }
    return { nextContent: content, action: 'noop' };
  }

  const selected = normalized.slice(start, end);
  if (!selected.trim()) {
    return { nextContent: content, action: 'noop' };
  }

  const before = normalized.slice(0, start);
  const after = normalized.slice(end);
  const leadNl = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
  const trailNl = after.length > 0 && !after.startsWith('\n') ? '\n' : '';
  const wrapped = `${leadNl}${SETTING_MD_LOCK_OPEN_MARKER}\n${selected}\n${SETTING_MD_LOCK_CLOSE_MARKER}${trailNl}`;
  const nextNorm = before + wrapped + after;
  const nextContent = restoreLineEndings(nextNorm, hadCrlf);
  const rawSelStart = before.length + leadNl.length;
  const rawSelEnd = before.length + wrapped.length - trailNl.length;
  return {
    nextContent,
    action: 'locked',
    nextSelection: {
      start: hadCrlf
        ? restoreLineEndings(nextNorm.slice(0, rawSelStart), true).length
        : rawSelStart,
      end: hadCrlf ? restoreLineEndings(nextNorm.slice(0, rawSelEnd), true).length : rawSelEnd,
    },
  };
}
