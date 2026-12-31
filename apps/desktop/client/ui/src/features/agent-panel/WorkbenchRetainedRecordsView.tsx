import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { selectWorkbenchRetainedRecords } from '../../shared/store/workbenchRetainedRecords';
import { Button } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { useI18n } from '../../shared/i18n/useI18n';
import { FieldError } from '../../shared/components/feedback';

/** Existing renderer records stay readable until an actual native draft save succeeds. */
export function WorkbenchRetainedRecordsView({
  projectPath,
  sessionId,
  locale,
  canCopy,
  onCopy,
}: {
  projectPath: string;
  sessionId: string | null;
  locale: string;
  canCopy: boolean;
  onCopy: (title: string, body: string) => void;
}) {
  const { t } = useI18n(locale);
  const appSlice = useAppStore(
    useShallow((s) => ({
      currentProject: s.currentProject,
      agentSessionId: s.agentSessionId,
      agentSessions: s.agentSessions,
      pendingPatchBySession: s.pendingPatchBySession,
      pendingDiffsBySession: s.pendingDiffsBySession,
      escalateFindingsBySession: s.escalateFindingsBySession,
      pendingToolConfirmBySession: s.pendingToolConfirmBySession,
      pendingPassageResolveBySession: s.pendingPassageResolveBySession,
      nativeAuthorReadBySession: s.nativeAuthorReadBySession,
      chapterUnarchivedStorySyncByProject: s.chapterUnarchivedStorySyncByProject,
    })),
  );
  const reviewSlice = useChapterReviewStore(
    useShallow((s) => ({
      pausedReviewBySession: s.pausedReviewBySession,
      compiledIntentBySession: s.compiledIntentBySession,
      reviewSelectionBySession: s.reviewSelectionBySession,
      reviewPresentationUnavailableBySession: s.reviewPresentationUnavailableBySession,
    })),
  );
  const records = useMemo(
    () => selectWorkbenchRetainedRecords({ ...appSlice, ...reviewSlice }, projectPath, sessionId),
    [appSlice, reviewSlice, projectPath, sessionId],
  );
  if (records.length === 0) return null;
  return (
    <Collapsible
      className="workbench-retained-records closure-disclosure"
      headerClassName="closure-disclosure__trigger"
      bodyClassName="closure-disclosure__body"
      chevron="start"
      chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
      header={t('workbench.retained.title', { count: records.length })}
    >
      <p>{t('workbench.retained.boundary')}</p>
      {!canCopy && <p>{t('workbench.retained.needsSession')}</p>}
      {records.map((record) => {
        let body: string | undefined;
        try {
          body = JSON.stringify(record.raw, null, 2);
        } catch {
          /* Original remains in its existing slot. */
        }
        const title = t(`workbench.retained.kinds.${record.kind}`);
        return (
          <Collapsible
            key={record.viewKey}
            className="closure-disclosure"
            headerClassName="closure-disclosure__trigger"
            bodyClassName="closure-disclosure__body"
            chevron="start"
            chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
            header={`${title} · ${t(`workbench.retained.${record.scope}`)}`}
          >
            {body === undefined ? (
              <FieldError role="alert">{t('workbench.retained.unreadable')}</FieldError>
            ) : (
              <>
                <pre className="workbench-draft-original">{body}</pre>
                <Button
                  appearance="subtle"
                  size="small"
                  disabled={!canCopy}
                  onClick={() => onCopy(title, body)}
                >
                  {t('workbench.retained.copy')}
                </Button>
              </>
            )}
          </Collapsible>
        );
      })}
    </Collapsible>
  );
}
