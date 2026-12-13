/**
 * Off-main-thread Web Worker for pure-CPU large-document operations:
 * CJK/Latin word stats, Markdown heading extraction, windowed line slicing,
 * and minimal common-prefix/suffix delta diffs.
 * Pure functions are exported for synchronous fallback when `Worker` is absent.
 */

export interface DocumentStatsResult {
  readonly words: number;
  readonly totalChars: number;
  readonly cjkChars: number;
  readonly latinWords: number;
  readonly lines: number;
  readonly paragraphs: number;
  readonly readingMinutes: number;
}
export interface DocumentHeadingItem {
  readonly level: number;
  readonly text: string;
  readonly line: number;
  readonly index: number;
}
export interface DocumentWindowSlice {
  readonly sliceText: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly startCharOffset: number;
  readonly endCharOffset: number;
  readonly hasMoreBefore: boolean;
  readonly hasMoreAfter: boolean;
}
export interface CompactTextDelta {
  readonly pos: number;
  readonly del: string;
  readonly ins: string;
}
export type DocumentWorkerRequest =
  | { readonly id: number; readonly op: 'stats'; readonly text: string }
  | { readonly id: number; readonly op: 'headings'; readonly text: string }
  | {
      readonly id: number;
      readonly op: 'slice';
      readonly text: string;
      readonly startLine: number;
      readonly maxLines: number;
    }
  | { readonly id: number; readonly op: 'diff'; readonly before: string; readonly after: string };
export type DocumentWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly result:
        | DocumentStatsResult
        | DocumentHeadingItem[]
        | DocumentWindowSlice
        | CompactTextDelta
        | null;
    }
  | { readonly id: number; readonly ok: false; readonly error: string };

const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const WORD_CHAR_RE = /[A-Za-z0-9\u00c0-\u024f\u0400-\u04ff]/;

function stripLeadingFrontmatterRaw(text: string): { body: string; offsetLines: number } {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) return { body: text, offsetLines: 0 };
  const fm = m[0];
  let offsetLines = 0;
  for (let i = 0; i < fm.length; i += 1) {
    if (fm.charCodeAt(i) === 10) offsetLines += 1;
  }
  return { body: text.slice(fm.length), offsetLines };
}

export function countLinesFast(text: string): number {
  if (text.length === 0) return 1;
  let lines = 1;
  let idx = text.indexOf('\n');
  while (idx !== -1) {
    lines += 1;
    idx = text.indexOf('\n', idx + 1);
  }
  return lines;
}

export function computeDocumentStats(text: string): DocumentStatsResult {
  const { body } = stripLeadingFrontmatterRaw(text);
  let cjkChars = 0,
    latinWords = 0,
    totalChars = 0,
    paragraphs = 0;
  let lines = body.length === 0 ? 0 : 1;
  let inLatinWord = false,
    lineHasNonSpace = false,
    inParagraph = false;

  for (let i = 0; i < body.length; i += 1) {
    const code = body.charCodeAt(i);
    if (code === 10) {
      lines += 1;
      if (lineHasNonSpace) {
        if (!inParagraph) {
          paragraphs += 1;
          inParagraph = true;
        }
      } else inParagraph = false;
      lineHasNonSpace = false;
      inLatinWord = false;
      continue;
    }
    if (code === 13) continue;
    totalChars += 1;
    if (code !== 32 && code !== 9 && code !== 0x3000) lineHasNonSpace = true;
    const ch = body[i]!;
    if (code >= 0x3000 && CJK_CHAR_RE.test(ch)) {
      cjkChars += 1;
      inLatinWord = false;
    } else if (WORD_CHAR_RE.test(ch)) {
      if (!inLatinWord) {
        latinWords += 1;
        inLatinWord = true;
      }
    } else inLatinWord = false;
  }
  if (lineHasNonSpace && !inParagraph) paragraphs += 1;
  const words = cjkChars + latinWords;
  return {
    words,
    totalChars,
    cjkChars,
    latinWords,
    lines,
    paragraphs,
    readingMinutes: Math.max(1, Math.ceil(words / 250)),
  };
}

export function extractDocumentHeadings(text: string): DocumentHeadingItem[] {
  const { body, offsetLines } = stripLeadingFrontmatterRaw(text);
  const out: DocumentHeadingItem[] = [];
  let lineNum = 0,
    headingIndex = 0,
    pos = 0;
  const len = body.length;
  while (pos <= len) {
    const nl = body.indexOf('\n', pos);
    const end = nl === -1 ? len : nl;
    if (end > pos && body.charCodeAt(pos) === 35) {
      let hashes = 1;
      while (hashes < 6 && pos + hashes < end && body.charCodeAt(pos + hashes) === 35) hashes += 1;
      const nextPos = pos + hashes;
      if (nextPos < end && (body.charCodeAt(nextPos) === 32 || body.charCodeAt(nextPos) === 9)) {
        const title = body.slice(nextPos + 1, end).trim();
        if (title.length > 0)
          out.push({
            level: hashes,
            text: title,
            line: lineNum + offsetLines,
            index: headingIndex++,
          });
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
    lineNum += 1;
  }
  return out;
}

export function sliceDocumentWindow(
  text: string,
  rawStartLine: number,
  rawMaxLines: number,
): DocumentWindowSlice {
  const maxLines = Math.max(1, Math.floor(rawMaxLines));
  const totalLines = countLinesFast(text);
  const startLine = Math.max(0, Math.min(Math.floor(rawStartLine), Math.max(0, totalLines - 1)));
  const targetEndLine = Math.min(totalLines, startLine + maxLines);
  let currentLine = 0,
    pos = 0,
    startCharOffset = 0,
    endCharOffset = text.length;
  while (currentLine < startLine) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) {
      pos = text.length;
      break;
    }
    pos = nl + 1;
    currentLine += 1;
  }
  startCharOffset = pos;
  let endLineCursor = startLine;
  while (endLineCursor < targetEndLine) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) {
      endCharOffset = text.length;
      endLineCursor = totalLines;
      break;
    }
    pos = nl + 1;
    endLineCursor += 1;
    if (endLineCursor === targetEndLine) endCharOffset = nl;
  }
  return {
    sliceText: text.slice(startCharOffset, endCharOffset),
    startLine,
    endLine: endLineCursor,
    totalLines,
    startCharOffset,
    endCharOffset,
    hasMoreBefore: startLine > 0,
    hasMoreAfter: endLineCursor < totalLines,
  };
}

export function computeCompactTextDiff(before: string, after: string): CompactTextDelta | null {
  if (before === after) return null;
  let pre = 0;
  const maxPre = Math.min(before.length, after.length);
  while (pre < maxPre && before.charCodeAt(pre) === after.charCodeAt(pre)) pre += 1;
  let suf = 0;
  const maxSuf = Math.min(before.length - pre, after.length - pre);
  while (
    suf < maxSuf &&
    before.charCodeAt(before.length - 1 - suf) === after.charCodeAt(after.length - 1 - suf)
  )
    suf += 1;
  return {
    pos: pre,
    del: before.slice(pre, before.length - suf),
    ins: after.slice(pre, after.length - suf),
  };
}

export function executeDocumentWorkerRequest(req: DocumentWorkerRequest): DocumentWorkerResponse {
  try {
    if (req.op === 'stats') return { id: req.id, ok: true, result: computeDocumentStats(req.text) };
    if (req.op === 'headings')
      return { id: req.id, ok: true, result: extractDocumentHeadings(req.text) };
    if (req.op === 'slice')
      return {
        id: req.id,
        ok: true,
        result: sliceDocumentWindow(req.text, req.startLine, req.maxLines),
      };
    return { id: req.id, ok: true, result: computeCompactTextDiff(req.before, req.after) };
  } catch (err) {
    return { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const workerScope =
  typeof self !== 'undefined' && typeof window === 'undefined'
    ? (self as unknown as {
        addEventListener?: (
          t: 'message',
          fn: (e: MessageEvent<DocumentWorkerRequest>) => void,
        ) => void;
        postMessage?: (m: DocumentWorkerResponse) => void;
      })
    : null;
if (workerScope?.addEventListener && workerScope?.postMessage) {
  workerScope.addEventListener('message', (event) => {
    workerScope.postMessage?.(executeDocumentWorkerRequest(event.data));
  });
}
