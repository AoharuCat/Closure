import { useRef, useState, useEffect } from 'react';
import { useAppStore } from '../../shared/store/appStore';
import type { ManuscriptInspectionSelection } from '../../shared/store/writingPageSlice';
import { useI18n } from '../../shared/i18n/useI18n';
import { PanelBody, PanelError, PanelHeader, PanelShell } from '../../shared/components/panel';
import { Button } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { TiptapEditor } from '../editor/TiptapEditor';
import { stripFrontmatter } from '../../shared/utils/frontmatter';
import {
  inspectionOriginCurrent,
  readManuscriptInspection,
  returnFromManuscriptInspection,
  type ManuscriptInspectionFailure,
} from './manuscriptInspection';
import { InlineNotice } from '../../shared/components/feedback';

/** Retained text has no file tab, save hook or continuation action. */
export function WritingManuscriptInspection({
  selection,
}: {
  selection: ManuscriptInspectionSelection;
}) {
  const locale = useAppStore((state) => state.resolvedLocale);
  const chapter = useAppStore((state) =>
    state.novelChapters.find((item) => item.id === selection.target.chapterId),
  );
  const { t } = useI18n(locale);
  const [status, setStatus] = useState<{
    selection: ManuscriptInspectionSelection;
    failure: ManuscriptInspectionFailure | null;
    reading: boolean;
  }>({ selection, failure: null, reading: false });
  const failure = status.selection === selection ? status.failure : null;
  const reading = status.selection === selection && status.reading;
  const alive = useRef(false);
  const refreshRequest = useRef(0);
  const latest = useRef(selection);
  latest.current = selection;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      refreshRequest.current += 1;
    };
  }, [selection]);
  const setFailure = (failure: ManuscriptInspectionFailure) =>
    setStatus({ selection, failure, reading: false });
  const target = selection.target;
  const refresh = async () => {
    const request = ++refreshRequest.current;
    setStatus({ selection, reading: true, failure: null });
    const owns = () =>
      alive.current && latest.current === selection && request === refreshRequest.current;
    const current = () =>
      owns() &&
      inspectionOriginCurrent(selection) &&
      useAppStore.getState().manuscriptInspection === selection;
    const result = await readManuscriptInspection(target, current);
    if (!current()) {
      if (owns()) setFailure('origin-unavailable');
      return;
    }
    setStatus({ selection, reading: false, failure: null });
    if (result.status === 'unavailable') {
      setFailure(result.reason);
      return;
    }
    if (result.content !== selection.content) {
      setFailure('identity');
      return;
    }
    // Exact pinned read only; no current-run or source qualification is added.
    useAppStore.setState({ manuscriptInspection: { ...selection, content: result.content } });
  };
  return (
    <PanelShell
      surface="chrome"
      className="writing-inspection"
      data-manuscript-inspection={target.kind}
    >
      <PanelHeader
        className="writing-inspection-header"
        title={chapter?.title || target.chapterId}
        subtitle={t(
          selection.incompleteOutput
            ? 'workbench.continuation.partialDraft'
            : 'workbench.manuscript.readonly',
        )}
        extra={
          <div className="writing-inspection-actions">
            <Button
              appearance="subtle"
              size="small"
              onClick={() => {
                if (!returnFromManuscriptInspection(selection)) setFailure('origin-unavailable');
              }}
            >
              {t('workbench.manuscript.back')}
            </Button>
            <Button
              appearance="subtle"
              size="small"
              disabled={reading}
              onClick={() => {
                void refresh();
              }}
            >
              {t(reading ? 'workbench.manuscript.reading' : 'workbench.manuscript.reread')}
            </Button>
          </div>
        }
      />
      <PanelBody className="writing-inspection-body">
        <p className="writing-inspection-provenance">
          {t(
            target.kind === 'paused'
              ? 'workbench.manuscript.paused'
              : 'workbench.manuscript.retained',
          )}
        </p>
        {selection.incompleteOutput && (
          <InlineNotice intent="neutral" compact animated={false} role="status">
            {t('workbench.continuation.partialSaved')}
          </InlineNotice>
        )}
        <p className="writing-inspection-boundary">{t('workbench.manuscript.boundary')}</p>
        <Collapsible
          className="writing-inspection-identities closure-disclosure"
          headerClassName="closure-disclosure__trigger"
          bodyClassName="closure-disclosure__body"
          chevron="start"
          chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
          header={t('workbench.manuscript.provenance')}
        >
          <dl>
            <dt>{t('workbench.manuscript.session')}</dt>
            <dd>{target.sessionId}</dd>
            <dt>{t('workbench.manuscript.run')}</dt>
            <dd>{target.runId}</dd>
            <dt>{t('workbench.manuscript.chapter')}</dt>
            <dd>{target.chapterId}</dd>
            {target.originalRequestId && (
              <>
                <dt>{t('workbench.manuscript.operation')}</dt>
                <dd>{target.originalRequestId}</dd>
              </>
            )}
            {target.kind === 'native-result' ? (
              <>
                <dt>{t('workbench.manuscript.entry')}</dt>
                <dd>{target.entryId}</dd>
                <dt>{t('workbench.manuscript.call')}</dt>
                <dd>{target.callId}</dd>
              </>
            ) : null}
            {target.revision !== undefined && (
              <>
                <dt>{t('workbench.manuscript.revision')}</dt>
                <dd>{target.revision}</dd>
                <dt>{t('workbench.manuscript.snapshot')}</dt>
                <dd>{target.snapshotHash}</dd>
              </>
            )}
          </dl>
        </Collapsible>
        {failure && <PanelError message={t(`workbench.manuscript.failure.${failure}`)} />}
        <div
          className="writing-inspection-text"
          role="region"
          aria-label={t('workbench.manuscript.readonly')}
        >
          <TiptapEditor
            content={stripFrontmatter(selection.content)}
            format="markdown"
            editable={false}
            flush={false}
            bubbleMenu={false}
          />
        </div>
        {selection.incompleteOutput?.previousCompleteDraft && (
          <Collapsible
            className="closure-disclosure"
            headerClassName="closure-disclosure__trigger"
            bodyClassName="closure-disclosure__body"
            chevron="start"
            chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
            header={t('workbench.continuation.previousComplete')}
          >
            <div className="writing-paused-text">
              <TiptapEditor
                content={stripFrontmatter(selection.incompleteOutput.previousCompleteDraft.text)}
                format="markdown"
                editable={false}
                flush={false}
                bubbleMenu={false}
              />
            </div>
          </Collapsible>
        )}
      </PanelBody>
    </PanelShell>
  );
}
