import { useMemo, useState, type ReactNode } from 'react';
import {
  Badge,
  Input,
  Select,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from '../../shared/components/fluent';
import {
  PanelShell,
  PanelToolbar,
  PanelBody,
  PanelFooter,
  PanelLoading,
  PanelEmpty,
  PanelError,
} from '../../shared/components/panel';
import { filterPromiseRows } from './promiseUiModel';
import type { PromiseUiModel, PromiseUiRow } from './promiseUiModel';
import type { PromiseText } from './promiseMessages';
import { formatPromiseSourceLabel, promiseCategoryLabel, promiseGapText } from './promiseMessages';

export interface PromiseScopeControl {
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
}

export function ForeshadowList({
  model,
  selectedId,
  onSelect,
  onRetry,
  extra,
  scopeControl,
  t,
}: {
  model: PromiseUiModel;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onRetry?: () => void;
  extra?: ReactNode;
  scopeControl?: PromiseScopeControl;
  t: PromiseText;
}) {
  const [search, setSearch] = useState('');
  const [disposition, setDisposition] = useState('all');
  const rows = useMemo(
    () => filterPromiseRows(model.rows, search, disposition),
    [model.rows, search, disposition],
  );

  const renderPromiseCell = (row: PromiseUiRow) => (
    <div className="closure-foreshadow__cell">
      <strong>{row.subject.title}</strong>
      <span>
        {[promiseCategoryLabel(row.subject.category, t), t(row.disposition)]
          .filter(Boolean)
          .join(t('separator'))}
      </span>
      {row.localPreview && <Badge appearance="outline">{t('local')}</Badge>}
    </div>
  );

  const renderProgressCell = (row: PromiseUiRow) => {
    const stageLabel = t(row.progress.stage);
    const subLabel =
      row.progress.extent === 'lower-bound'
        ? t('lower-bound')
        : row.progress.coverage === 'complete'
          ? t('complete')
          : t('unknown');
    return (
      <div className="closure-foreshadow__cell">
        <span>{stageLabel}</span>
        {subLabel !== stageLabel && <small>{subLabel}</small>}
      </div>
    );
  };

  const renderPlansCell = (row: PromiseUiRow) => (
    <div className="closure-foreshadow__cell">
      {row.arrangements.length
        ? row.arrangements.map(({ arrangement, binding }) => (
            <span key={arrangement.id}>
              {model.chapters.find((chapter) => chapter.id === arrangement.episodeId)?.title ??
                arrangement.episodeId}
              {t('separator')}
              {t(arrangement.kind === 'payoff' ? 'payoffKind' : arrangement.kind)}
              {t('separator')}
              {t(binding)}
            </span>
          ))
        : t('noPlans')}
    </div>
  );

  const renderEvidenceCell = (row: PromiseUiRow) => {
    const last = row.occurrences.at(-1);
    return (
      <div className="closure-foreshadow__cell">
        {last ? (
          <>
            <span>
              {model.chapters.find((chapter) => chapter.id === last.episodeId)?.title ??
                last.episodeId}
            </span>
            <small>{last.groundingRef.sourceRef.revision}</small>
          </>
        ) : (
          t('unknown')
        )}
      </div>
    );
  };

  const failure = model.status === 'error' || model.status === 'corrupt';
  return (
    <PanelShell surface="chrome" className="closure-foreshadow-list" aria-label={t('title')}>
      <PanelToolbar className="closure-foreshadow__toolbar">
        <Input
          size="small"
          aria-label={t('search')}
          placeholder={t('search')}
          value={search}
          onChange={(_, data) => setSearch(data.value)}
        />
        <Select
          size="small"
          aria-label={t('filter')}
          value={disposition}
          onChange={(_, data) => setDisposition(data.value)}
        >
          <option value="all">{t('all')}</option>
          {(
            [
              'active',
              'paused',
              'manual-closed',
              'abandoned',
              'legacy-closure-unverified',
              'automatic-fulfilled',
            ] as const
          ).map((value) => (
            <option key={value} value={value}>
              {t(value)}
            </option>
          ))}
        </Select>
        <Select
          size="small"
          aria-label={t('scope')}
          value={scopeControl?.value ?? 'current'}
          disabled={!scopeControl || scopeControl.disabled}
          onChange={(_, data) => scopeControl?.onChange(data.value)}
        >
          {scopeControl ? (
            scopeControl.options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))
          ) : (
            <option value="current">{model.scopeLabel || t('unknown')}</option>
          )}
        </Select>
        {extra && <div className="closure-foreshadow__toolbar-actions">{extra}</div>}
      </PanelToolbar>
      <PanelBody>
        {model.status === 'loading' && <PanelLoading label={t('loading')} />}
        {failure && (
          <PanelError
            title={t(model.status === 'corrupt' ? 'corrupt' : 'error')}
            message={model.message}
            onRetry={onRetry}
            retryLabel={t('retry')}
          />
        )}
        {(model.status === 'absent' || model.status === 'unavailable') && (
          <PanelEmpty decorated={false} title={t(model.status)} description={model.message} />
        )}
        {model.status === 'available' &&
          (!rows.length ? (
            <PanelEmpty
              decorated={false}
              title={t(model.rows.length || search || disposition !== 'all' ? 'noMatch' : 'empty')}
            />
          ) : (
            <Table
              role="grid"
              size="small"
              aria-label={t('title')}
              className="closure-foreshadow__grid"
            >
              <TableHeader>
                <TableRow>
                  <TableHeaderCell>{t('promise')}</TableHeaderCell>
                  <TableHeaderCell>{t('progress')}</TableHeaderCell>
                  <TableHeaderCell>{t('plans')}</TableHeaderCell>
                  <TableHeaderCell>{t('latest')}</TableHeaderCell>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((item) => {
                  const isSelected = item.id === selectedId;
                  return (
                    <TableRow
                      key={item.id}
                      role="row"
                      data-promise-id={item.id}
                      tabIndex={0}
                      aria-selected={isSelected}
                      onClick={() => onSelect(item.id)}
                      onKeyDown={(event) => {
                        if (event.key === ' ' || event.key === 'Enter') {
                          event.preventDefault();
                          onSelect(item.id);
                        }
                      }}
                    >
                      <TableCell role="gridcell">{renderPromiseCell(item)}</TableCell>
                      <TableCell role="gridcell">{renderProgressCell(item)}</TableCell>
                      <TableCell role="gridcell">{renderPlansCell(item)}</TableCell>
                      <TableCell role="gridcell">{renderEvidenceCell(item)}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          ))}
      </PanelBody>
      <PanelFooter className="closure-foreshadow__read-status">
        {model.sourceLabel && (
          <span>
            {t('source')}
            {t('separator')}
            {formatPromiseSourceLabel(model.sourceLabel, t)}
          </span>
        )}
        {model.latestAttempt && (
          <span>
            {t(
              model.latestAttempt === 'complete'
                ? 'attemptComplete'
                : model.latestAttempt === 'partial'
                  ? 'attemptPartial'
                  : model.latestAttempt,
            )}
          </span>
        )}
        {model.gaps.length > 0 && (
          <span>
            {[...new Set(model.gaps.map((gap) => promiseGapText(gap, t)))].join(t('separator'))}
          </span>
        )}
        {model.omittedEligible !== undefined && model.omittedEligible > 0 && (
          <span>
            {t('omitted')}
            {t('separator')}
            {model.omittedEligible}
          </span>
        )}
      </PanelFooter>
    </PanelShell>
  );
}
