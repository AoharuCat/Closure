import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { Button, FluentIcon, Input, ToggleButton, Tooltip } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import './file-editor/editor-overhaul.css';

export type FindReplaceMode = 'find' | 'replace';

export type FindMatch = {
  index: number;
  start: number;
  end: number;
};

export type FindReplaceAdapter = {
  getText: () => string;
  highlight: (match: FindMatch) => void;
  replaceOne: (match: FindMatch, replacement: string) => void;
  replaceAll: (matches: FindMatch[], replacement: string) => void;
  /** Optional document mutation subscription so stateful editors (e.g. TipTap) trigger immediate match recomputation. */
  subscribe?: (listener: () => void) => () => void;
};

type Props = {
  adapter: FindReplaceAdapter;
  onClose: () => void;
  /** Initial mode: 'find' = find only, 'replace' = show replace row too */
  initialMode?: 'find' | 'replace';
};

function computeMatches(text: string, query: string, caseSensitive: boolean): FindMatch[] {
  if (!query) return [];
  const matches: FindMatch[] = [];
  const flags = caseSensitive ? 'g' : 'gi';
  let re: RegExp;
  try {
    re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  } catch {
    return [];
  }
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text)) !== null) {
    matches.push({ index: i++, start: m.index, end: m.index + m[0].length });
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return matches;
}

export function FindReplaceBar({ adapter, onClose, initialMode = 'find' }: Props) {
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);

  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [expanded, setExpanded] = useState(initialMode === 'replace');
  const replaceRowId = useId();
  const [docRevision, setDocRevision] = useState(0);
  const queryRef = useRef<HTMLInputElement>(null);
  const nextReplaceOffsetRef = useRef<number | null>(null);
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const prevSearchRef = useRef({ query, caseSensitive });

  useEffect(() => {
    if (initialMode === 'replace') setExpanded(true);
  }, [initialMode]);

  useEffect(() => {
    return adapter.subscribe?.(() => {
      setDocRevision((v) => v + 1);
    });
  }, [adapter]);

  const matches = useMemo(
    () => computeMatches(adapter.getText(), query, caseSensitive),
    [adapter, query, caseSensitive, docRevision],
  );

  useEffect(() => {
    queryRef.current?.focus();
    queryRef.current?.select();
  }, []);

  useEffect(() => {
    const searchChanged =
      prevSearchRef.current.query !== query ||
      prevSearchRef.current.caseSensitive !== caseSensitive;
    prevSearchRef.current = { query, caseSensitive };
    const replaceOffset = nextReplaceOffsetRef.current;
    nextReplaceOffsetRef.current = null;

    if (matches.length === 0) {
      setActiveIndex(0);
      return;
    }

    let idx: number;
    if (replaceOffset !== null) {
      const afterIdx = matches.findIndex((m) => m.start >= replaceOffset);
      idx = afterIdx >= 0 ? afterIdx : 0;
    } else if (searchChanged) {
      idx = activeIndexRef.current >= matches.length ? 0 : activeIndexRef.current;
    } else {
      idx = Math.min(activeIndexRef.current, matches.length - 1);
    }

    setActiveIndex(idx);
    // Only jump editor selection/scroll on explicit search criteria change or replace step;
    // passive recomputations from typing in the document body must never steal the caret.
    if (searchChanged || replaceOffset !== null) {
      adapterRef.current.highlight(matches[idx]!);
    }
  }, [matches, query, caseSensitive]);

  const safeActiveIndex = matches.length === 0 ? 0 : Math.min(activeIndex, matches.length - 1);

  const goNext = () => {
    if (matches.length === 0) return;
    const next = (safeActiveIndex + 1) % matches.length;
    setActiveIndex(next);
    adapter.highlight(matches[next]!);
  };

  const goPrev = () => {
    if (matches.length === 0) return;
    const next = (safeActiveIndex - 1 + matches.length) % matches.length;
    setActiveIndex(next);
    adapter.highlight(matches[next]!);
  };

  const doReplaceOne = () => {
    if (matches.length === 0) return;
    const target = matches[safeActiveIndex] ?? matches[0]!;
    nextReplaceOffsetRef.current = target.start + replacement.length;
    adapter.replaceOne(target, replacement);
    setDocRevision((v) => v + 1);
  };

  const doReplaceAll = () => {
    if (matches.length === 0) return;
    nextReplaceOffsetRef.current = null;
    adapter.replaceAll(matches, replacement);
    setDocRevision((v) => v + 1);
  };

  const handleKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) goPrev();
      else goNext();
    }
  };

  const matchCountText =
    matches.length === 0
      ? t('writing.findReplace.noMatches')
      : t('writing.findReplace.matchCount', {
          current: safeActiveIndex + 1,
          total: matches.length,
        });

  return (
    <div
      className="find-replace-bar closure-acrylic"
      role="search"
      aria-label={t('writing.findReplace.findPlaceholder')}
    >
      <Tooltip label={t('writing.findReplace.toggleReplace')}>
        <Button
          size="small"
          appearance="subtle"
          icon={
            <FluentIcon
              name="chevronRight"
              className={`editor-collapse-chevron-right${expanded ? ' is-open' : ''}`}
            />
          }
          aria-label={t('writing.findReplace.toggleReplace')}
          aria-expanded={expanded}
          aria-controls={expanded ? replaceRowId : undefined}
          data-testid="find-replace-toggle-expand"
          onClick={() => setExpanded((prev) => !prev)}
        />
      </Tooltip>

      <div className="find-replace-rows">
        {/* Find row */}
        <div className="find-replace-row">
          <Input
            ref={queryRef}
            size="small"
            className="find-replace-fluent-input"
            placeholder={t('writing.findReplace.findPlaceholder')}
            aria-label={t('writing.findReplace.findPlaceholder')}
            value={query}
            onChange={(_, data) => setQuery(data.value)}
            onKeyDown={handleKey}
          />
          <span className="find-replace-count" aria-live="polite">
            {matchCountText}
          </span>
          <Tooltip label={t('writing.findReplace.caseSensitive')}>
            <ToggleButton
              size="small"
              appearance="subtle"
              className="find-replace-case-btn"
              checked={caseSensitive}
              aria-label={t('writing.findReplace.caseSensitive')}
              onClick={() => setCaseSensitive((v) => !v)}
            >
              Aa
            </ToggleButton>
          </Tooltip>
          <Tooltip label={t('writing.findReplace.previous')}>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="chevronUp" />}
              onClick={goPrev}
              aria-label={t('writing.findReplace.previous')}
            />
          </Tooltip>
          <Tooltip label={t('writing.findReplace.next')}>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="chevronDown" />}
              onClick={goNext}
              aria-label={t('writing.findReplace.next')}
            />
          </Tooltip>
          <Tooltip label={t('writing.findReplace.close')}>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              onClick={onClose}
              aria-label={t('writing.findReplace.close')}
            />
          </Tooltip>
        </div>

        {/* Replace row */}
        <CollapseMotion visible={expanded}>
          <div id={replaceRowId} className="editor-collapse-motion">
            <div className="find-replace-row find-replace-row--replace">
              <Input
                size="small"
                className="find-replace-fluent-input"
                placeholder={t('writing.findReplace.replacePlaceholder')}
                aria-label={t('writing.findReplace.replacePlaceholder')}
                value={replacement}
                onChange={(_, data) => setReplacement(data.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    doReplaceOne();
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    onClose();
                  }
                }}
              />
              <Button
                size="small"
                appearance="subtle"
                onClick={doReplaceOne}
                disabled={matches.length === 0}
              >
                {t('writing.findReplace.replace')}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                onClick={doReplaceAll}
                disabled={matches.length === 0}
              >
                {t('writing.findReplace.replaceAll')}
              </Button>
            </div>
          </div>
        </CollapseMotion>
      </div>
    </div>
  );
}
