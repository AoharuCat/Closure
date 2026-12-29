import { memo, useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { useAppStore } from '../../shared/store/appStore';
import { documentBufferRegistry } from '../../shared/store/documentBufferRegistry';
import {
  extractDocumentHeadingsAsync,
  WORKER_OFFLOAD_MIN_CHARS,
} from '../../workers/documentWorkerClient';
import { extractHeadings, type HeadingEntry } from '../editor/DocOutline';
import {
  Button,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
} from '../../shared/components/fluent';

const EMPTY_HEADINGS: HeadingEntry[] = [];

export const WritingOutlinePopover = memo(function WritingOutlinePopover({
  manuscriptPath,
  manuscriptAreaRef,
  effectiveView,
  outlineLabel,
  outlineTooltip,
  outlineEmpty,
  navAria,
}: {
  manuscriptPath: string;
  manuscriptAreaRef: RefObject<HTMLDivElement | null>;
  effectiveView: 'manuscript' | 'run';
  outlineLabel: string;
  outlineTooltip: string;
  outlineEmpty: string;
  navAria: string;
}) {
  const [outlineOpen, setOutlineOpen] = useState(false);

  const openContent = useAppStore((s) =>
    outlineOpen ? s.openFiles.find((f) => f.path === manuscriptPath)?.content : undefined,
  );
  const effectiveOutlineText = outlineOpen
    ? (documentBufferRegistry.getText(manuscriptPath) ?? openContent)
    : undefined;
  const [asyncHeadings, setAsyncHeadings] = useState<HeadingEntry[]>(EMPTY_HEADINGS);

  useEffect(() => {
    setOutlineOpen(false);
  }, [manuscriptPath, effectiveView]);

  const useWorkerHeadings = Boolean(
    outlineOpen &&
      effectiveOutlineText !== undefined &&
      effectiveOutlineText.length >= WORKER_OFFLOAD_MIN_CHARS,
  );
  const syncHeadings = useMemo(
    () =>
      !useWorkerHeadings && outlineOpen && effectiveOutlineText !== undefined
        ? extractHeadings(effectiveOutlineText)
        : EMPTY_HEADINGS,
    [useWorkerHeadings, outlineOpen, effectiveOutlineText],
  );
  useEffect(() => {
    if (!useWorkerHeadings || effectiveOutlineText === undefined) return;
    let cancelled = false;
    void extractDocumentHeadingsAsync(effectiveOutlineText).then((items) => {
      if (!cancelled) setAsyncHeadings(items as HeadingEntry[]);
    });
    return () => {
      cancelled = true;
    };
  }, [useWorkerHeadings, effectiveOutlineText]);
  const headings = useWorkerHeadings ? asyncHeadings : syncHeadings;

  const jumpToHeading = useCallback(
    (entry: HeadingEntry) => {
      const area = manuscriptAreaRef.current;
      if (!area) return;
      const richHeadings = area.querySelectorAll(
        '.ProseMirror h1, .ProseMirror h2, .ProseMirror h3, .ProseMirror h4, .ProseMirror h5, .ProseMirror h6',
      );
      const richTarget = richHeadings[entry.index];
      if (richTarget) {
        richTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      const textarea = area.querySelector(
        'textarea.code-editor-textarea',
      ) as HTMLTextAreaElement | null;
      const content = useAppStore
        .getState()
        .openFiles.find((f) => f.path === manuscriptPath)?.content;
      if (textarea && content !== undefined) {
        const lines = content.split('\n');
        let offset = 0;
        for (let i = 0; i < Math.min(entry.line, lines.length); i++) {
          offset += lines[i].length + 1;
        }
        textarea.focus();
        textarea.setSelectionRange(offset, offset);
      }
    },
    [manuscriptAreaRef, manuscriptPath],
  );

  return (
    <Popover
      open={outlineOpen}
      positioning="below-end"
      onOpenChange={(_, data) => setOutlineOpen(data.open)}
    >
      <PopoverTrigger disableButtonEnhancement>
        <Button
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="bulletList" width={14} height={14} />}
          aria-label={outlineLabel}
          title={outlineTooltip}
          data-testid="writing-header-outline-btn"
        />
      </PopoverTrigger>
      <PopoverSurface className="writing-header-outline-popover" aria-label={outlineTooltip}>
        {headings.length === 0 ? (
          <p className="writing-header-outline-empty">{outlineEmpty}</p>
        ) : (
          <nav className="writing-header-outline-list" aria-label={navAria}>
            {headings.map((h) => (
              <Button
                appearance="transparent"
                size="small"
                key={`${h.line}-${h.index}`}
                type="button"
                className="doc-outline-item"
                style={{ paddingLeft: `${(h.level - 1) * 0.6 + 0.4}rem` }}
                onClick={() => {
                  jumpToHeading(h);
                  setOutlineOpen(false);
                }}
              >
                {h.text}
              </Button>
            ))}
          </nav>
        )}
      </PopoverSurface>
    </Popover>
  );
});
