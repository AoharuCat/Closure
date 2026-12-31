import { useEffect, useState } from 'react';
import type {
  DeepReadingDetailResult,
  DeepReadingDocCandidate,
  ReadingActionKind,
} from '@closure/shared-contracts';
import { READING_ACTIONS } from './DeepCreativeTrackField';
import { Button, DangerButton, FluentIcon, Input, Select } from '../../../shared/components/fluent';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

const PRIMARY_ACTION_ORDER: readonly ReadingActionKind[] = ['presuppose', 'reread', 'compare'];
const PRIMARY_ACTION_SET = new Set<ReadingActionKind>(PRIMARY_ACTION_ORDER);
const PRIMARY_ACTIONS = PRIMARY_ACTION_ORDER.map(
  (kind) => READING_ACTIONS.find((a) => a.kind === kind)!,
);
const SECONDARY_ACTIONS = READING_ACTIONS.filter((a) => !PRIMARY_ACTION_SET.has(a.kind));

export interface DeepReadActiveControlsProps {
  t: TranslateFn;
  sessionId: string;
  sessionTitle: string;
  outline?: DeepReadingDetailResult['outline'];
  currentPhysicalPage?: number;
  currentPrintedPage?: string;
  pageJumpInput: string;
  onPageJumpInputChange: (value: string) => void;
  onJumpPage: (pageNum: number) => void;
  mobilePane: 'source' | 'notes';
  onMobilePaneChange: (pane: 'source' | 'notes') => void;
  diReadingActionBusy: boolean;
  readingDocs: readonly DeepReadingDocCandidate[];
  compareDocId: string;
  onCompareDocIdChange: (docId: string) => void;
  onAction: (kind: ReadingActionKind) => void | Promise<void>;
  onBack: () => void;
  onDeleteSession: (sessionId: string, title: string) => void | Promise<void>;
}

export function DeepReadActiveControls({
  t,
  sessionId,
  sessionTitle,
  outline,
  currentPhysicalPage,
  currentPrintedPage,
  pageJumpInput,
  onPageJumpInputChange,
  onJumpPage,
  mobilePane,
  onMobilePaneChange,
  diReadingActionBusy,
  readingDocs,
  compareDocId,
  onCompareDocIdChange,
  onAction,
  onBack,
  onDeleteSession,
}: DeepReadActiveControlsProps) {
  const [pageJumperOpen, setPageJumperOpen] = useState(false);
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);
  const [comparePickerOpen, setComparePickerOpen] = useState(false);

  useEffect(() => {
    setPageJumperOpen(false);
    setMoreActionsOpen(false);
    setComparePickerOpen(false);
  }, [sessionId]);

  const hasOutline = Boolean(outline && outline.length > 0);
  const hasMultipleDocs = readingDocs.length > 1;
  const pageTriggerLabel = currentPhysicalPage
    ? `P.${currentPhysicalPage}${currentPrintedPage ? ` / ${currentPrintedPage}` : ''}`
    : t('deepCreative.v2.readWorkspace.jumpBtn');
  const pageTriggerTitle = [
    currentPhysicalPage
      ? t('deepCreative.v2.readWorkspace.physicalPageLabel', { page: currentPhysicalPage })
      : null,
    currentPrintedPage
      ? t('deepCreative.v2.readWorkspace.printedPageLabel', { page: currentPrintedPage })
      : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const submitPageJump = () => {
    onJumpPage(Number(pageJumpInput));
    setPageJumperOpen(false);
  };

  const handleActionClick = (kind: ReadingActionKind) => {
    if (kind === 'compare' && hasMultipleDocs) {
      setComparePickerOpen((prev) => !prev);
      setMoreActionsOpen(false);
      return;
    }
    setMoreActionsOpen(false);
    void onAction(kind);
  };

  const renderPageTrigger = () => (
    <Button
      size="small"
      appearance={pageJumperOpen ? 'secondary' : 'subtle'}
      className="di-read-page-trigger"
      aria-expanded={pageJumperOpen}
      aria-label={pageTriggerTitle || t('deepCreative.v2.readWorkspace.jumpBtn')}
      title={pageTriggerTitle || t('deepCreative.v2.readWorkspace.jumpBtn')}
      data-testid="di-read-page-trigger"
      icon={
        <FluentIcon name={pageJumperOpen ? 'chevronUp' : 'chevronDown'} width={11} height={11} />
      }
      iconPosition="after"
      onClick={() => setPageJumperOpen((v) => !v)}
    >
      {pageTriggerLabel}
    </Button>
  );

  return (
    <div className="di-read-controls">
      <div className="di-read-topbar">
        <Button
          size="small"
          appearance="subtle"
          className="di-read-back-btn"
          icon={<FluentIcon name="back" />}
          onClick={onBack}
        >
          {t('deepCreative.v2.backToLauncher')}
        </Button>
        <strong className="di-read-topbar__title" title={sessionTitle}>
          {sessionTitle}
        </strong>
        <div className="di-read-topbar__end">
          {!hasOutline && renderPageTrigger()}
          <DangerButton
            size="small"
            appearance="subtle"
            className="di-read-delete-btn"
            icon={<FluentIcon name="delete" width={14} height={14} />}
            aria-label={t('deepCreative.v2.readWorkspace.deleteSessionAria', {
              title: sessionTitle,
            })}
            title={t('deepCreative.v2.readWorkspace.deleteSessionAria', {
              title: sessionTitle,
            })}
            data-testid="di-delete-active-reading-btn"
            onClick={() => void onDeleteSession(sessionId, sessionTitle)}
          />
        </div>
      </div>

      {hasOutline && outline && (
        <div className="di-read-nav-row">
          <Select
            size="small"
            className="di-read-outline-select"
            aria-label={t('deepCreative.v2.readWorkspace.outlinePlaceholder')}
            value={String(currentPhysicalPage ?? '')}
            onChange={(_, d) => onJumpPage(Number(d.value))}
          >
            {outline.map((entry, idx) => (
              <option key={`${entry.physicalPage}-${idx}`} value={String(entry.physicalPage)}>
                {`${entry.title} (P.${entry.physicalPage}${entry.printedPage ? ` / ${entry.printedPage}` : ''})`}
              </option>
            ))}
          </Select>
          {renderPageTrigger()}
        </div>
      )}

      {pageJumperOpen && (
        <div className="di-read-page-popover" data-testid="di-read-page-popover">
          {(currentPhysicalPage || currentPrintedPage) && (
            <div className="di-read-page-meta">
              {currentPhysicalPage && (
                <span>
                  {t('deepCreative.v2.readWorkspace.physicalPageLabel', {
                    page: currentPhysicalPage,
                  })}
                </span>
              )}
              {currentPrintedPage && (
                <span>
                  {t('deepCreative.v2.readWorkspace.printedPageLabel', {
                    page: currentPrintedPage,
                  })}
                </span>
              )}
            </div>
          )}
          <div className="di-read-page-jumper">
            <Input
              size="small"
              className="di-read-page-input"
              value={pageJumpInput}
              onChange={(_, d) => onPageJumpInputChange(d.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') submitPageJump();
              }}
              placeholder={currentPhysicalPage ? String(currentPhysicalPage) : '1'}
              data-testid="di-read-page-input"
            />
            <Button
              size="small"
              appearance="secondary"
              data-testid="di-read-jump-btn"
              onClick={submitPageJump}
            >
              {t('deepCreative.v2.readWorkspace.jumpBtn')}
            </Button>
          </div>
        </div>
      )}

      <div className="di-read-mobile-tabs">
        <SegmentedControl<'source' | 'notes'>
          size="sm"
          variant="compact"
          className="di-read-pane-switch"
          aria-label={t('deepCreative.v2.modeRead')}
          value={mobilePane}
          onChange={onMobilePaneChange}
          options={[
            {
              value: 'source',
              label: t('deepCreative.v2.readWorkspace.tabSource'),
              testId: 'di-read-pane-source',
            },
            {
              value: 'notes',
              label: t('deepCreative.v2.readWorkspace.tabNotes'),
              testId: 'di-read-pane-notes',
            },
          ]}
        />
      </div>

      <div className="di-read-action-bar" role="toolbar" aria-label={t('deepCreative.v2.modeRead')}>
        {PRIMARY_ACTIONS.map((act) => (
          <Button
            key={act.kind}
            size="small"
            appearance={
              act.kind === 'compare' && comparePickerOpen && hasMultipleDocs
                ? 'primary'
                : 'secondary'
            }
            className="di-read-action-btn"
            disabled={diReadingActionBusy}
            data-read-action={act.kind}
            onClick={() => handleActionClick(act.kind)}
          >
            {t(act.labelKey)}
          </Button>
        ))}
        <Button
          size="small"
          appearance={moreActionsOpen ? 'primary' : 'subtle'}
          className="di-read-action-btn di-read-action-btn--more"
          aria-expanded={moreActionsOpen}
          data-testid="di-read-more-actions-btn"
          icon={
            <FluentIcon
              name={moreActionsOpen ? 'chevronUp' : 'chevronDown'}
              width={11}
              height={11}
            />
          }
          iconPosition="after"
          onClick={() => {
            setMoreActionsOpen((v) => !v);
            setComparePickerOpen(false);
          }}
        >
          {t('deepCreative.v2.readWorkspace.moreActionsBtn')}
        </Button>
      </div>

      {moreActionsOpen && (
        <div className="di-read-action-drawer" data-testid="di-read-more-actions-drawer">
          {SECONDARY_ACTIONS.map((act) => (
            <Button
              key={act.kind}
              size="small"
              appearance="secondary"
              className="di-read-action-btn"
              disabled={diReadingActionBusy}
              data-read-action={act.kind}
              onClick={() => handleActionClick(act.kind)}
            >
              {t(act.labelKey)}
            </Button>
          ))}
        </div>
      )}

      {comparePickerOpen && hasMultipleDocs && (
        <div className="di-read-compare-bar" data-testid="di-read-compare-bar">
          <Select
            size="small"
            className="di-read-compare-select"
            aria-label={t('deepCreative.v2.readWorkspace.compareDocPlaceholder')}
            value={compareDocId}
            onChange={(_, d) => onCompareDocIdChange(d.value)}
          >
            <option value="">{t('deepCreative.v2.readWorkspace.compareDocPlaceholder')}</option>
            {readingDocs.map((doc) => (
              <option key={doc.docId} value={doc.docId}>
                {doc.title}
              </option>
            ))}
          </Select>
          <Button
            size="small"
            appearance="primary"
            disabled={diReadingActionBusy}
            data-testid="di-read-compare-run-btn"
            onClick={() => {
              setComparePickerOpen(false);
              void onAction('compare');
            }}
          >
            {t('deepCreative.v2.readActions.compare')}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            className="di-read-icon-btn"
            icon={<FluentIcon name="close" width={12} height={12} />}
            aria-label={t('deepInquiryPanorama.readingDag.cancelActionBtn')}
            onClick={() => setComparePickerOpen(false)}
          />
        </div>
      )}
    </div>
  );
}
