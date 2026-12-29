import { useCallback, useRef, useState, useEffect, useSyncExternalStore } from 'react';
import { useAppStore } from '../../../shared/store/appStore';
import { useShallow } from 'zustand/react/shallow';
import { TiptapEditor, type ReviewHighlightQuote, type SelectionInfo } from '../TiptapEditor';
import { DocOutline } from '../DocOutline';
import { EditorStatusBar } from './EditorStatusBar';
import { MdSectionLockToolbar, useRichMarkdownMdLock } from './MdSectionLockToolbar';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  getFrontmatterBlock,
  restoreFrontmatter,
  stripFrontmatter,
} from '../../../shared/utils/frontmatter';
import {
  spliceChapterMarkers,
  stripChapterMarkers,
  type ChapterMarkerSplit,
} from '../../../shared/utils/chapter-markers';
import type { FileTab } from '../../../shared/store/fileTabsSlice';
import { documentBufferRegistry } from '../../../shared/store/documentBufferRegistry';
import type { SelectionAnchor, SelectionAttachment } from '../../../shared/types/attachment';
import { randomUUID } from '../../../shared/util/id';

const SELECTION_CONTEXT_CHARS = 50;
const CHAPTER_MARKER_LINE_RE =
  /^[ \t\uFEFF]*<!--[ \t]*mat-chapter[ \t]+[^\n]*?-->[ \t]*(?:\r?\n|$)/gm;

function normalizeLineBreaks(text: string): string {
  return text.replace(/\r?\n+/g, '\n');
}

function findNormalizedOccurrences(
  haystack: string,
  needle: string,
  collapseNewlines: boolean,
): Array<{ from: number; to: number }> {
  const normNeedle = collapseNewlines
    ? normalizeLineBreaks(needle)
    : needle.replace(/\r\n?/g, '\n');
  if (!normNeedle) return [];
  const normChars: string[] = [];
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];
  for (let i = 0; i < haystack.length; i++) {
    const ch = haystack[i]!;
    if (ch === '\r') {
      const hasLf = haystack[i + 1] === '\n';
      const end = hasLf ? i + 2 : i + 1;
      if (collapseNewlines && normChars[normChars.length - 1] === '\n') {
        rawEnds[rawEnds.length - 1] = end;
      } else {
        normChars.push('\n');
        rawStarts.push(i);
        rawEnds.push(end);
      }
      if (hasLf) i++;
      continue;
    }
    if (ch === '\n' && collapseNewlines && normChars[normChars.length - 1] === '\n') {
      rawEnds[rawEnds.length - 1] = i + 1;
      continue;
    }
    normChars.push(ch);
    rawStarts.push(i);
    rawEnds.push(i + 1);
  }
  const normHaystack = normChars.join('');
  const out: Array<{ from: number; to: number }> = [];
  let cursor = 0;
  while (cursor <= normHaystack.length - normNeedle.length) {
    const idx = normHaystack.indexOf(normNeedle, cursor);
    if (idx < 0) break;
    const lastIdx = idx + normNeedle.length - 1;
    out.push({ from: rawStarts[idx]!, to: rawEnds[lastIdx]! });
    cursor = idx + 1;
  }
  return out;
}

function findBodyOccurrences(body: string, quote: string): Array<{ from: number; to: number }> {
  if (!quote) return [];
  const exact: Array<{ from: number; to: number }> = [];
  let cursor = 0;
  while (cursor <= body.length - quote.length) {
    const idx = body.indexOf(quote, cursor);
    if (idx < 0) break;
    exact.push({ from: idx, to: idx + quote.length });
    cursor = idx + 1;
  }
  if (exact.length > 0) return exact;
  if (body.includes('\r') || quote.includes('\r')) {
    const crlf = findNormalizedOccurrences(body, quote, false);
    if (crlf.length > 0) return crlf;
  }
  if (quote.includes('\n')) {
    return findNormalizedOccurrences(body, quote, true);
  }
  return [];
}

function scoreBodyCandidate(
  body: string,
  candidate: { from: number; to: number },
  sel: SelectionInfo,
): number {
  let score = 0;
  if (typeof sel.prefix === 'string') {
    const normPrefix = normalizeLineBreaks(sel.prefix);
    if (normPrefix.length === 0) {
      if (body.slice(0, candidate.from).trim().length === 0) score += 4;
    } else {
      const before = normalizeLineBreaks(
        body.slice(
          Math.max(0, candidate.from - Math.max(sel.prefix.length + 16, SELECTION_CONTEXT_CHARS)),
          candidate.from,
        ),
      );
      if (before.endsWith(normPrefix)) {
        score += 4;
      } else {
        let matched = 0;
        const maxLen = Math.min(before.length, normPrefix.length);
        while (
          matched < maxLen &&
          before[before.length - 1 - matched] === normPrefix[normPrefix.length - 1 - matched]
        ) {
          matched++;
        }
        score += (2 * matched) / normPrefix.length;
      }
    }
  }
  if (typeof sel.suffix === 'string') {
    const normSuffix = normalizeLineBreaks(sel.suffix);
    if (normSuffix.length === 0) {
      if (body.slice(candidate.to).trim().length === 0) score += 4;
    } else {
      const after = normalizeLineBreaks(
        body.slice(
          candidate.to,
          Math.min(
            body.length,
            candidate.to + Math.max(sel.suffix.length + 16, SELECTION_CONTEXT_CHARS),
          ),
        ),
      );
      if (after.startsWith(normSuffix)) {
        score += 4;
      } else {
        let matched = 0;
        const maxLen = Math.min(after.length, normSuffix.length);
        while (matched < maxLen && after[matched] === normSuffix[matched]) {
          matched++;
        }
        score += (2 * matched) / normSuffix.length;
      }
    }
  }
  const hintFrom = sel.bodyRange?.from ?? Math.max(0, sel.from);
  score += 1 / (1 + Math.abs(candidate.from - hintFrom) / 100);
  return score;
}

/**
 * Resolves a ProseMirror selection from `TiptapEditor` (which operates on frontmatter- and
 * chapter-marker-stripped prose) into a `SelectionAnchor` that strictly stays inside prose:
 * - `prefix` / `suffix`: prefer ProseMirror-extracted real prose context; fallback slices stripped body only.
 * - `rangeHint`: exact matched offset in full content (strictly `>= frontmatter.length`, skipping chapter markers).
 */
export function resolveMarkdownSelectionAnchor(
  fullContent: string,
  sel: SelectionInfo,
): SelectionAnchor {
  const frontmatter = getFrontmatterBlock(fullContent);
  const fmLen = frontmatter ? frontmatter.length : 0;
  const afterFrontmatter = fullContent.slice(fmLen);

  const markerSpans: Array<{ start: number; end: number }> = [];
  let cleanBody = afterFrontmatter;
  if (afterFrontmatter.includes('mat-chapter')) {
    CHAPTER_MARKER_LINE_RE.lastIndex = 0;
    for (
      let m = CHAPTER_MARKER_LINE_RE.exec(afterFrontmatter);
      m !== null;
      m = CHAPTER_MARKER_LINE_RE.exec(afterFrontmatter)
    ) {
      markerSpans.push({ start: m.index, end: m.index + m[0].length });
    }
    if (markerSpans.length > 0) {
      let out = '';
      let prev = 0;
      for (const span of markerSpans) {
        out += afterFrontmatter.slice(prev, span.start);
        prev = span.end;
      }
      cleanBody = out + afterFrontmatter.slice(prev);
    }
  }

  const mapCleanOffsetToFull = (cleanOffset: number, isEnd: boolean): number => {
    let offset = Math.max(0, Math.min(cleanOffset, cleanBody.length));
    for (const span of markerSpans) {
      if (isEnd ? span.start < offset : span.start <= offset) {
        offset += span.end - span.start;
      } else {
        break;
      }
    }
    return fmLen + offset;
  };

  const occurrences = findBodyOccurrences(cleanBody, sel.text);
  let matched: { from: number; to: number } | null = null;
  if (occurrences.length === 1) {
    matched = occurrences[0]!;
  } else if (occurrences.length > 1) {
    matched = occurrences.reduce((best, cur) =>
      scoreBodyCandidate(cleanBody, cur, sel) > scoreBodyCandidate(cleanBody, best, sel)
        ? cur
        : best,
    );
  }

  const fallbackFrom = Math.max(0, Math.min(sel.bodyRange?.from ?? sel.from, cleanBody.length));
  const fallbackTo = Math.max(
    fallbackFrom,
    Math.min(sel.bodyRange?.to ?? sel.to, cleanBody.length),
  );
  const bodyFrom = matched ? matched.from : fallbackFrom;
  const bodyTo = matched ? matched.to : fallbackTo;

  const prefix =
    typeof sel.prefix === 'string'
      ? sel.prefix
      : cleanBody.slice(Math.max(0, bodyFrom - SELECTION_CONTEXT_CHARS), bodyFrom);
  const suffix =
    typeof sel.suffix === 'string'
      ? sel.suffix
      : cleanBody.slice(bodyTo, bodyTo + SELECTION_CONTEXT_CHARS);

  const mappedFrom = mapCleanOffsetToFull(bodyFrom, false);
  const mappedTo =
    bodyFrom === bodyTo ? mappedFrom : Math.max(mappedFrom, mapCleanOffsetToFull(bodyTo, true));

  return {
    quote: sel.text,
    prefix,
    suffix,
    rangeHint: {
      from: mappedFrom,
      to: mappedTo,
    },
  };
}

export function MarkdownEditor({
  file,
  hideOutline = false,
  reviewHighlightQuotes,
}: {
  file: FileTab;
  hideOutline?: boolean;
  reviewHighlightQuotes?: readonly ReviewHighlightQuote[];
}) {
  const {
    updateFileContent,
    addAttachment,
    setAgentPanelOpen,
    sendAgentMessage,
    resolvedLocale,
    clearFileReveal,
    isSandboxShowcase,
  } = useAppStore(
    useShallow((s) => ({
      updateFileContent: s.updateFileContent,
      addAttachment: s.addAttachment,
      setAgentPanelOpen: s.setAgentPanelOpen,
      sendAgentMessage: s.sendAgentMessage,
      resolvedLocale: s.resolvedLocale,
      clearFileReveal: s.clearFileReveal,
      isSandboxShowcase: Boolean(
        (s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase,
      ),
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const bufferMeta = useSyncExternalStore(
    useCallback((cb) => documentBufferRegistry.subscribe(file.path, cb), [file.path]),
    useCallback(() => documentBufferRegistry.getMeta(file.path), [file.path]),
  );
  const isPartialChunkReadOnly = Boolean(bufferMeta?.chunkMeta && !bufferMeta.chunkMeta.eof);
  const isReadOnly = isSandboxShowcase || isPartialChunkReadOnly;
  const containerRef = useRef<HTMLDivElement>(null);
  const [revision, setRevision] = useState(0);
  // The file currently bound to the live editor instance.
  const fileIdRef = useRef(file.id);
  // Last `savedContent` we reacted to, used to detect save/reload transitions.
  const savedRef = useRef(file.savedContent);
  // Latest markdown the editor holds: seeded with the mounted content, then
  // kept in sync via onChange. Lets us tell a user's own save apart from an
  // external reload/patch when `savedContent` changes. Holds the FULL text
  // (front-matter included) so it stays comparable against `savedContent`.
  const contentRef = useRef(file.content);
  // Seed snapshot of the bound file: captures both leading front-matter
  // (dogfood #109) and `<!-- mat-chapter ... -->` markers (dogfood R3 / R10)
  // atomically per `${file.id}:${revision}` seed. Layering is fixed: strip
  // front-matter first then markers; splice markers first then front-matter.
  //
  // CR-12: the strip is a full-document scan (1.4MB / 98 markers), so memoize
  // once per `${file.id}:${revision}` seed. `handleChange` closes over this
  // seed's immutable `targetFileId`, `targetFilePath`, `targetFrontmatter`, and
  // `targetMarkers` (instead of reading shared mutable refs) so even if a
  // caller ever omits `key={file.id}` on MarkdownEditor and an unmounting
  // TiptapEditor flushes its 200ms debounce buffer after a tab switch, File A's
  // edit can never steal File B's markers/front-matter or pollute File B's
  // `liveBodyRef`.
  const seededStripRef = useRef<{
    key: string;
    fileId: string;
    frontmatter: string | null;
    value: ChapterMarkerSplit;
  } | null>(null);
  // Body the live editor currently holds: the seed body until the first edit,
  // then the editor's own body-only markdown (handleChange tracks it — the
  // round-trip identity strip(stripFrontmatter(full)).body === markdown makes
  // this exactly what the old per-render strip computed, at zero scan cost).
  const liveBodyRef = useRef<string | null>(null);
  // Track the latest rendered file.id synchronously so an unmounting child
  // TiptapEditor flushing during a same-instance tab switch sees immediately
  // that the host has moved on to another file.
  const renderedFileIdRef = useRef(file.id);
  renderedFileIdRef.current = file.id;
  const seedKey = `${file.id}:${revision}`;
  if (seededStripRef.current === null || seededStripRef.current.key !== seedKey) {
    seededStripRef.current = {
      key: seedKey,
      fileId: file.id,
      frontmatter: getFrontmatterBlock(file.content),
      value: stripChapterMarkers(stripFrontmatter(file.content)),
    };
    liveBodyRef.current = null; // reseed: the editor restarts from the seeded body
  }
  const currentSeed = seededStripRef.current;
  const editorBody = liveBodyRef.current ?? currentSeed.value.body;

  useEffect(() => {
    if (!documentBufferRegistry.has(file.path)) {
      documentBufferRegistry.set(file.path, file.content, { savedText: file.savedContent });
    }
  }, [file.path]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Defense-in-depth when rendered without an external `key={file.id}`:
    // reset all per-file trackers (including liveBodyRef) on file switch.
    if (file.id !== fileIdRef.current) {
      fileIdRef.current = file.id;
      savedRef.current = file.savedContent;
      contentRef.current = file.content;
      liveBodyRef.current = null;
      documentBufferRegistry.set(file.path, file.content, { savedText: file.savedContent });
      return;
    }
    const savedChanged = file.savedContent !== savedRef.current;
    savedRef.current = file.savedContent;
    if (savedChanged) documentBufferRegistry.markSaved(file.path, file.savedContent);
    if (file.content !== contentRef.current) {
      contentRef.current = file.content;
      documentBufferRegistry.set(file.path, file.content, { savedText: file.savedContent });
      setRevision((r) => r + 1);
    }
  }, [file.id, file.path, file.savedContent, file.content]);

  const targetFileId = file.id;
  const targetFilePath = file.path;
  const targetFrontmatter = currentSeed.frontmatter;
  const targetMarkers = currentSeed.value.markers;

  const handleChange = useCallback(
    (markdown: string) => {
      // `markdown` is the body-only serialization TipTap emits — re-splice
      // this file's captured marker lines back into the body, then re-attach
      // this file's captured front-matter before writing to its own path.
      // Because `targetFileId`, `targetFilePath`, `targetFrontmatter`, and
      // `targetMarkers` are closed over per seed, an unmount flush from an
      // outgoing file always lands on its own path with its own metadata and
      // never overwrites the incoming file's liveBodyRef/contentRef.
      const full = restoreFrontmatter(
        targetFrontmatter,
        spliceChapterMarkers(markdown, targetMarkers),
      );
      if (fileIdRef.current === targetFileId && renderedFileIdRef.current === targetFileId) {
        contentRef.current = full;
        liveBodyRef.current = markdown;
      }
      documentBufferRegistry.update(targetFilePath, full);
      updateFileContent(targetFilePath, full);
    },
    [targetFileId, targetFilePath, targetFrontmatter, targetMarkers, updateFileContent],
  );

  const handleJumpToLine = useCallback(
    (line: number) => {
      const el = containerRef.current;
      if (!el) return;
      const headings = el.querySelectorAll('h1, h2, h3, h4, h5, h6');
      const lines = file.content.split('\n');
      let headingIndex = 0;
      for (let i = 0; i < line; i++) {
        if (/^#{1,6}\s+/.test(lines[i])) headingIndex++;
      }
      const target = headings[headingIndex];
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    [file.content],
  );

  const handleSelectionAction = useCallback(
    (
      action: 'review' | 'attach' | 'continue' | 'polish' | 'rewrite' | 'expand' | 'custom',
      sel: SelectionInfo,
    ) => {
      const anchor = resolveMarkdownSelectionAnchor(contentRef.current, sel);
      const att: SelectionAttachment = {
        type: 'selection',
        id: randomUUID(),
        label: sel.text.slice(0, 20) + (sel.text.length > 20 ? '…' : ''),
        text: sel.text,
        sourceType: 'file',
        filePath: file.path,
        anchor,
      };
      addAttachment(att);
      setAgentPanelOpen(true);
      if (action === 'review') {
        void sendAgentMessage(t('editor.aiReviewPrompt'));
      }
    },
    [file.path, addAttachment, setAgentPanelOpen, sendAgentMessage, t],
  );

  const handleRevealHandled = useCallback(() => {
    clearFileReveal(file.path);
  }, [clearFileReveal, file.path]);

  const mdLock = useRichMarkdownMdLock({
    fileName: file.name,
    isReadOnly,
    content: file.content,
    contentRef,
    containerRef,
    onApplyContent: useCallback(
      (nextContent: string) => {
        contentRef.current = nextContent;
        documentBufferRegistry.update(file.path, nextContent);
        updateFileContent(file.path, nextContent);
        setRevision((r) => r + 1);
      },
      [file.path, updateFileContent],
    ),
  });

  return (
    <div
      className={`file-editor-md${mdLock.lockedSegmentCount > 0 ? ' has-locked-sections' : ''}`}
      data-locked-sections={
        mdLock.lockedSegmentCount > 0 ? String(mdLock.lockedSegmentCount) : undefined
      }
      ref={containerRef}
    >
      {mdLock.isMdLockable && (
        <MdSectionLockToolbar
          lockedCount={mdLock.lockedSegmentCount}
          selectionInsideLock={mdLock.selectionInsideLock}
          disabled={isReadOnly}
          onToggleLock={mdLock.handleToggleLock}
        />
      )}
      {!hideOutline && <DocOutline content={file.content} onJump={handleJumpToLine} />}
      <TiptapEditor
        key={file.id}
        content={editorBody}
        externalSyncVersion={revision}
        editable={!isReadOnly}
        format="markdown"
        placeholder={t('writing.manuscript.placeholder')}
        onChange={handleChange}
        flush
        bubbleMenu={!isReadOnly}
        onSelectionAction={isReadOnly ? undefined : handleSelectionAction}
        reveal={file.reveal}
        onRevealHandled={handleRevealHandled}
        reviewHighlightQuotes={reviewHighlightQuotes}
      />
      <EditorStatusBar content={file.content} fileType="Markdown" scopeKey={file.id} />
    </div>
  );
}
