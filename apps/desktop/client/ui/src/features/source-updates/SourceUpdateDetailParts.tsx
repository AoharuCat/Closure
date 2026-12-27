import { Collapsible } from '../../shared/components/Collapsible';
import type { Translate } from '../world-state/worldLabels';
import {
  buildMergedStageDetails,
  formatCompactRequestId,
  isRequestIdCompacted,
} from './sourceUpdateDisplay';

export interface SourceUpdateRefLineProps {
  readonly labelKey: 'sourceUpdates.actionIdentity' | 'sourceUpdates.receiptIdentity';
  readonly rawId: string;
  readonly t: Translate;
}

export function SourceUpdateRefLine({ labelKey, rawId, t }: SourceUpdateRefLineProps) {
  const compactId = formatCompactRequestId(rawId);
  return (
    <>
      <p className="source-updates-identity">{t(labelKey, { id: compactId })}</p>
      {isRequestIdCompacted(rawId) && (
        <Collapsible
          className="closure-disclosure source-updates-tech-disclosure"
          headerClassName="closure-disclosure__trigger"
          bodyClassName="closure-disclosure__body"
          chevron="start"
          chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
          header={t('sourceUpdates.technicalDetails')}
        >
          <p className="source-updates-tech-code">
            {t('sourceUpdates.rawReference', { id: rawId })}
          </p>
        </Collapsible>
      )}
    </>
  );
}

export interface SourceUpdateStageDetailsProps {
  readonly details: ReadonlyArray<string | undefined>;
  readonly t: Translate;
}

export function SourceUpdateStageDetails({ details, t }: SourceUpdateStageDetailsProps) {
  const merged = buildMergedStageDetails(details, t);
  if (merged.summaries.length === 0 && merged.technicalCodes.length === 0) return null;
  return (
    <Collapsible
      className="closure-disclosure"
      headerClassName="closure-disclosure__trigger"
      bodyClassName="closure-disclosure__body"
      chevron="start"
      chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
      header={t('sourceUpdates.resultDetail')}
    >
      {merged.summaries.map((summary) => (
        <p key={summary}>{summary}</p>
      ))}
      {merged.technicalCodes.length > 0 && (
        <Collapsible
          className="closure-disclosure source-updates-tech-disclosure"
          headerClassName="closure-disclosure__trigger"
          bodyClassName="closure-disclosure__body"
          chevron="start"
          chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
          header={t('sourceUpdates.technicalDetails')}
        >
          {merged.technicalCodes.map((code) => (
            <p key={code} className="source-updates-tech-code">
              {code}
            </p>
          ))}
        </Collapsible>
      )}
    </Collapsible>
  );
}
