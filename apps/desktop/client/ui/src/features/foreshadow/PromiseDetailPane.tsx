import { useEffect, useMemo, useState } from 'react';
import type { SceneGraph } from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { Collapsible } from '../../shared/components/Collapsible';
import { DetailPane, useRetainedItem } from '../../shared/components/detail-pane';
import {
  Badge,
  Button,
  Field,
  Input,
  Textarea,
  Menu,
  MenuTrigger,
  MenuPopover,
  MenuList,
  MenuItem,
  MessageBar,
  MessageBarBody,
} from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { isSceneGraphLike } from '../structure/layout';
import { TwistFairnessCard } from '../structure/TwistFairnessCard';
import { auditTwistFairness } from '../structure/twistFairnessModel';
import { PromiseArrangementEditor } from './PromiseArrangementEditor';
import type { PromiseDraftController, ProjectDrafts } from './promiseDraftState';
import { ownDraft } from './promiseDraftState';
import type { PromiseUiModel, PromiseUiRow } from './promiseUiModel';
import { formatPromiseSourceLabel, type PromiseText } from './promiseMessages';
import type { locatePromiseOccurrence } from '../../shared/api/promiseWorkspace';

type PromiseSourceAction = {
  label?: string;
  locate: () => void | Promise<void | Awaited<ReturnType<typeof locatePromiseOccurrence>>>;
};
export type PromiseSourceActions = ReadonlyMap<string, PromiseSourceAction>;
export interface PromiseCommitControl {
  canCommit: boolean;
  state: 'idle' | 'saving' | 'failed' | 'unknown';
  onCommit: () => void;
}
export function PromiseDraftRecovery({
  project,
  controller,
  t,
}: {
  project: ProjectDrafts;
  controller: PromiseDraftController;
  t: PromiseText;
}) {
  if (!project.sourceChanged) return null;
  const fieldLabel = (field: string) => {
    const labels: Record<string, Parameters<PromiseText>[0]> = {
      title: 'name',
      summary: 'expectation',
      payoffExpectation: 'payoff',
      status: 'filter',
      episodeId: 'chapter',
      sceneRef: 'scene',
      kind: 'kind',
      note: 'note',
      record: 'recordConflict',
    };
    return t(Object.hasOwn(labels, field) ? labels[field] : 'description');
  };
  const show = (value: unknown): string =>
    value === undefined
      ? t('removedValue')
      : typeof value === 'string'
        ? value
        : JSON.stringify(value, null, 2);
  return (
    <MessageBar intent="warning" layout="multiline">
      <MessageBarBody className="closure-foreshadow__cell">
        <p>{t('changedSource')}</p>
        {!project.sourceConflicts.length && (
          <Button size="small" onClick={() => controller.reconcileSource()}>
            {t('reconcileSource')}
          </Button>
        )}
        {project.sourceConflicts.map((conflict) => (
          <div key={conflict.key} data-draft-conflict={conflict.key}>
            <Collapsible
              defaultOpen
              header={`${conflict.id}${t('separator')}${fieldLabel(conflict.field)}${t('separator')}${t(conflict.target === 'subjectInput' || conflict.target === 'arrangementInput' ? 'retainedInput' : 'retainedPreview')}`}
            >
              <p>{t('conflictHelp')}</p>
              <p>
                {t('previousSource')}
                {t('separator')}
                {show(conflict.baseline)}
              </p>
              <p>
                {t('localValue')}
                {t('separator')}
                {show(conflict.local)}
              </p>
              <p>
                {t('latestSource')}
                {t('separator')}
                {show(conflict.latest)}
              </p>
              <div className="closure-foreshadow__actions">
                <Button
                  size="small"
                  onClick={() => controller.resolveSourceConflict(conflict.key, 'local')}
                >
                  {t('keepLocal')}
                </Button>
                <Button
                  size="small"
                  onClick={() => controller.resolveSourceConflict(conflict.key, 'latest')}
                >
                  {t('useLatest')}
                </Button>
              </div>
            </Collapsible>
          </div>
        ))}
      </MessageBarBody>
    </MessageBar>
  );
}
export function PromiseDetailPane({
  row,
  model,
  project,
  controller,
  sourceActions,
  readOnly = false,
  newId,
  t,
}: {
  row: PromiseUiRow | null;
  model: PromiseUiModel;
  project: ProjectDrafts;
  controller: PromiseDraftController;
  sourceActions?: PromiseSourceActions;
  commitControl?: PromiseCommitControl;
  readOnly?: boolean;
  newId: () => string;
  t: PromiseText;
}) {
  const retained = useRetainedItem(row);
  const [tab, setTab] = useState<'overview' | 'evidence' | 'plan'>('overview');
  const [width, setWidth] = useState(360);
  const [editingSubject, setEditingSubject] = useState(false);
  const [subjectError, setSubjectError] = useState(false);
  const [location, setLocation] = useState<{
    action: PromiseSourceAction;
    pending: boolean;
    error?: string;
  } | null>(null);
  const locate = async (action: PromiseSourceAction) => {
    setLocation({ action, pending: true });
    try {
      const result = await action.locate();
      setLocation((previous) =>
        previous?.action === action
          ? { action, pending: false, error: result && !result.ok ? result.message : undefined }
          : previous,
      );
    } catch (error) {
      setLocation((previous) =>
        previous?.action === action
          ? {
              action,
              pending: false,
              error: error instanceof Error ? error.message : String(error),
            }
          : previous,
      );
    }
  };
  const display = retained.display;
  const displayId = display?.id ?? null;
  const twistStore = useAppStore(
    useShallow((s) => ({
      sceneGraph: isSceneGraphLike(s.creativeFields.scene_graph)
        ? (s.creativeFields.scene_graph as SceneGraph)
        : undefined,
      rawEpisodes: s.creativeFields.episode_outlines,
      rawOutline: s.creativeFields.outline,
      rawAssetCards: s.creativeFields.asset_cards,
      rawPromiseRegistry: s.creativeFields.promise_registry,
    })),
  );
  const twistAudit = useMemo(
    () =>
      display
        ? auditTwistFairness({
            promise: display.subject,
            sceneGraph: twistStore.sceneGraph,
            rawEpisodes: twistStore.rawEpisodes,
            rawOutline: twistStore.rawOutline,
            rawAssetCards: twistStore.rawAssetCards,
            rawPromiseRegistry: project.preview ?? twistStore.rawPromiseRegistry,
          })
        : null,
    [
      display,
      project.preview,
      twistStore.rawAssetCards,
      twistStore.rawEpisodes,
      twistStore.rawOutline,
      twistStore.rawPromiseRegistry,
      twistStore.sceneGraph,
    ],
  );
  useEffect(() => {
    setEditingSubject(false);
    setSubjectError(false);
  }, [displayId]);
  const arrangementController = useMemo<PromiseDraftController>(
    () => ({
      ...controller,
      previewArrangement(id: string) {
        controller.previewArrangement(id);
        controller.closeEditor();
      },
    }),
    [controller],
  );
  if (!display || !model.rows.some((item) => item.id === display.id)) return null;
  const draft = ownDraft(project.subjects, display.id);
  const arrangement = project.editorId
    ? ownDraft(project.arrangements, project.editorId)
    : undefined;
  const canEdit = model.authorPlans && !project.sourceChanged && !readOnly;
  const activeTab = !model.authorPlans && tab === 'plan' ? 'overview' : tab;
  const control = display.subject;
  const readableSource = formatPromiseSourceLabel(display.sourceLabel, t);
  const progressDisplay = (() => {
    const stageLabel = t(display.progress.stage);
    const fulfillmentLabel = t(display.progress.fulfillment);
    const coverageLabel = t(
      display.progress.coverage === 'unknown' ? 'unknown' : display.progress.coverage,
    );
    const allUnverified =
      display.progress.stage === 'unknown' &&
      display.progress.fulfillment === 'unknown' &&
      display.progress.coverage === 'unknown' &&
      display.progress.extent !== 'lower-bound';
    if (allUnverified) {
      return { primary: t('progressUnverifiedHint'), secondary: '' };
    }
    const primary = [...new Set([stageLabel, fulfillmentLabel])].join(t('separator'));
    const secondaryParts = [
      coverageLabel !== stageLabel && coverageLabel !== fulfillmentLabel ? coverageLabel : null,
      display.progress.extent === 'lower-bound' ? t('lower-bound') : null,
    ].filter((part): part is string => Boolean(part));
    return { primary, secondary: secondaryParts.join(t('separator')) };
  })();
  return (
    <DetailPane
      open={retained.open}
      onExited={retained.onExited}
      onClose={() => controller.close()}
      label={t('detail')}
      closeLabel={t('close')}
      resizeLabel={t('resize')}
      width={width}
      onResize={(delta) => setWidth((previous) => Math.min(520, Math.max(320, previous + delta)))}
      className="closure-foreshadow-detail"
      title={display.subject.title}
      meta={
        readableSource
          ? `${t(display.disposition)}${t('separator')}${readableSource}`
          : t(display.disposition)
      }
      tabs={[
        { value: 'overview', label: t('overview') },
        { value: 'evidence', label: t('evidence') },
        ...(model.authorPlans ? [{ value: 'plan' as const, label: t('plan') }] : []),
      ]}
      selectedTab={activeTab}
      onTabSelect={setTab}
      tabsLabel={t('detail')}
      actions={
        canEdit ? (
          <Menu positioning="below-end">
            <MenuTrigger disableButtonEnhancement>
              <Button size="small" appearance="subtle" aria-label={t('more')}>
                {t('more')}
              </Button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem
                  onClick={() => {
                    controller.editSubject(display.id);
                    setEditingSubject(true);
                    setTab('overview');
                  }}
                >
                  {t('editSubject')}
                </MenuItem>
                {control.status === 'open' && (
                  <MenuItem
                    onClick={() =>
                      controller.previewControl(display.id, control.paused ? 'resume' : 'pause')
                    }
                  >
                    {t(control.paused ? 'resume' : 'pause')}
                  </MenuItem>
                )}
                {control.status === 'open' && (
                  <MenuItem onClick={() => controller.previewControl(display.id, 'close')}>
                    {t('closeControl')}
                  </MenuItem>
                )}
                {control.status !== 'abandoned' && (
                  <MenuItem onClick={() => controller.previewControl(display.id, 'abandon')}>
                    {t('abandon')}
                  </MenuItem>
                )}
                {control.status !== 'open' && (
                  <MenuItem onClick={() => controller.previewControl(display.id, 'reopen')}>
                    {t('reopen')}
                  </MenuItem>
                )}
              </MenuList>
            </MenuPopover>
          </Menu>
        ) : undefined
      }
    >
      <div className="closure-foreshadow__detail-content">
        {display.localPreview && (
          <div className="closure-foreshadow__actions" data-promise-uncommitted-preview="true">
            <Badge appearance="filled" color="warning">
              {t('local')}
            </Badge>
            {model.authorPlans && !readOnly && <small>{t('commitHelp')}</small>}
          </div>
        )}
        {model.authorPlans && !readOnly && (
          <PromiseDraftRecovery project={project} controller={controller} t={t} />
        )}
        {activeTab === 'overview' && (
          <>
            {twistAudit?.isTwist && <TwistFairnessCard audit={twistAudit} readOnly={readOnly} />}
            <section>
              <h3>{t('progress')}</h3>
              <p>{progressDisplay.primary}</p>
              {progressDisplay.secondary && <p>{progressDisplay.secondary}</p>}
            </section>
            <section>
              <h3>{t('expectation')}</h3>
              <p>{display.subject.summary}</p>
            </section>
            {model.authorPlans && (
              <>
                <section>
                  <h3>{t('payoff')}</h3>
                  <p>{display.subject.payoffExpectation || t('unknown')}</p>
                </section>
                <section>
                  <h3>{t('localInstruction')}</h3>
                  {display.arrangements.length ? (
                    display.arrangements.map((plan) => (
                      <p key={plan.arrangement.id}>{plan.arrangement.note || t('unknown')}</p>
                    ))
                  ) : (
                    <p>{t('noPlans')}</p>
                  )}
                </section>
              </>
            )}
            {canEdit && editingSubject && draft && (
              <form
                className="closure-foreshadow__form"
                aria-label={t('editSubject')}
                onSubmit={(event) => event.preventDefault()}
              >
                <Field label={t('name')} required>
                  <Input
                    maxLength={200}
                    value={draft.value.title}
                    onChange={(_, data) => {
                      controller.changeSubject(display.id, { title: data.value });
                      setSubjectError(false);
                    }}
                  />
                </Field>
                <Field label={t('expectation')}>
                  <Textarea
                    value={draft.value.summary}
                    onChange={(_, data) =>
                      controller.changeSubject(display.id, { summary: data.value })
                    }
                  />
                </Field>
                <Field label={t('payoff')}>
                  <Textarea
                    value={draft.value.payoffExpectation}
                    onChange={(_, data) =>
                      controller.changeSubject(display.id, { payoffExpectation: data.value })
                    }
                  />
                </Field>
                {subjectError && <p role="alert">{t('invalidSubject')}</p>}
                <div className="closure-foreshadow__actions">
                  <Button
                    type="button"
                    appearance="primary"
                    onClick={() => {
                      if (!draft.value.title.trim() || draft.value.title.length > 200) {
                        setSubjectError(true);
                        return;
                      }
                      controller.previewSubject(display.id);
                      setSubjectError(false);
                      setEditingSubject(false);
                    }}
                  >
                    {t('apply')}
                  </Button>
                  <Button
                    type="button"
                    onClick={() => {
                      setSubjectError(false);
                      setEditingSubject(false);
                    }}
                  >
                    {t('cancelEdit')}
                  </Button>
                </div>
              </form>
            )}
          </>
        )}
        {activeTab === 'evidence' && (
          <>
            {!display.occurrences.length && (
              <p>{display.progress.coverage === 'complete' ? t('unplanted') : t('noEvidence')}</p>
            )}
            {display.occurrences.map((occurrence) => {
              const action = sourceActions?.get(occurrence.id);
              const locating = action && location?.action === action ? location : null;
              const link = display.arrangementLinks.find(
                (item) => item.occurrenceId === occurrence.id,
              );
              return (
                <section
                  key={occurrence.id}
                  data-occurrence-id={occurrence.id}
                  className="closure-foreshadow__record"
                >
                  <h3>
                    {model.chapters.find((chapter) => chapter.id === occurrence.episodeId)?.title ??
                      occurrence.episodeId}
                    {t('separator')}
                    {t(occurrence.kind === 'payoff' ? 'payoffKind' : occurrence.kind)}
                  </h3>
                  <p>{occurrence.note}</p>
                  <p>
                    {t('source')}
                    {t('separator')}
                    {occurrence.groundingRef.sourceRef.sourceId}
                    {t('separator')}
                    {occurrence.groundingRef.sourceRef.revision}
                  </p>
                  <p>
                    {occurrence.groundingRef.span.bodyStart}
                    {t('range')}
                    {occurrence.groundingRef.span.bodyEnd}
                  </p>
                  {link && (
                    <p>
                      {t('reference')}
                      {t('separator')}
                      {link.arrangementId}
                      {t('separator')}
                      {link.status === 'unresolved' ? t('unresolved') : t('referencePresent')}
                    </p>
                  )}
                  <Button
                    size="small"
                    disabled={!action || locating?.pending}
                    onClick={() => {
                      if (action) void locate(action);
                    }}
                    title={!action ? t('locateUnavailable') : undefined}
                  >
                    {locating?.pending ? t('locating') : (action?.label ?? t('locate'))}
                  </Button>
                  {locating?.error && (
                    <MessageBar intent="error" layout="multiline">
                      <MessageBarBody>
                        {t('locateFailed')}
                        {t('separator')}
                        {locating.error}
                      </MessageBarBody>
                    </MessageBar>
                  )}
                </section>
              );
            })}
            {!!(display.history.length || display.legacyCount) && (
              <Collapsible header={t('history')}>
                {display.history.map((occurrence) => (
                  <p key={occurrence.id} data-history-id={occurrence.id}>
                    {occurrence.id}
                    {t('separator')}
                    {occurrence.episodeId}
                    {t('separator')}
                    {occurrence.groundingRef.sourceRef.revision}
                    {t('separator')}
                    {t('unknown')}
                  </p>
                ))}
                {!!display.legacyCount && (
                  <p>
                    {t('legacy')}
                    {t('separator')}
                    {display.legacyCount}
                  </p>
                )}
              </Collapsible>
            )}
          </>
        )}
        {model.authorPlans && activeTab === 'plan' && (
          <>
            {display.arrangements.map(({ arrangement: plan, binding }) => (
              <section
                key={plan.id}
                data-arrangement-id={plan.id}
                className="closure-foreshadow__record"
              >
                <h3>
                  {model.chapters.find((chapter) => chapter.id === plan.episodeId)?.title ??
                    plan.episodeId}
                  {t('separator')}
                  {t(plan.kind === 'payoff' ? 'payoffKind' : plan.kind)}
                </h3>
                <p>
                  {t(binding)}
                  {plan.sceneRef
                    ? ` · ${model.scenes.find((scene) => scene.id === plan.sceneRef)?.title ?? plan.sceneRef}`
                    : ''}
                </p>
                <p>{plan.note}</p>
                {canEdit && (
                  <div className="closure-foreshadow__actions">
                    <Button
                      size="small"
                      onClick={() => controller.editArrangement(plan.id, display.id)}
                    >
                      {t('edit')}
                    </Button>
                    <Button size="small" onClick={() => controller.removeArrangement(plan.id)}>
                      {t('remove')}
                    </Button>
                  </div>
                )}
              </section>
            ))}
            {!display.arrangements.length && <p>{t('noPlans')}</p>}
            {canEdit && (
              <Button onClick={() => controller.editArrangement(newId(), display.id)}>
                {t('addPlan')}
              </Button>
            )}
            {canEdit && arrangement?.value.promiseId === display.id && (
              <PromiseArrangementEditor
                key={arrangement.value.id}
                value={arrangement.value}
                controller={arrangementController}
                chapters={model.chapters}
                scenes={model.scenes}
                t={t}
              />
            )}
          </>
        )}
      </div>
    </DetailPane>
  );
}
