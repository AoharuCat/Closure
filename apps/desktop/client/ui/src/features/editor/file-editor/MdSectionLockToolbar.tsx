import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { Button, FluentIcon, Tooltip } from '../../../shared/components/fluent';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { useToastStore } from '../../../shared/store/toastStore';
import { getFrontmatterBlock } from '../../../shared/utils/frontmatter';
import { OutlineFluentIcon } from '../fluentOutlineIcons';
import {
  countMdLockedSegments,
  findContainingLockSegment,
  getLockedLineNumbers,
  isMarkdownLockableFile,
  toggleMdSectionLock,
} from './mdSectionLock';
import './md-section-lock.css';

export interface MdSectionLockToolbarProps {
  readonly lockedCount: number;
  readonly selectionInsideLock: boolean;
  readonly disabled?: boolean;
  readonly onToggleLock: () => void;
}

export function MdSectionLockToolbar({
  lockedCount,
  selectionInsideLock,
  disabled = false,
  onToggleLock,
}: MdSectionLockToolbarProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { tOr } = useI18n(resolvedLocale);

  const label = selectionInsideLock
    ? tOr('editor.mdLock.unlockSelection', '解除锁定')
    : tOr('editor.mdLock.lockSelection', '锁定选区');
  const hint = selectionInsideLock
    ? tOr('editor.mdLock.unlockHint', '移除当前段落的锁定标记')
    : tOr('editor.mdLock.lockHint', '用锁定标记保护选中段落，避免 AI 改写');

  return (
    <div
      className="md-lock-toolbar"
      data-testid="md-section-lock-toolbar"
      aria-label={tOr('editor.mdLock.toolbarAriaLabel', '段落锁定工具栏')}
    >
      <div className="md-lock-toolbar__status">
        {lockedCount > 0 ? (
          <span className="md-lock-toolbar__count" data-testid="md-section-lock-count">
            <OutlineFluentIcon name="lock" fontSize={12} />
            {tOr('editor.mdLock.lockedCount', '已锁定 {count} 段', { count: lockedCount })}
          </span>
        ) : (
          <span className="md-lock-toolbar__hint">
            {tOr('editor.mdLock.lockHint', '用锁定标记保护选中段落，避免 AI 改写')}
          </span>
        )}
      </div>
      <Tooltip label={hint} placement="bottom">
        <Button
          type="button"
          size="small"
          appearance="subtle"
          disabled={disabled}
          className={`md-lock-toolbar__btn${selectionInsideLock ? ' is-locked' : ''}`}
          icon={
            <OutlineFluentIcon name={selectionInsideLock ? 'lockOpen' : 'lock'} fontSize={14} />
          }
          data-testid="md-section-lock-toggle"
          data-lock-mode={selectionInsideLock ? 'unlock' : 'lock'}
          onMouseDown={(e) => {
            e.preventDefault();
          }}
          onClick={onToggleLock}
        >
          {label}
        </Button>
      </Tooltip>
    </div>
  );
}

export function useCodeEditorMdLock(opts: {
  fileName: string;
  filePath: string;
  enabled: boolean;
  isReadOnly: boolean;
  localContent: string;
  contentRef: RefObject<string>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onCommit: (
    prevFull: string,
    nextFull: string,
    nextSelection?: { start: number; end: number },
  ) => void;
}) {
  const { fileName, enabled, isReadOnly, localContent, contentRef, textareaRef, onCommit } = opts;
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { tOr } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const [selectionInsideLock, setSelectionInsideLock] = useState(false);

  const isMdLockable = enabled && isMarkdownLockableFile(fileName);
  const lockedLineNumbers = useMemo(
    () => (isMdLockable ? getLockedLineNumbers(localContent) : null),
    [isMdLockable, localContent],
  );
  const lockedSegmentCount = useMemo(
    () => (isMdLockable ? countMdLockedSegments(localContent) : 0),
    [isMdLockable, localContent],
  );

  const syncSelectionLock = useCallback(() => {
    if (!isMdLockable) return;
    const ta = textareaRef.current;
    if (!ta) return;
    setSelectionInsideLock(
      findContainingLockSegment(contentRef.current, ta.selectionStart, ta.selectionEnd) !== null,
    );
  }, [isMdLockable, textareaRef, contentRef]);

  const handleToggleLock = useCallback(() => {
    if (isReadOnly || !isMdLockable) return;
    const ta = textareaRef.current;
    const prevFull = contentRef.current;
    const outcome = toggleMdSectionLock(prevFull, ta?.selectionStart ?? 0, ta?.selectionEnd ?? 0);
    if (outcome.action === 'noop') {
      showToast(tOr('editor.mdLock.emptySelectionHint', '请先选中一段要锁定的正文内容'), 'info');
      return;
    }
    onCommit(prevFull, outcome.nextContent, outcome.nextSelection);
    setSelectionInsideLock(outcome.action === 'locked');
    showToast(
      outcome.action === 'locked'
        ? tOr('editor.mdLock.lockedToast', '已锁定所选段落，AI 改写时将跳过此处')
        : tOr('editor.mdLock.unlockedToast', '已解除当前段落锁定'),
      'success',
    );
  }, [isReadOnly, isMdLockable, textareaRef, contentRef, onCommit, showToast, tOr]);

  return {
    isMdLockable,
    lockedLineNumbers,
    lockedSegmentCount,
    selectionInsideLock,
    syncSelectionLock,
    handleToggleLock,
  };
}

export function CodeEditorWindowBar({
  startLine,
  endLine,
  totalLines,
  hasMoreBefore,
  hasMoreAfter,
  chunkInfo,
  loadingMoreChunk,
  onPrev,
  onNext,
  onLoadMore,
}: {
  startLine: number;
  endLine: number;
  totalLines: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  chunkInfo: string | null;
  loadingMoreChunk: boolean;
  onPrev: () => void;
  onNext: () => void;
  onLoadMore: () => void;
}) {
  return (
    <div className="editor-status-bar" data-testid="code-editor-window-bar">
      <span>
        L{startLine + 1}–{endLine} / {totalLines}
        {chunkInfo ? ` · ${chunkInfo}` : ''}
      </span>
      <div className="editor-status-right">
        <Button
          size="small"
          appearance="subtle"
          disabled={!hasMoreBefore}
          icon={<FluentIcon name="chevronLeft" width={12} height={12} />}
          aria-label="Previous window"
          onClick={onPrev}
        />
        <Button
          size="small"
          appearance="subtle"
          disabled={!hasMoreAfter}
          icon={<FluentIcon name="chevronRight" width={12} height={12} />}
          aria-label="Next window"
          onClick={onNext}
        />
        {chunkInfo !== null && (
          <Button
            size="small"
            appearance="subtle"
            disabled={loadingMoreChunk}
            icon={<FluentIcon name="chevronDown" width={12} height={12} />}
            aria-label="Load next chunk"
            onClick={onLoadMore}
          />
        )}
      </div>
    </div>
  );
}

export function commitCodeEditorContent(opts: {
  prevFull: string;
  nextFull: string;
  filePath: string;
  history: { record: (from: string, to: string, now: number, merge: boolean) => void };
  contentRef: RefObject<string>;
  lastStoreContentRef: RefObject<string>;
  contentFlushTimerRef: RefObject<ReturnType<typeof setTimeout> | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  setLocalContent: (next: string) => void;
  updateBuffer: (path: string, next: string) => void;
  updateFileContent: (path: string, next: string) => void;
  nextSel?: { start: number; end: number };
}) {
  opts.history.record(opts.prevFull, opts.nextFull, Date.now(), false);
  opts.contentRef.current = opts.nextFull;
  opts.updateBuffer(opts.filePath, opts.nextFull);
  opts.setLocalContent(opts.nextFull);
  if (opts.contentFlushTimerRef.current) {
    clearTimeout(opts.contentFlushTimerRef.current);
    opts.contentFlushTimerRef.current = null;
  }
  opts.lastStoreContentRef.current = opts.nextFull;
  opts.updateFileContent(opts.filePath, opts.nextFull);
  if (opts.nextSel) {
    const sel = opts.nextSel;
    requestAnimationFrame(() => {
      const cur = opts.textareaRef.current;
      if (!cur) return;
      cur.focus();
      cur.setSelectionRange(
        Math.min(sel.start, cur.value.length),
        Math.min(sel.end, cur.value.length),
      );
    });
  }
}

export function CodeEditorLineGutter({
  lineNumRef,
  virtualizedGutter,
  visStart,
  visEnd,
  displayLineOffset,
  displayLineCount,
  lineHeightPx,
  lockedLineNumbers,
}: {
  lineNumRef: RefObject<HTMLDivElement | null>;
  virtualizedGutter: boolean;
  visStart: number;
  visEnd: number;
  displayLineOffset: number;
  displayLineCount: number;
  lineHeightPx: number;
  lockedLineNumbers: ReadonlySet<number> | null;
}) {
  return (
    <div
      className="code-editor-line-numbers"
      ref={lineNumRef}
      aria-hidden="true"
      data-virtualized-gutter={virtualizedGutter ? 'true' : undefined}
    >
      {virtualizedGutter && visStart > 0 && (
        <div style={{ height: `${visStart * lineHeightPx}px` }} />
      )}
      {Array.from({ length: Math.max(0, visEnd - visStart) }, (_, idx) => {
        const lineNumber = displayLineOffset + visStart + idx + 1;
        const isLocked = lockedLineNumbers?.has(lineNumber) ?? false;
        return (
          <span
            key={lineNumber}
            className={isLocked ? 'is-locked-line' : undefined}
            data-locked-line={isLocked ? 'true' : undefined}
          >
            {lineNumber}
          </span>
        );
      })}
      {virtualizedGutter && visEnd < displayLineCount && (
        <div style={{ height: `${(displayLineCount - visEnd) * lineHeightPx}px` }} />
      )}
    </div>
  );
}

function resolveRichSelectionRange(
  fullContent: string,
  sel: Selection | null,
  containerEl: HTMLElement | null,
): { start: number; end: number } | null {
  if (!sel || sel.rangeCount === 0) return null;
  const trimmed = sel.toString().trim();
  if (!trimmed) return null;
  const rootEl = containerEl?.querySelector('.ProseMirror') ?? containerEl;
  if (rootEl && sel.anchorNode && !rootEl.contains(sel.anchorNode)) return null;

  const fmLen = getFrontmatterBlock(fullContent)?.length ?? 0;
  const body = fullContent.slice(fmLen);
  const matches: number[] = [];
  let cursor = 0;
  while (cursor <= body.length - trimmed.length) {
    const idx = body.indexOf(trimmed, cursor);
    if (idx < 0) break;
    matches.push(idx);
    cursor = idx + 1;
  }
  if (matches.length === 0) return null;
  if (matches.length === 1) {
    const start = fmLen + matches[0]!;
    return { start, end: start + trimmed.length };
  }

  let chosenIdx = matches[0]!;
  if (rootEl && typeof document !== 'undefined') {
    try {
      const range = sel.getRangeAt(0);
      const preRange = document.createRange();
      preRange.setStart(rootEl, 0);
      preRange.setEnd(range.startContainer, range.startOffset);
      const beforeText = preRange.toString();

      const postRange = document.createRange();
      postRange.setStart(range.endContainer, range.endOffset);
      postRange.setEnd(rootEl, rootEl.childNodes.length);
      const afterText = postRange.toString();

      let occurrence = 0;
      let occCursor = 0;
      while (occCursor <= beforeText.length - trimmed.length) {
        const hit = beforeText.indexOf(trimmed, occCursor);
        if (hit < 0) break;
        occurrence += 1;
        occCursor = hit + 1;
      }

      const normBefore = beforeText.replace(/\s+/g, ' ').slice(-40);
      const normAfter = afterText.replace(/\s+/g, ' ').slice(0, 40);
      let bestScore = -1;
      matches.forEach((pos, i) => {
        let score = i === Math.min(occurrence, matches.length - 1) ? 1 : 0;
        if (normBefore) {
          const candBefore = body.slice(Math.max(0, pos - 60), pos).replace(/\s+/g, ' ');
          const maxLen = Math.min(candBefore.length, normBefore.length);
          let matched = 0;
          while (
            matched < maxLen &&
            candBefore[candBefore.length - 1 - matched] ===
              normBefore[normBefore.length - 1 - matched]
          ) {
            matched += 1;
          }
          score += (2 * matched) / normBefore.length;
        }
        if (normAfter) {
          const candAfter = body
            .slice(pos + trimmed.length, pos + trimmed.length + 60)
            .replace(/\s+/g, ' ');
          const maxLen = Math.min(candAfter.length, normAfter.length);
          let matched = 0;
          while (matched < maxLen && candAfter[matched] === normAfter[matched]) {
            matched += 1;
          }
          score += (2 * matched) / normAfter.length;
        }
        if (score > bestScore) {
          bestScore = score;
          chosenIdx = pos;
        }
      });
    } catch {
      chosenIdx = matches[0]!;
    }
  }

  const start = fmLen + chosenIdx;
  return { start, end: start + trimmed.length };
}

export function useRichMarkdownMdLock(opts: {
  fileName: string;
  isReadOnly: boolean;
  content: string;
  contentRef: RefObject<string>;
  containerRef?: RefObject<HTMLElement | null>;
  onApplyContent: (nextContent: string) => void;
}) {
  const { fileName, isReadOnly, content, contentRef, containerRef, onApplyContent } = opts;
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { tOr } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const isMdLockable = isMarkdownLockableFile(fileName);
  const lockedSegmentCount = isMdLockable ? countMdLockedSegments(content) : 0;
  const [selectionInsideLock, setSelectionInsideLock] = useState(false);

  const syncSelectionLock = useCallback(() => {
    if (!isMdLockable || lockedSegmentCount === 0 || typeof window === 'undefined') {
      setSelectionInsideLock(false);
      return;
    }
    const resolved = resolveRichSelectionRange(
      contentRef.current,
      window.getSelection(),
      containerRef?.current ?? null,
    );
    if (!resolved) {
      setSelectionInsideLock(false);
      return;
    }
    setSelectionInsideLock(
      findContainingLockSegment(contentRef.current, resolved.start, resolved.end) !== null,
    );
  }, [isMdLockable, lockedSegmentCount, contentRef, containerRef]);

  useEffect(() => {
    syncSelectionLock();
    if (!isMdLockable || typeof document === 'undefined') return;
    const onSelectionChange = () => syncSelectionLock();
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [isMdLockable, content, lockedSegmentCount, syncSelectionLock]);

  const handleToggleLock = useCallback(() => {
    if (isReadOnly || !isMdLockable) return;
    const full = contentRef.current;
    const resolved =
      typeof window !== 'undefined'
        ? resolveRichSelectionRange(full, window.getSelection(), containerRef?.current ?? null)
        : null;
    if (!resolved) {
      showToast(tOr('editor.mdLock.emptySelectionHint', '请先选中一段要锁定的正文内容'), 'info');
      return;
    }
    const outcome = toggleMdSectionLock(full, resolved.start, resolved.end);
    if (outcome.action === 'noop') {
      showToast(tOr('editor.mdLock.emptySelectionHint', '请先选中一段要锁定的正文内容'), 'info');
      return;
    }
    onApplyContent(outcome.nextContent);
    setSelectionInsideLock(outcome.action === 'locked');
    showToast(
      outcome.action === 'locked'
        ? tOr('editor.mdLock.lockedToast', '已锁定所选段落，AI 改写时将跳过此处')
        : tOr('editor.mdLock.unlockedToast', '已解除当前段落锁定'),
      'success',
    );
  }, [isReadOnly, isMdLockable, contentRef, containerRef, onApplyContent, showToast, tOr]);

  return { isMdLockable, lockedSegmentCount, selectionInsideLock, handleToggleLock };
}
