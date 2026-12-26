import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { AutoGrowTextarea } from '../outline/AutoGrowTextarea';

const COLLAPSED_LINE_COUNT = 6;
const DEFAULT_LINE_HEIGHT_PX = 23.1;
const DEFAULT_VERTICAL_CHROME_PX = 16;
const OVERFLOW_TOLERANCE_PX = 4;
const JSDOM_CHAR_OVERFLOW_THRESHOLD = 220;

export interface OverviewSynopsisFieldProps {
  value: string;
  projectKey: string | null | undefined;
  ariaLabel: string;
  placeholder: string;
  expandLabel: string;
  collapseLabel: string;
  onChange: (nextValue: string) => void;
}

function estimateCollapsedHeightPx(el: HTMLTextAreaElement): number {
  if (typeof window === 'undefined') {
    return COLLAPSED_LINE_COUNT * DEFAULT_LINE_HEIGHT_PX + DEFAULT_VERTICAL_CHROME_PX;
  }
  const computed = window.getComputedStyle(el);
  const parsedLineHeight = parseFloat(computed.lineHeight);
  const parsedFontSize = parseFloat(computed.fontSize) || 14;
  const lineHeight =
    Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
      ? parsedLineHeight
      : parsedFontSize * 1.65;
  const paddingY =
    (parseFloat(computed.paddingTop) || 0) + (parseFloat(computed.paddingBottom) || 0);
  const borderY =
    (parseFloat(computed.borderTopWidth) || 0) + (parseFloat(computed.borderBottomWidth) || 0);
  return COLLAPSED_LINE_COUNT * lineHeight + (paddingY + borderY || DEFAULT_VERTICAL_CHROME_PX);
}

function heuristicOverflow(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.length > JSDOM_CHAR_OVERFLOW_THRESHOLD) return true;
  return trimmed.split(/\r?\n/).length > COLLAPSED_LINE_COUNT;
}

export function OverviewSynopsisField({
  value,
  projectKey,
  ariaLabel,
  placeholder,
  expandLabel,
  collapseLabel,
  onChange,
}: OverviewSynopsisFieldProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [focused, setFocused] = useState(false);
  const [overflowing, setOverflowing] = useState(() => heuristicOverflow(value));

  useEffect(() => {
    setExpanded(false);
    setFocused(false);
  }, [projectKey]);

  const measureOverflow = useCallback(() => {
    const el = textareaRef.current;
    if (!el || el.scrollHeight <= 0) {
      setOverflowing(heuristicOverflow(value));
      return;
    }
    const collapsedLimit = estimateCollapsedHeightPx(el);
    setOverflowing(el.scrollHeight > collapsedLimit + OVERFLOW_TOLERANCE_PX);
  }, [value]);

  useLayoutEffect(() => {
    measureOverflow();
  }, [measureOverflow]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      measureOverflow();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [measureOverflow]);

  const isCollapsed = overflowing && !expanded && !focused;
  const showToggle = overflowing && !focused;

  return (
    <div
      className="overview-synopsis-field"
      data-testid="overview-synopsis-field"
      data-collapsed={isCollapsed ? 'true' : 'false'}
    >
      <div
        className={`overview-synopsis-wrap${
          isCollapsed ? ' overview-synopsis-wrap--collapsed' : ' overview-synopsis-wrap--expanded'
        }`}
      >
        <AutoGrowTextarea
          ref={textareaRef}
          className="overview-synopsis-input"
          textareaClassName="overview-synopsis-text"
          aria-label={ariaLabel}
          placeholder={placeholder}
          value={value}
          rows={3}
          textarea={{
            onFocus: () => setFocused(true),
            onBlur: () => setFocused(false),
          }}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
      {showToggle ? (
        <div className="overview-synopsis-toggle-row">
          <Button
            appearance="subtle"
            size="small"
            className="overview-synopsis-toggle"
            data-testid="overview-synopsis-toggle-btn"
            aria-expanded={expanded}
            icon={<FluentIcon name={expanded ? 'chevronUp' : 'chevronDown'} />}
            iconPosition="after"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? collapseLabel : expandLabel}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export interface OverviewLoglineFieldProps {
  value: string;
  ariaLabel: string;
  placeholder: string;
  onChange: (nextValue: string) => void;
}

export function OverviewLoglineField({
  value,
  ariaLabel,
  placeholder,
  onChange,
}: OverviewLoglineFieldProps) {
  return (
    <div className="overview-hero-field">
      <span className="overview-hero-field-label" aria-hidden="true">
        {placeholder}
      </span>
      <AutoGrowTextarea
        className="overview-logline-input"
        textareaClassName="overview-logline-text"
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        rows={1}
        textarea={{
          onKeyDown: (e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              e.currentTarget.blur();
            }
          },
        }}
        onChange={(e) => onChange(e.target.value.replace(/[\r\n]+/g, ' '))}
      />
    </div>
  );
}
