import { useMemo } from 'react';
import {
  Button,
  FluentIcon,
  Select,
  Slider,
  Tab,
  TabList,
  ToggleButton,
  Tooltip,
} from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { AtlasHorizonViewMode } from '../../shared/store/panelsSlice';
import type { SpatialEventTick } from './editorModel';
import type { AtlasLocale } from './messages';

export interface TemporalChapterTick {
  ordinal: number;
  chapterId: string;
  title: string;
  volumeIndex: number;
  volumeTitle?: string;
  displayNumber?: string;
}

export interface TemporalVolumeBand {
  volumeIndex: number;
  title: string;
  startOrdinal: number;
  endOrdinal: number;
}

export interface TemporalCharacterOption {
  id: string;
  name: string;
}

const RAW_CHAPTER_STEM_RE = /^(?:ch|chap|chapter|ep|episode)[-_ ]?\d+(?:\.[a-z0-9]+)?$/i;

function resolveFriendlyChapterTitle(
  title: string | undefined,
  chapterId: string,
): string | undefined {
  const trimmed = title?.trim();
  if (!trimmed) return undefined;
  if (RAW_CHAPTER_STEM_RE.test(trimmed)) return undefined;
  if (trimmed.toLowerCase() === chapterId.trim().toLowerCase() && /^[a-z0-9_.-]+$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function resolveFriendlyChapterNumber(chapter: TemporalChapterTick): string {
  const raw = chapter.displayNumber?.trim();
  if (!raw || RAW_CHAPTER_STEM_RE.test(raw)) {
    return String(chapter.ordinal);
  }
  return raw;
}

export interface AtlasTemporalBarProps {
  mode: 'baseline' | 'playback';
  onModeChange: (mode: 'baseline' | 'playback') => void;
  chapters: readonly TemporalChapterTick[];
  volumes: readonly TemporalVolumeBand[];
  eventTicks: readonly SpatialEventTick[];
  asOfChapterOrdinal: number | undefined;
  onAsOfChapterChange: (ordinal: number) => void;
  horizonMode: AtlasHorizonViewMode;
  onHorizonModeChange: (mode: AtlasHorizonViewMode) => void;
  viewpointId: string | undefined;
  onViewpointChange: (characterId: string | undefined) => void;
  characters: readonly TemporalCharacterOption[];
  showLockedOutline: boolean;
  onShowLockedOutlineChange: (value: boolean) => void;
  onOpenQualifiedAudit?: () => void;
  locale?: AtlasLocale;
  disabled?: boolean;
}

export function AtlasTemporalBar({
  mode,
  onModeChange,
  chapters,
  volumes,
  eventTicks,
  asOfChapterOrdinal,
  onAsOfChapterChange,
  horizonMode,
  onHorizonModeChange,
  viewpointId,
  onViewpointChange,
  characters,
  showLockedOutline,
  onShowLockedOutlineChange,
  onOpenQualifiedAudit,
  locale,
  disabled = false,
}: AtlasTemporalBarProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale ?? resolvedLocale);

  const sortedChapters = useMemo(
    () => [...chapters].sort((a, b) => a.ordinal - b.ordinal),
    [chapters],
  );
  const minOrdinal = sortedChapters[0]?.ordinal ?? 1;
  const maxOrdinal = sortedChapters[sortedChapters.length - 1]?.ordinal ?? minOrdinal;
  const currentOrdinal =
    asOfChapterOrdinal !== undefined
      ? Math.max(minOrdinal, Math.min(maxOrdinal, asOfChapterOrdinal))
      : maxOrdinal;

  const activeChapter = useMemo(() => {
    if (sortedChapters.length === 0) return undefined;
    return (
      sortedChapters.find((c) => c.ordinal === currentOrdinal) ??
      sortedChapters.reduce((best, cur) =>
        Math.abs(cur.ordinal - currentOrdinal) < Math.abs(best.ordinal - currentOrdinal)
          ? cur
          : best,
      )
    );
  }, [sortedChapters, currentOrdinal]);

  const activeIndex = activeChapter
    ? sortedChapters.findIndex((c) => c.ordinal === activeChapter.ordinal)
    : -1;

  const selectOrdinal = (ordinal: number) => {
    onModeChange('playback');
    onAsOfChapterChange(ordinal);
  };

  const stepChapter = (delta: -1 | 1) => {
    if (sortedChapters.length === 0) return;
    const baseIdx = activeIndex >= 0 ? activeIndex : sortedChapters.length - 1;
    const nextIdx = Math.max(0, Math.min(sortedChapters.length - 1, baseIdx + delta));
    const target = sortedChapters[nextIdx];
    if (target) selectOrdinal(target.ordinal);
  };

  const formatChapterMoment = (chapter: TemporalChapterTick): string => {
    const vol = chapter.volumeIndex + 1;
    const chLabel = resolveFriendlyChapterNumber(chapter);
    const cleanTitle = resolveFriendlyChapterTitle(chapter.title, chapter.chapterId);
    return cleanTitle
      ? t('atlas.temporal.volumeChapterTitled', {
          volume: vol,
          chapter: chLabel,
          title: cleanTitle,
        })
      : t('atlas.temporal.volumeChapterLabel', { volume: vol, chapter: chLabel });
  };

  const momentSummary = useMemo(() => {
    if (mode === 'baseline') return t('atlas.temporal.bookBaseline');
    if (!activeChapter) return t('atlas.temporal.bookBaseline');
    return formatChapterMoment(activeChapter);
  }, [mode, activeChapter, t]);

  const span = Math.max(1, maxOrdinal - minOrdinal);

  const visibleEventTicks = useMemo(
    () => eventTicks.filter((tick) => tick.ordinal >= minOrdinal && tick.ordinal <= maxOrdinal),
    [eventTicks, minOrdinal, maxOrdinal],
  );

  return (
    <section
      className="atlas-temporal-bar"
      aria-label={t('atlas.temporal.barLabel')}
      data-temporal-mode={mode}
      data-horizon-mode={horizonMode}
    >
      <div className="atlas-temporal-bar__mode">
        <TabList
          size="small"
          selectedValue={mode}
          onTabSelect={(_, data) => {
            const next = data.value as 'baseline' | 'playback';
            onModeChange(next);
            if (
              next === 'playback' &&
              asOfChapterOrdinal === undefined &&
              sortedChapters.length > 0
            ) {
              onAsOfChapterChange(maxOrdinal);
            }
          }}
          aria-label={t('atlas.temporal.barLabel')}
        >
          <Tab value="baseline" icon={<FluentIcon name="edit" />} disabled={disabled}>
            {t('atlas.sandbox.designBaseline')}
          </Tab>
          <Tab value="playback" icon={<FluentIcon name="play" />} disabled={disabled}>
            {t('atlas.sandbox.storyPlayback')}
          </Tab>
        </TabList>
      </div>

      <div className="atlas-temporal-bar__timeline">
        {sortedChapters.length > 0 ? (
          <>
            <div className="atlas-temporal-bar__stepper">
              <Button
                size="small"
                appearance="subtle"
                className="atlas-step-btn"
                icon={<FluentIcon name="chevronLeft" />}
                aria-label={t('atlas.temporal.previousChapter')}
                disabled={disabled || (mode === 'playback' && activeIndex <= 0)}
                onClick={() => stepChapter(-1)}
              />
              <Button
                size="small"
                appearance="subtle"
                className="atlas-step-btn"
                icon={<FluentIcon name="chevronRight" />}
                aria-label={t('atlas.temporal.nextChapter')}
                disabled={
                  disabled || (mode === 'playback' && activeIndex >= sortedChapters.length - 1)
                }
                onClick={() => stepChapter(1)}
              />
            </div>

            <div className="atlas-temporal-bar__track-col">
              <div className="atlas-temporal-bar__track-head">
                <span className="atlas-temporal-bar__moment" title={momentSummary}>
                  {momentSummary}
                </span>
                <Select
                  size="small"
                  className="atlas-temporal-bar__chapter-select"
                  aria-label={t('atlas.temporal.currentMoment')}
                  value={mode === 'baseline' ? '__baseline__' : String(currentOrdinal)}
                  disabled={disabled}
                  onChange={(_, data) => {
                    if (data.value === '__baseline__') {
                      onModeChange('baseline');
                      return;
                    }
                    const parsed = Number(data.value);
                    if (Number.isFinite(parsed)) selectOrdinal(parsed);
                  }}
                >
                  <option value="__baseline__">{t('atlas.temporal.bookBaseline')}</option>
                  {sortedChapters.map((ch) => (
                    <option key={ch.chapterId} value={String(ch.ordinal)}>
                      {formatChapterMoment(ch)}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="atlas-temporal-bar__slider-wrap">
                <Slider
                  size="small"
                  className="atlas-temporal-bar__slider"
                  aria-label={t('atlas.temporal.readThroughChapter')}
                  aria-valuetext={momentSummary}
                  min={minOrdinal}
                  max={maxOrdinal}
                  step={1}
                  value={currentOrdinal}
                  disabled={disabled || minOrdinal === maxOrdinal}
                  onChange={(_, data) => selectOrdinal(data.value)}
                />
                {volumes.length > 0 && (
                  <div
                    className="atlas-volume-ribbon"
                    role="group"
                    aria-label={t('atlas.temporal.volumeRibbonAria')}
                  >
                    {volumes.map((vol) => {
                      const weight = Math.max(1, vol.endOrdinal - vol.startOrdinal + 1);
                      const colorIdx = vol.volumeIndex % 6;
                      return (
                        <Button
                          key={`${vol.volumeIndex}:${vol.startOrdinal}`}
                          appearance="transparent"
                          className={`atlas-volume-seg atlas-volume-seg--${colorIdx}`}
                          style={{ flexGrow: weight }}
                          title={vol.title}
                          aria-label={vol.title}
                          onClick={() => selectOrdinal(vol.startOrdinal)}
                        />
                      );
                    })}
                  </div>
                )}
                {visibleEventTicks.length > 0 && (
                  <div className="atlas-event-ticks">
                    {visibleEventTicks.map((tick) => {
                      const pct =
                        sortedChapters.length <= 1
                          ? 50
                          : ((tick.ordinal - minOrdinal) / span) * 100;
                      const hint = tick.summary
                        ? t('atlas.temporal.chapterTickHint', {
                            chapter: tick.ordinal,
                            summary: tick.summary,
                          })
                        : t('atlas.temporal.eventMarkerTitle');
                      return (
                        <Tooltip key={tick.ordinal} label={hint}>
                          <button
                            type="button"
                            className="atlas-event-tick"
                            style={{ left: `${pct}%` }}
                            aria-label={hint}
                            onClick={() => selectOrdinal(tick.ordinal)}
                          />
                        </Tooltip>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </>
        ) : (
          <span className="atlas-temporal-bar__empty">{t('atlas.temporal.noTimedChapters')}</span>
        )}
      </div>

      <div className="atlas-temporal-bar__horizon">
        <SegmentedControl<AtlasHorizonViewMode>
          variant="compact"
          className="atlas-fog-switcher"
          aria-label={t('atlas.fog.label')}
          disabled={disabled}
          value={horizonMode}
          onChange={(next) => {
            onHorizonModeChange(next);
            if (next === 'character' && !viewpointId && characters.length > 0) {
              onViewpointChange(characters[0]!.id);
            }
          }}
          options={[
            {
              value: 'author',
              label: t('atlas.fog.authorShort'),
              icon: <FluentIcon name="eye" />,
            },
            {
              value: 'reader',
              label: t('atlas.fog.readerShort'),
              icon: <FluentIcon name="book" />,
            },
            {
              value: 'character',
              label: t('atlas.fog.characterView'),
              icon: <FluentIcon name="people" />,
            },
          ]}
        />

        {horizonMode === 'character' && (
          <Select
            size="small"
            className="atlas-fog-character-select"
            aria-label={t('atlas.fog.chooseCharacter')}
            value={viewpointId ?? ''}
            disabled={disabled}
            onChange={(_, data) => onViewpointChange(data.value || undefined)}
          >
            <option value="">{t('atlas.fog.chooseCharacter')}</option>
            {characters.map((ch) => (
              <option key={ch.id} value={ch.id}>
                {t('atlas.fog.characterKnows', { name: ch.name })}
              </option>
            ))}
          </Select>
        )}

        {horizonMode !== 'author' && (
          <ToggleButton
            size="small"
            appearance={showLockedOutline ? 'secondary' : 'subtle'}
            checked={showLockedOutline}
            disabled={disabled}
            onClick={() => onShowLockedOutlineChange(!showLockedOutline)}
          >
            {t('atlas.fog.showLockedOutline')}
          </ToggleButton>
        )}

        {onOpenQualifiedAudit && (
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="shield" />}
            disabled={disabled}
            onClick={onOpenQualifiedAudit}
          >
            {t('atlas.temporal.qualifiedAudit')}
          </Button>
        )}
      </div>
    </section>
  );
}
