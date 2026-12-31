import { useMemo } from 'react';
import { Button, FluentIcon, Tooltip } from '../../../shared/components/fluent';
import type { ExtendedNovelChapterMeta } from './referenceDrawerProjections';
import './directorReferenceCards.css';

interface PacingPointLike {
  refId: string;
  intensity?: number;
  informationDensity?: number;
  actionLevel?: number;
  recoveryLevel?: number;
  note?: string;
}

interface EmotionPointLike {
  refId: string;
  sceneMood?: string;
  note?: string;
}

interface PacingBarItem {
  chapterId: string;
  title: string;
  tickLabel: string;
  isCurrent: boolean;
  wordCount: number;
  intensity: number | null;
  sceneMood?: string;
  note?: string;
  heightPct: number;
}

export interface EightChapterPacingChartProps {
  chapters: readonly ExtendedNovelChapterMeta[];
  activeChapterId: string | null | undefined;
  emotionCurve?: unknown;
  pacingCurve?: unknown;
  onSelectChapter?: (chapterId: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const MAX_BAR_COUNT = 8;

function extractPoints<T extends { refId: string }>(raw: unknown): T[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const points = (raw as { points?: unknown }).points;
  if (!Array.isArray(points)) return [];
  const out: T[] = [];
  for (const item of points) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.refId !== 'string' || !rec.refId.trim()) continue;
    out.push(rec as unknown as T);
  }
  return out;
}

function findMatchingPoint<T extends { refId: string }>(
  points: readonly T[],
  chapter: ExtendedNovelChapterMeta,
): T | undefined {
  const candidates = new Set<string>([chapter.id]);
  if (chapter.episodeId) candidates.add(chapter.episodeId);
  if (chapter.displayNumber) candidates.add(chapter.displayNumber);
  if (Array.isArray(chapter.episodeRefs)) {
    for (const ref of chapter.episodeRefs) {
      if (ref) candidates.add(ref);
    }
  }
  return points.find((pt) => candidates.has(pt.refId));
}

function formatTickLabel(chapter: ExtendedNovelChapterMeta, index: number): string {
  const raw = chapter.displayNumber?.trim();
  if (raw && /^\d+$/.test(raw)) {
    return raw.padStart(2, '0');
  }
  if (raw && raw.length <= 4) {
    return raw;
  }
  const ordinal = Number.isFinite(chapter.sortOrder) ? chapter.sortOrder + 1 : index + 1;
  return String(Math.max(1, ordinal)).padStart(2, '0');
}

function resolveWordCount(chapter: ExtendedNovelChapterMeta): number {
  if (!Array.isArray(chapter.sections)) return 0;
  let total = 0;
  for (const sec of chapter.sections) {
    if (typeof sec?.wordCount === 'number' && Number.isFinite(sec.wordCount) && sec.wordCount > 0) {
      total += sec.wordCount;
    }
  }
  return Math.round(total);
}

function selectWindow(
  chapters: readonly ExtendedNovelChapterMeta[],
  activeChapterId: string | null | undefined,
): ExtendedNovelChapterMeta[] {
  if (chapters.length <= MAX_BAR_COUNT) return [...chapters];
  const activeIdx = activeChapterId ? chapters.findIndex((c) => c.id === activeChapterId) : -1;
  if (activeIdx < 0) {
    return chapters.slice(Math.max(0, chapters.length - MAX_BAR_COUNT));
  }
  const end = Math.min(chapters.length, Math.max(MAX_BAR_COUNT, activeIdx + 2));
  const start = Math.max(0, end - MAX_BAR_COUNT);
  return chapters.slice(start, end);
}

export function EightChapterPacingChart({
  chapters,
  activeChapterId,
  emotionCurve,
  pacingCurve,
  onSelectChapter,
  t,
}: EightChapterPacingChartProps) {
  const bars = useMemo<PacingBarItem[]>(() => {
    if (chapters.length === 0) return [];
    const sorted = [...chapters].sort((a, b) => a.sortOrder - b.sortOrder);
    const windowChapters = selectWindow(sorted, activeChapterId);
    const pacingPoints = extractPoints<PacingPointLike>(pacingCurve);
    const emotionPoints = extractPoints<EmotionPointLike>(emotionCurve);

    const rawItems = windowChapters.map((ch, idx) => {
      const pacingPt = findMatchingPoint(pacingPoints, ch);
      const emotionPt = findMatchingPoint(emotionPoints, ch);
      const intensity =
        typeof pacingPt?.intensity === 'number' && Number.isFinite(pacingPt.intensity)
          ? Math.max(0, Math.min(10, pacingPt.intensity))
          : null;
      const wordCount = resolveWordCount(ch);
      return {
        chapterId: ch.id,
        title: ch.title || formatTickLabel(ch, idx),
        tickLabel: formatTickLabel(ch, idx),
        isCurrent: Boolean(activeChapterId && ch.id === activeChapterId),
        wordCount,
        intensity,
        ...(emotionPt?.sceneMood ? { sceneMood: emotionPt.sceneMood } : {}),
        ...(pacingPt?.note || emotionPt?.note ? { note: pacingPt?.note || emotionPt?.note } : {}),
      };
    });

    const maxWords = rawItems.reduce((max, item) => Math.max(max, item.wordCount), 0);
    return rawItems.map((item) => {
      let ratio = 0.22;
      if (item.intensity !== null) {
        ratio = Math.max(0.12, item.intensity / 10);
      } else if (maxWords > 0 && item.wordCount > 0) {
        ratio = Math.max(0.14, item.wordCount / maxWords);
      }
      return { ...item, heightPct: Math.round(ratio * 100) };
    });
  }, [chapters, activeChapterId, emotionCurve, pacingCurve]);

  const currentBar = bars.find((b) => b.isCurrent) ?? null;

  return (
    <section
      className="director-ref-card"
      data-testid="director-pacing-chart"
      aria-label={t('writingPage.directorRef.pacingTitle')}
    >
      <header className="director-ref-card__head">
        <FluentIcon name="dataUsage" width={14} height={14} />
        <h4 className="director-ref-card__title">{t('writingPage.directorRef.pacingTitle')}</h4>
        {currentBar?.intensity !== null && currentBar?.intensity !== undefined && (
          <span className="director-ref-card__meta">
            {t('writingPage.directorRef.pacingIntensityShort', {
              value: currentBar.intensity,
            })}
          </span>
        )}
      </header>

      {bars.length === 0 ? (
        <p className="director-ref-empty" data-testid="director-pacing-empty">
          {t('writingPage.directorRef.pacingEmpty')}
        </p>
      ) : (
        <>
          <div className="director-ref-pacing__bars" role="list">
            {bars.map((bar) => {
              const summaryParts = [
                bar.title,
                bar.wordCount > 0
                  ? t('writingPage.directorRef.pacingWords', { count: bar.wordCount })
                  : '',
                bar.intensity !== null
                  ? t('writingPage.directorRef.pacingIntensityShort', { value: bar.intensity })
                  : '',
                bar.sceneMood ?? '',
              ].filter(Boolean);
              const tipText = summaryParts.join(' · ');

              return (
                <div key={bar.chapterId} role="listitem">
                  <Tooltip label={tipText} placement="top">
                    <Button
                      appearance="transparent"
                      size="small"
                      className="director-ref-pacing__bar-btn"
                      data-testid={`pacing-bar-${bar.chapterId}`}
                      data-current={bar.isCurrent ? 'true' : 'false'}
                      aria-current={bar.isCurrent ? 'true' : undefined}
                      aria-label={tipText}
                      onClick={() => onSelectChapter?.(bar.chapterId)}
                    >
                      <span className="director-ref-pacing__track" aria-hidden="true">
                        <span
                          className={`director-ref-pacing__fill${bar.isCurrent ? ' is-current' : ''}`}
                          style={{ height: `${bar.heightPct}%` }}
                        />
                      </span>
                      <span
                        className={`director-ref-pacing__label${bar.isCurrent ? ' is-current' : ''}`}
                      >
                        {bar.tickLabel}
                      </span>
                    </Button>
                  </Tooltip>
                </div>
              );
            })}
          </div>

          {currentBar && (currentBar.sceneMood || currentBar.wordCount > 0) && (
            <p className="director-ref-card__meta" data-testid="director-pacing-current-meta">
              {[
                currentBar.sceneMood
                  ? t('writingPage.directorRef.pacingMoodLine', { mood: currentBar.sceneMood })
                  : '',
                currentBar.wordCount > 0
                  ? t('writingPage.directorRef.pacingWords', { count: currentBar.wordCount })
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </>
      )}
    </section>
  );
}
