import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { FluentIcon } from '../../../shared/components/fluent';
import { AnimatedMetric, SpringCollapse } from '../../../shared/components/motion';
import { countMarkup, type TextStats } from '../../../shared/utils/wordCount';
import {
  computeDocumentStatsAsync,
  WORKER_OFFLOAD_MIN_CHARS,
} from '../../../workers/documentWorkerClient';
import { useAppStore } from '../../../shared/store/appStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import './editor-overhaul.css';

export const EDITOR_STATUS_METRIC_DEBOUNCE_MS = 600;

const WORDS_TOKEN = '__CLOSURE_WORDS_METRIC__';

function renderAnimatedWordsTemplate(template: string, value: number, locale: string): ReactNode {
  const parts = template.split(WORDS_TOKEN);
  if (parts.length !== 2) return template;
  return (
    <>
      {parts[0]}
      <AnimatedMetric
        value={value}
        locales={locale}
        format={{ useGrouping: false }}
        data-testid="editor-status-words-metric"
      />
      {parts[1]}
    </>
  );
}

type Props = { content: string; fileType: string; scopeKey?: string };

export function EditorStatusBar({ content, fileType, scopeKey }: Props) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const showWordCount = useAppStore((s) => s.showWordCount);
  const wordCountGoal = useAppStore((s) => s.wordCountGoal);
  const { t } = useI18n(resolvedLocale);
  const isLargeForWorker = content.length >= WORKER_OFFLOAD_MIN_CHARS;
  const [stats, setStats] = useState<TextStats>(() =>
    countMarkup(isLargeForWorker ? content.slice(0, 4096) : content),
  );
  const statsScopeRef = useRef(scopeKey);
  useEffect(() => {
    const scopeChanged = statsScopeRef.current !== scopeKey;
    statsScopeRef.current = scopeKey;
    if (!isLargeForWorker) {
      if (scopeChanged) {
        setStats(countMarkup(content));
        return;
      }
      let raf: number | null = null;
      const timer = setTimeout(() => {
        if (typeof requestAnimationFrame === 'function') {
          raf = requestAnimationFrame(() => setStats(countMarkup(content)));
        } else {
          setStats(countMarkup(content));
        }
      }, 160);
      return () => {
        clearTimeout(timer);
        if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      };
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void computeDocumentStatsAsync(content).then((res) => {
        if (!cancelled) {
          setStats({
            chars: res.totalChars,
            words: res.words,
            totalChars: res.totalChars,
            cjkChars: res.cjkChars,
            lines: res.lines,
            paragraphs: res.paragraphs,
          });
        }
      });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [content, isLargeForWorker, scopeKey]);
  const readingMin = Math.max(1, Math.ceil(stats.words / 250));
  const goalPct =
    wordCountGoal > 0 ? Math.min(100, Math.round((stats.words / wordCountGoal) * 100)) : 0;

  const [settledMetrics, setSettledMetrics] = useState(() => ({
    words: stats.words,
    goalPct,
  }));
  const prevScopeKeyRef = useRef(scopeKey);
  const prevGoalRef = useRef(wordCountGoal);

  useEffect(() => {
    const scopeChanged = prevScopeKeyRef.current !== scopeKey;
    const goalChanged = prevGoalRef.current !== wordCountGoal;
    prevScopeKeyRef.current = scopeKey;
    prevGoalRef.current = wordCountGoal;

    if (scopeChanged || goalChanged) {
      setSettledMetrics({ words: stats.words, goalPct });
      return;
    }

    const timer = setTimeout(() => {
      setSettledMetrics({ words: stats.words, goalPct });
    }, EDITOR_STATUS_METRIC_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [stats.words, goalPct, scopeKey, wordCountGoal]);

  return (
    <div className="editor-status-bar">
      <span className="editor-status-type">{fileType}</span>
      {showWordCount && (
        <div className="editor-status-right">
          <button
            type="button"
            className="editor-status-word-btn"
            aria-expanded={expanded}
            aria-controls={expanded ? detailId : undefined}
            aria-label={t('writing.editorStatus.toggleDetails')}
            onClick={() => setExpanded(!expanded)}
          >
            {wordCountGoal > 0 ? (
              <>
                {renderAnimatedWordsTemplate(
                  t('writing.editorStatus.wordsWithGoal', {
                    chars: WORDS_TOKEN,
                    goal: wordCountGoal,
                  }),
                  settledMetrics.words,
                  resolvedLocale,
                )}
                <span className="editor-status-goal-pct">
                  <AnimatedMetric
                    value={settledMetrics.goalPct}
                    locales={resolvedLocale}
                    format={{ useGrouping: false }}
                    suffix="%"
                    data-testid="editor-status-goal-pct-metric"
                  />
                </span>
              </>
            ) : (
              renderAnimatedWordsTemplate(
                t('writing.editorStatus.words', { chars: WORDS_TOKEN }),
                settledMetrics.words,
                resolvedLocale,
              )
            )}
            <FluentIcon
              name="chevronDown"
              className={`editor-collapse-chevron-down${expanded ? ' is-open' : ''}`}
            />
          </button>
          <SpringCollapse open={expanded} id={detailId} className="editor-collapse-motion">
            <div className="editor-status-detail">
              <span>{t('writing.editorStatus.totalChars', { totalChars: stats.totalChars })}</span>
              <span>{t('writing.editorStatus.lines', { lines: stats.lines })}</span>
              <span>{t('writing.editorStatus.paragraphs', { paragraphs: stats.paragraphs })}</span>
              <span>{t('writing.editorStatus.readingTime', { min: readingMin })}</span>
            </div>
          </SpringCollapse>
        </div>
      )}
    </div>
  );
}
