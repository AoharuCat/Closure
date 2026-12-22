import { useMemo } from 'react';
import {
  DECON_HEAD_MAX_CHAPTERS,
  type DeconGranularity,
  type DeconSampleStrategy,
  type DeconScopeConfig,
  type DeconScopeMode,
} from '@closure/shared-contracts';
import { Button, Input, Select } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { FieldError } from '../../shared/components/feedback';
import { SegmentedControl } from '../../shared/components/SegmentedControl';

export interface DeconScopeSelectorProps {
  chapterCount: number;
  charCount: number;
  scope: DeconScopeConfig;
  onScopeChange: (next: DeconScopeConfig) => void;
  concurrency: number;
  onConcurrencyChange: (next: number) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const HEAD_PRESETS = [
  { count: 3, key: 'decon.scope.presetGolden3' },
  { count: 12, key: 'decon.scope.presetOpening12' },
  { count: 50, key: 'decon.scope.presetFirst50' },
] as const;

const CONCURRENCY_OPTIONS = [
  { value: '1', labelKey: 'decon.concurrency.serial' },
  { value: '3', labelKey: 'decon.concurrency.balanced' },
  { value: '5', labelKey: 'decon.concurrency.fast' },
] as const;

const GRANULARITY_OPTIONS: ReadonlyArray<{ value: DeconGranularity; labelKey: string }> = [
  { value: 'auto', labelKey: 'decon.granularity.auto' },
  { value: 'chapter', labelKey: 'decon.granularity.chapter' },
  { value: 'batched', labelKey: 'decon.granularity.batched' },
];

export function estimateDeconScopeHit(
  scope: DeconScopeConfig,
  chapterCount: number,
  charCount: number,
): { chapters: number; chars: number; errorKey: string | null } {
  if (chapterCount <= 0) return { chapters: 0, chars: 0, errorKey: null };
  let hit = chapterCount;
  let errorKey: string | null = null;
  if (scope.mode === 'head') {
    hit = Math.min(chapterCount, Math.max(1, scope.count));
  } else if (scope.mode === 'range') {
    if (
      scope.fromChapter < 0 ||
      scope.toChapter >= chapterCount ||
      scope.toChapter < scope.fromChapter
    ) {
      errorKey = 'decon.scope.rangeError';
      hit = 0;
    } else {
      hit = scope.toChapter - scope.fromChapter + 1;
    }
  } else if (scope.mode === 'sample') {
    hit = Math.min(chapterCount, Math.max(1, scope.targetChapters));
  }
  const chars = hit > 0 ? Math.round((charCount * hit) / chapterCount) : 0;
  return { chapters: hit, chars, errorKey };
}

export function DeconScopeSelector({
  chapterCount,
  charCount,
  scope,
  onScopeChange,
  concurrency,
  onConcurrencyChange,
  t,
}: DeconScopeSelectorProps) {
  const maxChapters = Math.max(1, chapterCount);
  const estimate = useMemo(
    () => estimateDeconScopeHit(scope, chapterCount, charCount),
    [scope, chapterCount, charCount],
  );

  const granularityPatch =
    scope.granularity !== undefined ? { granularity: scope.granularity } : {};

  const handleModeChange = (mode: DeconScopeMode) => {
    if (mode === scope.mode) return;
    if (mode === 'full') onScopeChange({ mode: 'full', ...granularityPatch });
    else if (mode === 'head')
      onScopeChange({ mode: 'head', count: Math.min(12, maxChapters), ...granularityPatch });
    else if (mode === 'range')
      onScopeChange({
        mode: 'range',
        fromChapter: 0,
        toChapter: Math.min(29, maxChapters - 1),
        ...granularityPatch,
      });
    else
      onScopeChange({
        mode: 'sample',
        targetChapters: Math.min(24, maxChapters),
        strategy: 'uniform_arc',
        selectedChapterIndexes: [],
        ...granularityPatch,
      });
  };

  const handleGranularityChange = (granularity: DeconGranularity) => {
    onScopeChange({ ...scope, granularity });
  };

  const clampPositive = (raw: string, fallback: number, max: number) => {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(1, parsed));
  };

  const formatRangeInput = (raw: string, isStart: boolean) => {
    if (scope.mode !== 'range') return;
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(parsed)) return;
    const zeroBased = parsed - 1;
    onScopeChange({
      mode: 'range',
      fromChapter: isStart ? zeroBased : scope.fromChapter,
      toChapter: isStart ? scope.toChapter : zeroBased,
      ...granularityPatch,
    });
  };

  return (
    <div className="decon-scope" data-testid="decon-scope-selector">
      <div className="decon-scope-head">
        <span className="materials-form-label">{t('decon.scope.label')}</span>
        {chapterCount > 0 && (
          <span className="decon-scope-summary decon-tabular" data-testid="decon-scope-summary">
            {t('decon.scope.hitSummary', {
              chapters: estimate.chapters.toLocaleString(),
              chars: estimate.chars.toLocaleString(),
            })}
          </span>
        )}
      </div>

      <SegmentedControl<DeconScopeMode>
        size="sm"
        variant="pill"
        aria-label={t('decon.scope.label')}
        value={scope.mode}
        onChange={handleModeChange}
        options={[
          { value: 'full', label: t('decon.scope.modeFull'), testId: 'decon-scope-full' },
          { value: 'range', label: t('decon.scope.modeRange'), testId: 'decon-scope-range' },
          { value: 'head', label: t('decon.scope.modeHead'), testId: 'decon-scope-head' },
          { value: 'sample', label: t('decon.scope.modeSample'), testId: 'decon-scope-sample' },
        ]}
      />

      {scope.mode === 'head' && (
        <div className="decon-scope-controls" data-testid="decon-scope-head-controls">
          <div className="decon-scope-presets">
            {HEAD_PRESETS.map((preset) => {
              const active = scope.count === preset.count;
              return (
                <Button
                  key={preset.count}
                  type="button"
                  size="small"
                  appearance={active ? 'primary' : 'secondary'}
                  aria-pressed={active}
                  data-testid={`decon-scope-preset-${preset.count}`}
                  onClick={() =>
                    onScopeChange({ mode: 'head', count: preset.count, ...granularityPatch })
                  }
                >
                  {t(preset.key)}
                </Button>
              );
            })}
          </div>
          <label className="decon-scope-inline-field">
            <span className="decon-scope-field-label">{t('decon.scope.headCountLabel')}</span>
            <Input
              type="number"
              size="small"
              className="decon-scope-num-input"
              value={String(scope.count)}
              onChange={(_e, data) =>
                onScopeChange({
                  mode: 'head',
                  count: clampPositive(data.value, scope.count, DECON_HEAD_MAX_CHAPTERS),
                  ...granularityPatch,
                })
              }
              input={
                {
                  min: 1,
                  max: DECON_HEAD_MAX_CHAPTERS,
                  'data-testid': 'decon-scope-head-input',
                } as Record<string, string | number>
              }
            />
          </label>
        </div>
      )}

      {scope.mode === 'range' && (
        <div className="decon-scope-controls" data-testid="decon-scope-range-controls">
          <div className="decon-scope-range-row">
            <label className="decon-scope-inline-field">
              <span className="decon-scope-field-label">{t('decon.scope.rangeFrom')}</span>
              <Input
                type="number"
                size="small"
                className="decon-scope-num-input"
                value={String(scope.fromChapter + 1)}
                onChange={(_e, data) => formatRangeInput(data.value, true)}
                input={
                  { min: 1, max: maxChapters, 'data-testid': 'decon-scope-range-from' } as Record<
                    string,
                    string | number
                  >
                }
              />
            </label>
            <span className="decon-scope-range-sep">—</span>
            <label className="decon-scope-inline-field">
              <span className="decon-scope-field-label">{t('decon.scope.rangeTo')}</span>
              <Input
                type="number"
                size="small"
                className="decon-scope-num-input"
                value={String(scope.toChapter + 1)}
                onChange={(_e, data) => formatRangeInput(data.value, false)}
                input={
                  { min: 1, max: maxChapters, 'data-testid': 'decon-scope-range-to' } as Record<
                    string,
                    string | number
                  >
                }
              />
            </label>
          </div>
          {estimate.errorKey && (
            <FieldError data-testid="decon-scope-range-error">
              {t(estimate.errorKey, { max: chapterCount })}
            </FieldError>
          )}
        </div>
      )}

      {scope.mode === 'sample' && (
        <div className="decon-scope-controls" data-testid="decon-scope-sample-controls">
          <label className="decon-scope-inline-field">
            <span className="decon-scope-field-label">{t('decon.scope.sampleTarget')}</span>
            <Input
              type="number"
              size="small"
              className="decon-scope-num-input"
              value={String(scope.targetChapters)}
              onChange={(_e, data) =>
                onScopeChange({
                  mode: 'sample',
                  targetChapters: clampPositive(
                    data.value,
                    scope.targetChapters,
                    DECON_HEAD_MAX_CHAPTERS,
                  ),
                  strategy: scope.strategy,
                  selectedChapterIndexes: [],
                  ...granularityPatch,
                })
              }
              input={{ min: 1, max: DECON_HEAD_MAX_CHAPTERS } as Record<string, string | number>}
            />
          </label>
          <label className="decon-scope-inline-field">
            <span className="decon-scope-field-label">{t('decon.scope.sampleStrategy')}</span>
            <Select
              size="small"
              value={scope.strategy}
              onChange={(e) =>
                onScopeChange({
                  mode: 'sample',
                  targetChapters: scope.targetChapters,
                  strategy: e.target.value as DeconSampleStrategy,
                  selectedChapterIndexes: [],
                  ...granularityPatch,
                })
              }
            >
              <option value="uniform_arc">{t('decon.scope.strategyUniformArc')}</option>
              <option value="opening_mid_climax">
                {t('decon.scope.strategyOpeningMidClimax')}
              </option>
            </Select>
          </label>
        </div>
      )}

      <Collapsible
        defaultOpen={false}
        className="decon-scope-advanced"
        headerClassName="decon-scope-advanced-header"
        bodyClassName="decon-scope-advanced-body"
        header={<span>{t('decon.concurrency.advancedTitle')}</span>}
      >
        <div className="decon-scope-concurrency" data-testid="decon-granularity-section">
          <span className="decon-scope-field-label">{t('decon.granularity.label')}</span>
          <SegmentedControl<DeconGranularity>
            size="sm"
            variant="pill"
            aria-label={t('decon.granularity.label')}
            value={scope.granularity ?? 'auto'}
            onChange={handleGranularityChange}
            options={GRANULARITY_OPTIONS.map((opt) => ({
              value: opt.value,
              label: t(opt.labelKey),
              testId: `decon-granularity-${opt.value}`,
            }))}
          />
          <span className="decon-scope-hint">{t('decon.granularity.hint')}</span>
        </div>
        <div className="decon-scope-concurrency">
          <span className="decon-scope-field-label">{t('decon.concurrency.label')}</span>
          <SegmentedControl<string>
            size="sm"
            variant="compact"
            aria-label={t('decon.concurrency.label')}
            value={String(concurrency)}
            onChange={(val) => onConcurrencyChange(Number(val))}
            options={CONCURRENCY_OPTIONS.map((opt) => ({
              value: opt.value,
              label: t(opt.labelKey),
              testId: `decon-concurrency-${opt.value}`,
            }))}
          />
          <span className="decon-scope-hint">{t('decon.concurrency.localFallbackHint')}</span>
        </div>
      </Collapsible>
    </div>
  );
}
