import type { EndingAnchor, OpeningAnchor } from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { AutoGrowTextarea } from './AutoGrowTextarea';
import { OutlineHint } from './OutlineSectionHeading';
import './outlineMirrorPrecheck.css';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface OpeningEndingMirrorSectionProps {
  openingAnchor: OpeningAnchor;
  endingAnchor: EndingAnchor;
  centralConflict: string;
  endingDirection: string;
  locked: boolean;
  aiDisabled: boolean;
  onChangeOpening: (patch: Partial<OpeningAnchor>) => void;
  onChangeEnding: (patch: Partial<EndingAnchor>) => void;
  onPolishCell: (fieldLabel: string, value: string) => void;
  onPolishMirrorPair: (prompt: string) => void;
  t: Translate;
}

const MIRROR_PAIRS: ReadonlyArray<{
  pairId: 'snapshot' | 'conflict' | 'protagonist' | 'hookAftertaste';
  openingKey: keyof OpeningAnchor;
  endingKey: keyof EndingAnchor;
}> = [
  {
    pairId: 'snapshot',
    openingKey: 'premise_snapshot',
    endingKey: 'finale_snapshot',
  },
  {
    pairId: 'conflict',
    openingKey: 'inciting_conflict',
    endingKey: 'resolution_method',
  },
  {
    pairId: 'protagonist',
    openingKey: 'protagonist_start_state',
    endingKey: 'protagonist_end_state',
  },
  {
    pairId: 'hookAftertaste',
    openingKey: 'opening_hook',
    endingKey: 'emotional_aftertaste',
  },
];

export function OpeningEndingMirrorSection({
  openingAnchor,
  endingAnchor,
  centralConflict,
  endingDirection,
  locked,
  aiDisabled,
  onChangeOpening,
  onChangeEnding,
  onPolishCell,
  onPolishMirrorPair,
  t,
}: OpeningEndingMirrorSectionProps) {
  const cellPolishTitle = locked
    ? t('outlineMirrorPrecheck.mirror.lockedHint')
    : t('outlineMirrorPrecheck.mirror.polishCell');

  const pairPolishTitle = locked
    ? t('outlineMirrorPrecheck.mirror.lockedHint')
    : t('outlineMirrorPrecheck.mirror.polishPairHint');

  const handlePolishFullMirror = () => {
    const prompt = t('outlineMirrorPrecheck.mirror.polishPairPrompt', {
      centralConflict: centralConflict.trim() || '—',
      endingDirection: endingDirection.trim() || '—',
      premiseSnapshot: openingAnchor.premise_snapshot?.trim() || '—',
      finaleSnapshot: endingAnchor.finale_snapshot?.trim() || '—',
      incitingConflict: openingAnchor.inciting_conflict?.trim() || '—',
      resolutionMethod: endingAnchor.resolution_method?.trim() || '—',
      protagonistStart: openingAnchor.protagonist_start_state?.trim() || '—',
      protagonistEnd: endingAnchor.protagonist_end_state?.trim() || '—',
      openingHook: openingAnchor.opening_hook?.trim() || '—',
      emotionalAftertaste: endingAnchor.emotional_aftertaste?.trim() || '—',
    });
    onPolishMirrorPair(prompt);
  };

  return (
    <div className="outline-mirror-section" data-section="opening-ending-mirror">
      <div className="outline-mirror-header">
        <div className="outline-mirror-title-group">
          <h3 className="outline-mirror-title">{t('outlineMirrorPrecheck.mirror.title')}</h3>
          <OutlineHint text={t('outlineMirrorPrecheck.mirror.hint')} />
        </div>
        <Button
          className={`outline-mirror-polish-pair${locked ? ' is-locked' : ''}`}
          appearance="secondary"
          size="small"
          icon={<FluentIcon name="sparkle" />}
          disabled={aiDisabled || locked}
          title={pairPolishTitle}
          onClick={handlePolishFullMirror}
        >
          {t('outlineMirrorPrecheck.mirror.polishPair')}
        </Button>
      </div>

      <div className="outline-mirror-columns-head" aria-hidden="true">
        <div className="outline-mirror-col-heading">
          <span className="outline-mirror-col-name">
            {t('outlineMirrorPrecheck.mirror.openingColTitle')}
          </span>
          <span className="outline-mirror-col-sub">
            {t('outlineMirrorPrecheck.mirror.openingColSub')}
          </span>
        </div>
        <span className="outline-mirror-axis-divider">↔</span>
        <div className="outline-mirror-col-heading outline-mirror-col-heading--ending">
          <span className="outline-mirror-col-name">
            {t('outlineMirrorPrecheck.mirror.endingColTitle')}
          </span>
          <span className="outline-mirror-col-sub">
            {t('outlineMirrorPrecheck.mirror.endingColSub')}
          </span>
        </div>
      </div>

      <div className="outline-mirror-pairs">
        {MIRROR_PAIRS.map(({ pairId, openingKey, endingKey }) => {
          const openingLabel = t(`outlineMirrorPrecheck.mirror.pairs.${pairId}.openingLabel`);
          const endingLabel = t(`outlineMirrorPrecheck.mirror.pairs.${pairId}.endingLabel`);
          const openingValue = openingAnchor[openingKey] ?? '';
          const endingValue = endingAnchor[endingKey] ?? '';
          const openingInputId = `outline-mirror-opening-${openingKey}`;
          const endingInputId = `outline-mirror-ending-${endingKey}`;

          return (
            <div key={pairId} className="outline-mirror-pair-row" data-mirror-pair={pairId}>
              <div
                className="outline-mirror-cell"
                data-anchor-side="opening"
                data-anchor-field={openingKey}
              >
                <div className="outline-mirror-cell-head">
                  <label className="outline-mirror-cell-label" htmlFor={openingInputId}>
                    {openingLabel}
                  </label>
                  <Button
                    className={`outline-mirror-cell-polish${locked ? ' is-locked' : ''}`}
                    appearance="subtle"
                    size="small"
                    icon={<FluentIcon name="sparkle" />}
                    disabled={aiDisabled || locked}
                    title={cellPolishTitle}
                    aria-label={`${t('outlineMirrorPrecheck.mirror.polishCell')}: ${openingLabel}`}
                    onClick={() => onPolishCell(openingLabel, openingValue)}
                  />
                </div>
                <AutoGrowTextarea
                  id={openingInputId}
                  rows={2}
                  textareaClassName="outline-mirror-textarea"
                  value={openingValue}
                  readOnly={locked}
                  placeholder={t(`outlineMirrorPrecheck.mirror.pairs.${pairId}.openingPlaceholder`)}
                  onChange={(e) => onChangeOpening({ [openingKey]: e.target.value })}
                />
              </div>

              <div className="outline-mirror-connector">
                {t(`outlineMirrorPrecheck.mirror.pairs.${pairId}.pairBadge`)}
              </div>

              <div
                className="outline-mirror-cell"
                data-anchor-side="ending"
                data-anchor-field={endingKey}
              >
                <div className="outline-mirror-cell-head">
                  <label className="outline-mirror-cell-label" htmlFor={endingInputId}>
                    {endingLabel}
                  </label>
                  <Button
                    className={`outline-mirror-cell-polish${locked ? ' is-locked' : ''}`}
                    appearance="subtle"
                    size="small"
                    icon={<FluentIcon name="sparkle" />}
                    disabled={aiDisabled || locked}
                    title={cellPolishTitle}
                    aria-label={`${t('outlineMirrorPrecheck.mirror.polishCell')}: ${endingLabel}`}
                    onClick={() => onPolishCell(endingLabel, endingValue)}
                  />
                </div>
                <AutoGrowTextarea
                  id={endingInputId}
                  rows={2}
                  textareaClassName="outline-mirror-textarea"
                  value={endingValue}
                  readOnly={locked}
                  placeholder={t(`outlineMirrorPrecheck.mirror.pairs.${pairId}.endingPlaceholder`)}
                  onChange={(e) => onChangeEnding({ [endingKey]: e.target.value })}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
