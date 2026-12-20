import { useEffect, useRef, type ReactNode } from 'react';
import {
  canonicalSourceRefJson,
  type PiNativeChapterCheckpointRef,
  type SourceQualification,
  type WorkbenchDiscussionRef,
  type WorkbenchDraft,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  Popover,
  PopoverSurface,
  PopoverTrigger,
} from '../../shared/components/fluent';
import { PanelError, PanelLoading } from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';

export interface DraftSourcesPopoverContent {
  excluded: WorkbenchDraft['excluded'];
  sourceRefs?: WorkbenchDraft['sourceRefs'];
  discussionRefs: WorkbenchDraft['discussionRefs'];
  checkpointRefs?: WorkbenchDraft['checkpointRefs'];
}

export interface WorkbenchDraftSourcesPopoverProps {
  locale: string;
  selectedKey: string;
  version: number;
  own: boolean;
  saving: boolean;
  content: DraftSourcesPopoverContent;
  sourceQualifications?: readonly SourceQualification[];
  qualificationRead: { key: string; loading: boolean; error: boolean };
  source: { key: string; text?: string; loading: boolean; error: boolean };
  retainedRecords: ReactNode;
  migrationNotice: ReactNode;
  onOpenChange?: (open: boolean) => void;
  onRefreshQualifications: () => void | Promise<void>;
  onExcludeChange: (excluded: boolean) => void;
  onShowSource: (
    kind: 'discussion' | 'checkpoint',
    ref: WorkbenchDiscussionRef | PiNativeChapterCheckpointRef,
  ) => void | Promise<void>;
}

export function WorkbenchDraftSourcesPopover({
  locale,
  selectedKey,
  version,
  own,
  saving,
  content,
  sourceQualifications,
  qualificationRead,
  source,
  retainedRecords,
  migrationNotice,
  onOpenChange,
  onRefreshQualifications,
  onExcludeChange,
  onShowSource,
}: WorkbenchDraftSourcesPopoverProps) {
  const { t } = useI18n(locale);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => {
    return () => {
      onOpenChangeRef.current?.(false);
    };
  }, []);
  const checking = qualificationRead.key === selectedKey && qualificationRead.loading;
  const hasSourceRefs = Boolean(content.sourceRefs?.length);
  const hasAnySources =
    hasSourceRefs || content.discussionRefs.length > 0 || Boolean(content.checkpointRefs?.length);

  return (
    <Popover
      positioning="below-end"
      onOpenChange={(_, data) => {
        onOpenChange?.(data.open);
        if (data.open) void onRefreshQualifications();
      }}
    >
      <PopoverTrigger disableButtonEnhancement>
        <Button appearance="subtle" size="small">
          {t('workbench.drafts.sources')}
        </Button>
      </PopoverTrigger>
      <PopoverSurface className="workbench-draft-sources">
        <div className="wb-draft-popover__section">
          <div className="wb-draft-popover__section-title">
            {t('workbench.drafts.recallSettingTitle')}
          </div>
          <Checkbox
            label={t('workbench.drafts.exclude')}
            checked={content.excluded}
            disabled={!own || saving}
            onChange={(_, data) => onExcludeChange(data.checked === true)}
          />
          <span className="wb-draft-popover__hint">{t('workbench.drafts.recallSettingHint')}</span>
        </div>

        <div className="wb-draft-popover__section">
          <div className="wb-draft-popover__section-head">
            <span className="wb-draft-popover__section-title">
              {t('workbench.drafts.linkedSourcesTitle')}
            </span>
            {hasSourceRefs && (
              <Button
                appearance="subtle"
                size="small"
                disabled={version === 0 || checking}
                onClick={() => {
                  void onRefreshQualifications();
                }}
              >
                {t('workbench.drafts.refreshSources')}
              </Button>
            )}
          </div>

          {qualificationRead.key === selectedKey && qualificationRead.error && (
            <PanelError message={t('workbench.drafts.qualificationFailed')} />
          )}

          {(content.sourceRefs ?? []).map((ref, index) => {
            const candidate = sourceQualifications?.[index];
            const qualification =
              candidate?.expected &&
              canonicalSourceRefJson(candidate.expected) === canonicalSourceRefJson(ref)
                ? candidate
                : undefined;
            return (
              <div key={index} className="workbench-draft-source-ref">
                <span>
                  {ref.domain} / {ref.sourceId}
                </span>
                <Badge appearance="outline" size="small">
                  {t(
                    `workbench.drafts.qualification.${checking ? 'checking' : (qualification?.status ?? 'unverified')}`,
                  )}
                </Badge>
                {!checking && qualification?.reason && (
                  <span>{t(`workbench.drafts.sourceReason.${qualification.reason}`)}</span>
                )}
                {!checking && qualification && (
                  <span>
                    {t('workbench.drafts.lastChecked', {
                      time: new Date(qualification.checkedAtMs).toLocaleString(locale),
                    })}
                  </span>
                )}
              </div>
            );
          })}

          {content.discussionRefs.map((ref) => (
            <Button
              key={JSON.stringify(ref)}
              appearance="subtle"
              size="small"
              onClick={() => {
                void onShowSource('discussion', ref);
              }}
            >
              {t(
                ref.lcmSummaryEntryId
                  ? 'workbench.drafts.expandOriginal'
                  : 'workbench.drafts.readDiscussion',
              )}
            </Button>
          ))}

          {(content.checkpointRefs ?? []).map((ref) => (
            <Button
              key={JSON.stringify(ref)}
              appearance="subtle"
              size="small"
              onClick={() => {
                void onShowSource('checkpoint', ref);
              }}
            >
              {t('workbench.drafts.readCheckpoint', { version: ref.revision })}
            </Button>
          ))}

          {!hasAnySources && (
            <span className="wb-draft-popover__empty">{t('workbench.drafts.noBoundSources')}</span>
          )}

          {source.loading && <PanelLoading rows={1} />}
          {source.error && <PanelError message={t('workbench.drafts.sourceFailed')} />}
          {source.text !== undefined && (
            <pre className="workbench-draft-original">{source.text}</pre>
          )}
          {retainedRecords}
          {migrationNotice}
        </div>
      </PopoverSurface>
    </Popover>
  );
}
