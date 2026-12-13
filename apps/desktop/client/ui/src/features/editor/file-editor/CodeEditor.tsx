import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useAppStore } from '../../../shared/store/appStore';
import {
  isActiveEditorFindTarget,
  registerEditorFindTarget,
  registerEditorHistoryHandler,
} from '../../../shared/store/editorCommandSlice';
import { registerEditorContentFlush } from '../../../shared/store/editorContentFlush';
import {
  documentBufferRegistry,
  HUGE_DOC_WINDOW_CHARS,
  LARGE_DOC_SAFE_MODE_CHARS,
} from '../../../shared/store/documentBufferRegistry';
import { readFileChunk } from '../../../shared/api/filesystem';
import {
  isFindShortcut,
  isPrimaryMod,
  isReplaceShortcut,
  matchesKeyCode,
} from '../../../shared/platform/macosShortcuts';
import type { FileTab } from '../../../shared/store/fileTabsSlice';
import { Button, FluentIcon } from '../../../shared/components/fluent';
import { countLinesFast, sliceDocumentWindow } from '../../../workers/documentWorker';
import {
  FindReplaceBar,
  type FindReplaceAdapter,
  type FindMatch,
  type FindReplaceMode,
} from '../FindReplaceBar';
import { EditorStatusBar } from './EditorStatusBar';
import { DeltaHistoryStack } from './deltaHistory';

type ViewportSnapshot = { selectionStart: number; selectionEnd: number; scrollTop: number };
const VIEWPORT_DEBOUNCE_MS = 280;
const NORMAL_CONTENT_DEBOUNCE_MS = 200;
const LARGE_CONTENT_DEBOUNCE_MS = 1200;
const GUTTER_VIRTUALIZE_THRESHOLD = 200;
const GUTTER_DEFAULT_LINE_HEIGHT_PX = 21;
const GUTTER_OVERSCAN_LINES = 30;
const GUTTER_RECOMPUTE_STEP = 10;
const HUGE_WINDOW_MAX_LINES = 1500;
const CHUNK_LOAD_MORE_BYTES = 512 * 1024;

// Caret position to land on after swapping `from` -> `to`: the end of the
// region that actually changed, so editing naturally continues after the
// restored text (matches native/VSCode undo feel). Exported for testing.
export function caretAfterSwap(from: string, to: string): number {
  if (from === to) return to.length;
  let pre = 0;
  const maxPre = Math.min(from.length, to.length);
  while (pre < maxPre && from[pre] === to[pre]) pre++;
  let suf = 0;
  const maxSuf = Math.min(from.length - pre, to.length - pre);
  while (suf < maxSuf && from[from.length - 1 - suf] === to[to.length - 1 - suf]) suf++;
  return to.length - suf;
}

export function CodeEditor({ file }: { file: FileTab }) {
  const updateFileContent = useAppStore((s) => s.updateFileContent);
  const updateFileViewport = useAppStore((s) => s.updateFileViewport);
  const clearFileReveal = useAppStore((s) => s.clearFileReveal);
  const currentProjectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const spellCheck = useAppStore((s) => s.spellCheck);
  const isSandboxShowcase = useAppStore((s) =>
    Boolean((s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase),
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lineNumRef = useRef<HTMLDivElement>(null);
  const [findMode, setFindMode] = useState<FindReplaceMode | null>(null);
  const handledFindNonceRef = useRef(useAppStore.getState().findRequest?.nonce ?? 0);
  const findTargetIdRef = useRef<symbol | null>(null);

  // Compact delta-patch undo/redo stack (eliminates 200x full-string snapshot RAM leaks).
  const historyRef = useRef<DeltaHistoryStack>(new DeltaHistoryStack());
  const fileIdRef = useRef(file.id);
  const savedRef = useRef(file.savedContent);
  const contentRef = useRef(file.content);
  const lastStoreContentRef = useRef(file.content);
  const viewportFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingViewportRef = useRef<ViewportSnapshot | null>(null);
  const isComposingRef = useRef(false);
  const initialViewportRef = useRef({
    selectionStart: file.selectionStart,
    selectionEnd: file.selectionEnd,
    scrollTop: file.scrollTop,
  });
  initialViewportRef.current = {
    selectionStart: file.selectionStart,
    selectionEnd: file.selectionEnd,
    scrollTop: file.scrollTop,
  };

  const [localContent, setLocalContent] = useState(file.content);
  const [windowStartLine, setWindowStartLine] = useState(0);
  const [loadingMoreChunk, setLoadingMoreChunk] = useState(false);
  const [gutterRange, setGutterRange] = useState<{ start: number; end: number }>({
    start: 0,
    end: 120,
  });
  const gutterRangeRef = useRef(gutterRange);
  gutterRangeRef.current = gutterRange;
  const contentFlushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bufferMeta = useSyncExternalStore(
    useCallback((cb) => documentBufferRegistry.subscribe(file.path, cb), [file.path]),
    useCallback(() => documentBufferRegistry.getMeta(file.path), [file.path]),
  );

  const chunkMeta = bufferMeta?.chunkMeta ?? null;
  const isPartialChunkReadOnly = Boolean(chunkMeta && !chunkMeta.eof);
  const isReadOnly = isSandboxShowcase || isPartialChunkReadOnly;
  const isLargeDoc =
    localContent.length > LARGE_DOC_SAFE_MODE_CHARS || Boolean(bufferMeta?.largeMode);
  const isWindowedMode =
    localContent.length > HUGE_DOC_WINDOW_CHARS ||
    Boolean(chunkMeta && (chunkMeta.totalBytes > HUGE_DOC_WINDOW_CHARS || !chunkMeta.eof));
  const effectiveSpellCheck = spellCheck && !isLargeDoc;

  const activeWindow = useMemo(
    () =>
      isWindowedMode
        ? sliceDocumentWindow(localContent, windowStartLine, HUGE_WINDOW_MAX_LINES)
        : null,
    [isWindowedMode, localContent, windowStartLine],
  );
  const activeWindowRef = useRef(activeWindow);
  activeWindowRef.current = activeWindow;

  const textareaValue = activeWindow ? activeWindow.sliceText : localContent;
  const displayLineOffset = activeWindow ? activeWindow.startLine : 0;
  const displayLineCount = useMemo(
    () =>
      activeWindow
        ? Math.max(1, activeWindow.endLine - activeWindow.startLine)
        : countLinesFast(localContent),
    [activeWindow, localContent],
  );

  // Seed external document buffer on mount/path change.
  useEffect(() => {
    const existing = documentBufferRegistry.getText(file.path);
    if (existing === undefined) {
      documentBufferRegistry.set(file.path, file.content, { savedText: file.savedContent });
    }
  }, [file.path, file.content, file.savedContent]);

  // Pull background streamed chunks appended into DocumentBufferRegistry for huge files.
  useEffect(() => {
    if (!bufferMeta) return;
    const regText = documentBufferRegistry.getText(file.path);
    if (regText !== undefined && regText !== contentRef.current && bufferMeta.chunkMeta) {
      contentRef.current = regText;
      setLocalContent(regText);
    }
  }, [file.path, bufferMeta]);

  const flushContent = useCallback(
    (value?: string) => {
      if (contentFlushTimer.current) {
        clearTimeout(contentFlushTimer.current);
        contentFlushTimer.current = null;
      }
      const next = value ?? contentRef.current;
      lastStoreContentRef.current = next;
      updateFileContent(file.path, next);
    },
    [file.path, updateFileContent],
  );

  const readViewport = useCallback((): ViewportSnapshot | null => {
    const ta = textareaRef.current;
    if (!ta) return null;
    return {
      selectionStart: ta.selectionStart,
      selectionEnd: ta.selectionEnd,
      scrollTop: ta.scrollTop,
    };
  }, []);

  const flushViewport = useCallback(() => {
    if (viewportFlushTimerRef.current !== null) {
      clearTimeout(viewportFlushTimerRef.current);
      viewportFlushTimerRef.current = null;
    }
    const viewport = readViewport() ?? pendingViewportRef.current;
    pendingViewportRef.current = null;
    if (viewport) updateFileViewport(file.path, viewport);
  }, [file.path, readViewport, updateFileViewport]);

  const flushPendingViewport = useCallback(() => {
    if (viewportFlushTimerRef.current === null) return;
    clearTimeout(viewportFlushTimerRef.current);
    viewportFlushTimerRef.current = null;
    const viewport = readViewport() ?? pendingViewportRef.current;
    pendingViewportRef.current = null;
    if (viewport) updateFileViewport(file.path, viewport);
  }, [file.path, readViewport, updateFileViewport]);

  const scheduleViewportSync = useCallback(
    (snapshot?: ViewportSnapshot) => {
      if (isComposingRef.current) return;
      const next = snapshot ?? readViewport();
      if (!next) return;
      pendingViewportRef.current = next;
      if (viewportFlushTimerRef.current !== null) {
        clearTimeout(viewportFlushTimerRef.current);
      }
      viewportFlushTimerRef.current = setTimeout(() => {
        viewportFlushTimerRef.current = null;
        const latest = readViewport() ?? pendingViewportRef.current;
        pendingViewportRef.current = null;
        if (latest) updateFileViewport(file.path, latest);
      }, VIEWPORT_DEBOUNCE_MS);
    },
    [file.path, readViewport, updateFileViewport],
  );

  useEffect(
    () =>
      registerEditorContentFlush(() => {
        if (contentFlushTimer.current !== null) {
          clearTimeout(contentFlushTimer.current);
          contentFlushTimer.current = null;
          lastStoreContentRef.current = contentRef.current;
          updateFileContent(file.path, contentRef.current);
        }
        flushPendingViewport();
      }),
    [file.path, updateFileContent, flushPendingViewport],
  );

  useEffect(() => {
    if (file.id !== fileIdRef.current) {
      if (contentFlushTimer.current) {
        clearTimeout(contentFlushTimer.current);
        contentFlushTimer.current = null;
      }
      fileIdRef.current = file.id;
      savedRef.current = file.savedContent;
      contentRef.current = file.content;
      lastStoreContentRef.current = file.content;
      setLocalContent(file.content);
      setWindowStartLine(0);
      historyRef.current.clear();
      documentBufferRegistry.set(file.path, file.content, { savedText: file.savedContent });
      return;
    }
    const savedChanged = file.savedContent !== savedRef.current;
    savedRef.current = file.savedContent;
    if (savedChanged) documentBufferRegistry.markSaved(file.path, file.savedContent);
    if (file.content === contentRef.current) {
      lastStoreContentRef.current = file.content;
      return;
    }
    if (
      contentFlushTimer.current !== null &&
      !savedChanged &&
      file.content === lastStoreContentRef.current
    ) {
      return;
    }
    if (contentFlushTimer.current) {
      clearTimeout(contentFlushTimer.current);
      contentFlushTimer.current = null;
    }
    contentRef.current = file.content;
    lastStoreContentRef.current = file.content;
    setLocalContent(file.content);
    historyRef.current.clear();
    documentBufferRegistry.set(file.path, file.content, { savedText: file.savedContent });
  }, [file.id, file.path, file.savedContent, file.content]);

  const recordViewport = useCallback(() => {
    scheduleViewportSync();
  }, [scheduleViewportSync]);

  useEffect(
    () => () => {
      if (viewportFlushTimerRef.current !== null) {
        clearTimeout(viewportFlushTimerRef.current);
        viewportFlushTimerRef.current = null;
        const pending = pendingViewportRef.current;
        pendingViewportRef.current = null;
        if (pending) updateFileViewport(file.path, pending);
      }
      if (contentFlushTimer.current !== null) {
        clearTimeout(contentFlushTimer.current);
        contentFlushTimer.current = null;
        lastStoreContentRef.current = contentRef.current;
        updateFileContent(file.path, contentRef.current);
      }
    },
    [file.path, updateFileContent, updateFileViewport],
  );

  const isUnloaded = Boolean(file.unloaded);
  useEffect(() => {
    if (isUnloaded) return;
    const ta = textareaRef.current;
    if (!ta) return;
    const { selectionStart, selectionEnd, scrollTop } = initialViewportRef.current;
    const raf = requestAnimationFrame(() => {
      const current = textareaRef.current;
      if (!current) return;
      const start = Math.min(selectionStart ?? 0, current.value.length);
      const end = Math.min(selectionEnd ?? start, current.value.length);
      current.setSelectionRange(start, end);
      current.scrollTop = scrollTop ?? 0;
      if (lineNumRef.current) lineNumRef.current.scrollTop = current.scrollTop;
    });
    return () => cancelAnimationFrame(raf);
  }, [file.id, isUnloaded]);

  useEffect(() => {
    const reveal = file.reveal;
    if (!reveal) return;
    const raf = requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      const value = ta.value;
      const lines = value.split('\n');
      let li = Math.min(Math.max(reveal.line - 1, 0), lines.length - 1);
      let start = lines.slice(0, li).reduce((acc, l) => acc + l.length + 1, 0);
      if (reveal.column && reveal.column > 1) {
        start += Math.min(Array.from(lines[li] ?? '').length, reveal.column - 1);
      }
      let end = start;
      if (reveal.sourceRange) {
        start = reveal.sourceRange.start;
        end = reveal.sourceRange.end;
        li = value.slice(0, start).split('\n').length - 1;
      } else if (reveal.text && reveal.text.length > 0) {
        const idx = value.indexOf(reveal.text, start);
        if (idx >= 0) {
          start = idx;
          end = idx + reveal.text.length;
        }
      }
      ta.focus();
      ta.setSelectionRange(start, end);
      const totalLines = lines.length || 1;
      const lineHeight = ta.scrollHeight / totalLines;
      ta.scrollTop = Math.max(0, (li - 2) * lineHeight);
      if (lineNumRef.current) lineNumRef.current.scrollTop = ta.scrollTop;
      updateFileViewport(file.path, {
        selectionStart: start,
        selectionEnd: end,
        scrollTop: ta.scrollTop,
      });
      clearFileReveal(file.path);
    });
    return () => cancelAnimationFrame(raf);
  }, [file.reveal, file.path, updateFileViewport, clearFileReveal]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      if (isReadOnly) return;
      const ta = e.target;
      const prevFull = contentRef.current;
      const slice = activeWindowRef.current;
      const nextFull = slice
        ? prevFull.slice(0, slice.startCharOffset) + ta.value + prevFull.slice(slice.endCharOffset)
        : ta.value;
      historyRef.current.record(prevFull, nextFull, Date.now(), true);
      contentRef.current = nextFull;
      documentBufferRegistry.update(file.path, nextFull);
      setLocalContent(nextFull);
      const debounceMs =
        nextFull.length > LARGE_DOC_SAFE_MODE_CHARS
          ? LARGE_CONTENT_DEBOUNCE_MS
          : NORMAL_CONTENT_DEBOUNCE_MS;
      if (contentFlushTimer.current) clearTimeout(contentFlushTimer.current);
      contentFlushTimer.current = setTimeout(() => flushContent(nextFull), debounceMs);
      scheduleViewportSync({
        selectionStart: ta.selectionStart,
        selectionEnd: ta.selectionEnd,
        scrollTop: ta.scrollTop,
      });
    },
    [isReadOnly, file.path, flushContent, scheduleViewportSync],
  );

  const applyRestoredContent = useCallback(
    (restoredText: string, caretInFull: number) => {
      contentRef.current = restoredText;
      documentBufferRegistry.update(file.path, restoredText);
      if (contentFlushTimer.current) {
        clearTimeout(contentFlushTimer.current);
        contentFlushTimer.current = null;
      }
      setLocalContent(restoredText);
      lastStoreContentRef.current = restoredText;
      updateFileContent(file.path, restoredText);
      const sliceOffset = activeWindowRef.current?.startCharOffset ?? 0;
      const localCaret = Math.max(0, caretInFull - sliceOffset);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          const clamped = Math.min(localCaret, ta.value.length);
          ta.focus();
          ta.setSelectionRange(clamped, clamped);
          scheduleViewportSync({
            selectionStart: clamped,
            selectionEnd: clamped,
            scrollTop: ta.scrollTop,
          });
        }
      });
    },
    [file.path, updateFileContent, scheduleViewportSync],
  );

  const handleUndo = useCallback(() => {
    if (isReadOnly) return false;
    const outcome = historyRef.current.undo(contentRef.current);
    if (!outcome) return false;
    applyRestoredContent(outcome.text, outcome.caret);
    return true;
  }, [isReadOnly, applyRestoredContent]);

  const handleRedo = useCallback(() => {
    if (isReadOnly) return false;
    const outcome = historyRef.current.redo(contentRef.current);
    if (!outcome) return false;
    applyRestoredContent(outcome.text, outcome.caret);
    return true;
  }, [isReadOnly, applyRestoredContent]);

  const handleUndoRef = useRef(handleUndo);
  handleUndoRef.current = handleUndo;
  const handleRedoRef = useRef(handleRedo);
  handleRedoRef.current = handleRedo;

  useEffect(() => {
    if (isReadOnly) return;
    return registerEditorHistoryHandler({
      getContainer: () => textareaRef.current,
      undo: () => handleUndoRef.current(),
      redo: () => handleRedoRef.current(),
    });
  }, [isReadOnly]);

  const syncVirtualizedGutter = useCallback(
    (ta: HTMLTextAreaElement) => {
      if (displayLineCount <= GUTTER_VIRTUALIZE_THRESHOLD) return;
      const lineH =
        ta.scrollHeight > 0 && displayLineCount > 0
          ? Math.max(14, ta.scrollHeight / displayLineCount)
          : GUTTER_DEFAULT_LINE_HEIGHT_PX;
      const viewH = ta.clientHeight > 0 ? ta.clientHeight : 600;
      const firstVisible = Math.floor(ta.scrollTop / lineH);
      const visibleLines = Math.ceil(viewH / lineH);
      const nextStart = Math.max(0, firstVisible - GUTTER_OVERSCAN_LINES);
      const nextEnd = Math.min(
        displayLineCount,
        firstVisible + visibleLines + GUTTER_OVERSCAN_LINES,
      );
      const cur = gutterRangeRef.current;
      if (
        Math.abs(nextStart - cur.start) >= GUTTER_RECOMPUTE_STEP ||
        Math.abs(nextEnd - cur.end) >= GUTTER_RECOMPUTE_STEP
      ) {
        setGutterRange({ start: nextStart, end: nextEnd });
      }
    },
    [displayLineCount],
  );

  const handleScroll = useCallback(() => {
    const ta = textareaRef.current;
    if (ta) {
      if (lineNumRef.current) lineNumRef.current.scrollTop = ta.scrollTop;
      syncVirtualizedGutter(ta);
    }
    recordViewport();
  }, [recordViewport, syncVirtualizedGutter]);

  const handleLoadNextChunk = useCallback(async () => {
    if (!currentProjectPath || !chunkMeta || chunkMeta.eof || loadingMoreChunk) return;
    setLoadingMoreChunk(true);
    try {
      const res = await readFileChunk({
        projectPath: currentProjectPath,
        filePath: file.path,
        offsetBytes: chunkMeta.nextOffset,
        maxBytes: CHUNK_LOAD_MORE_BYTES,
      });
      if (res) {
        documentBufferRegistry.appendChunk(file.path, res.chunk, {
          totalBytes: res.totalBytes,
          loadedBytes: res.nextOffset,
          nextOffset: res.nextOffset,
          eof: res.eof,
          truncated: res.truncated,
          chunkCount: chunkMeta.chunkCount + 1,
        });
        if (res.eof) {
          const fullText = documentBufferRegistry.getText(file.path);
          const curTab = useAppStore.getState().openFiles.find((f) => f.path === file.path);
          if (fullText !== undefined && curTab) {
            useAppStore.getState().reconcileExternalFile(file.path, fullText, curTab.savedContent);
          }
        }
      }
    } finally {
      setLoadingMoreChunk(false);
    }
  }, [currentProjectPath, chunkMeta, loadingMoreChunk, file.path]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (isReadOnly || e.altKey || e.nativeEvent.isComposing || !isPrimaryMod(e)) return;
      if (matchesKeyCode(e, 'Z') && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if (
        (matchesKeyCode(e, 'Z') && e.shiftKey) ||
        (matchesKeyCode(e, 'Y') && !e.shiftKey)
      ) {
        e.preventDefault();
        handleRedo();
      }
    },
    [isReadOnly, handleUndo, handleRedo],
  );

  const handleFindClose = useCallback(() => {
    setFindMode(null);
    textareaRef.current?.focus();
  }, []);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const reg = registerEditorFindTarget(() => rootRef.current);
    findTargetIdRef.current = reg.id;
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isFindShortcut(e)) {
        e.preventDefault();
        setFindMode('find');
      } else if (!isReadOnly && isReplaceShortcut(e)) {
        e.preventDefault();
        setFindMode('replace');
      }
    };
    el.addEventListener('keydown', handler as EventListener);
    return () => {
      el.removeEventListener('keydown', handler as EventListener);
      reg.unregister();
      if (findTargetIdRef.current === reg.id) findTargetIdRef.current = null;
    };
  }, [isReadOnly]);

  const findRequest = useAppStore((s) => s.findRequest);
  useEffect(() => {
    if (!findRequest) {
      handledFindNonceRef.current = 0;
      return;
    }
    if (findRequest.nonce <= handledFindNonceRef.current) return;
    handledFindNonceRef.current = findRequest.nonce;
    if (!isActiveEditorFindTarget(findTargetIdRef.current)) return;
    setFindMode(isReadOnly && findRequest.mode === 'replace' ? 'find' : findRequest.mode);
  }, [findRequest, isReadOnly]);

  const adapter: FindReplaceAdapter = useMemo(
    () => ({
      getText: () => textareaValue,
      highlight: (match: FindMatch) => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.setSelectionRange(match.start, match.end);
        const linesBefore = countLinesFast(textareaValue.slice(0, match.start));
        const lineHeight = ta.scrollHeight / (displayLineCount || 1);
        ta.scrollTop = Math.max(0, (linesBefore - 3) * lineHeight);
        if (lineNumRef.current) lineNumRef.current.scrollTop = ta.scrollTop;
      },
      replaceOne: (match: FindMatch, replacement: string) => {
        if (isReadOnly) return;
        const prevFull = contentRef.current;
        const offset = activeWindowRef.current?.startCharOffset ?? 0;
        const next =
          prevFull.slice(0, offset + match.start) +
          replacement +
          prevFull.slice(offset + match.end);
        historyRef.current.record(prevFull, next, Date.now(), false);
        contentRef.current = next;
        documentBufferRegistry.update(file.path, next);
        setLocalContent(next);
        if (contentFlushTimer.current) {
          clearTimeout(contentFlushTimer.current);
          contentFlushTimer.current = null;
        }
        lastStoreContentRef.current = next;
        updateFileContent(file.path, next);
      },
      replaceAll: (matches: FindMatch[], replacement: string) => {
        if (isReadOnly) return;
        const prevFull = contentRef.current;
        const offset = activeWindowRef.current?.startCharOffset ?? 0;
        let result = prevFull;
        for (let i = matches.length - 1; i >= 0; i--) {
          const m = matches[i]!;
          result = result.slice(0, offset + m.start) + replacement + result.slice(offset + m.end);
        }
        historyRef.current.record(prevFull, result, Date.now(), false);
        contentRef.current = result;
        documentBufferRegistry.update(file.path, result);
        setLocalContent(result);
        if (contentFlushTimer.current) {
          clearTimeout(contentFlushTimer.current);
          contentFlushTimer.current = null;
        }
        lastStoreContentRef.current = result;
        updateFileContent(file.path, result);
      },
    }),
    [isReadOnly, textareaValue, displayLineCount, file.path, updateFileContent],
  );

  const ext = file.name.split('.').pop()?.toUpperCase() ?? 'TEXT';
  const virtualizedGutter = displayLineCount > GUTTER_VIRTUALIZE_THRESHOLD;
  const visStart = virtualizedGutter
    ? Math.max(0, Math.min(gutterRange.start, displayLineCount))
    : 0;
  const visEnd = virtualizedGutter
    ? Math.min(displayLineCount, Math.max(visStart + 1, gutterRange.end))
    : displayLineCount;

  return (
    <div
      ref={rootRef}
      className="file-editor-code"
      data-large-doc-mode={isLargeDoc ? 'true' : undefined}
      data-windowed-mode={isWindowedMode ? 'true' : undefined}
      data-partial-chunk-readonly={isPartialChunkReadOnly ? 'true' : undefined}
    >
      {findMode && (
        <FindReplaceBar
          initialMode={findMode ?? 'find'}
          adapter={adapter}
          onClose={handleFindClose}
        />
      )}
      {activeWindow && (
        <div className="editor-status-bar" data-testid="code-editor-window-bar">
          <span>
            L{activeWindow.startLine + 1}–{activeWindow.endLine} / {activeWindow.totalLines}
            {chunkMeta && !chunkMeta.eof
              ? ` · ${Math.round(chunkMeta.loadedBytes / 1024)}/${Math.round(chunkMeta.totalBytes / 1024)} KB`
              : ''}
          </span>
          <div className="editor-status-right">
            <Button
              size="small"
              appearance="subtle"
              disabled={!activeWindow.hasMoreBefore}
              icon={<FluentIcon name="chevronLeft" width={12} height={12} />}
              aria-label="Previous window"
              onClick={() =>
                setWindowStartLine((prev) => Math.max(0, prev - HUGE_WINDOW_MAX_LINES))
              }
            />
            <Button
              size="small"
              appearance="subtle"
              disabled={!activeWindow.hasMoreAfter}
              icon={<FluentIcon name="chevronRight" width={12} height={12} />}
              aria-label="Next window"
              onClick={() => setWindowStartLine((prev) => prev + HUGE_WINDOW_MAX_LINES)}
            />
            {chunkMeta && !chunkMeta.eof && (
              <Button
                size="small"
                appearance="subtle"
                disabled={loadingMoreChunk}
                icon={<FluentIcon name="chevronDown" width={12} height={12} />}
                aria-label="Load next chunk"
                onClick={() => {
                  void handleLoadNextChunk();
                }}
              />
            )}
          </div>
        </div>
      )}
      <div className="code-editor-body">
        <div
          className="code-editor-line-numbers"
          ref={lineNumRef}
          aria-hidden="true"
          data-virtualized-gutter={virtualizedGutter ? 'true' : undefined}
        >
          {virtualizedGutter && visStart > 0 && (
            <div style={{ height: `${visStart * GUTTER_DEFAULT_LINE_HEIGHT_PX}px` }} />
          )}
          {Array.from({ length: Math.max(0, visEnd - visStart) }, (_, idx) => {
            const lineNumber = displayLineOffset + visStart + idx + 1;
            return <span key={lineNumber}>{lineNumber}</span>;
          })}
          {virtualizedGutter && visEnd < displayLineCount && (
            <div
              style={{ height: `${(displayLineCount - visEnd) * GUTTER_DEFAULT_LINE_HEIGHT_PX}px` }}
            />
          )}
        </div>
        <textarea
          ref={textareaRef}
          className="code-editor-textarea"
          value={textareaValue}
          readOnly={isReadOnly}
          onChange={handleChange}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
            scheduleViewportSync();
          }}
          onScroll={handleScroll}
          onKeyDown={handleKeyDown}
          onKeyUp={recordViewport}
          onMouseUp={recordViewport}
          onSelect={recordViewport}
          onBlur={() => {
            if (contentFlushTimer.current !== null) flushContent();
            flushViewport();
          }}
          spellCheck={effectiveSpellCheck}
        />
      </div>
      <EditorStatusBar content={localContent} fileType={ext} scopeKey={file.id} />
    </div>
  );
}
