import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Button, Field, FluentIcon, Input } from '../../shared/components/fluent';
import { locatePromiseOccurrence } from '../../shared/api/promiseWorkspace';
import { buildPromiseUiModel, promiseReadStamp } from './promiseUiModel';
import type { PromiseRead } from './promiseUiModel';
import type { PromiseDraftController } from './promiseDraftState';
import { useI18n } from '../../shared/i18n/useI18n';
import type { PromiseText } from './promiseMessages';
import { ForeshadowList } from './ForeshadowList';
import type { PromiseScopeControl } from './ForeshadowList';
import { PromiseDetailPane, PromiseDraftRecovery } from './PromiseDetailPane';
import type { PromiseCommitControl, PromiseSourceActions } from './PromiseDetailPane';
import { ForeshadowSceneMarkers } from './ForeshadowSceneMarkers';

/** Finite renderer view; persistence is supplied by its author session host. */
export function ForeshadowWorkspace({
  projectKey,
  read,
  controller,
  locale = 'zh-CN',
  onRetry,
  sourceActions,
  markerSceneId,
  scopeControl,
  commitControl,
  hostedInStructure = false,
  readOnly = false,
  creationOpen,
  onCreationOpenChange,
  newId = () => crypto.randomUUID(),
}: {
  projectKey: string;
  read: PromiseRead;
  controller: PromiseDraftController;
  locale?: string;
  onRetry?: () => void;
  sourceActions?: PromiseSourceActions;
  markerSceneId?: string;
  scopeControl?: PromiseScopeControl;
  commitControl?: PromiseCommitControl;
  hostedInStructure?: boolean;
  readOnly?: boolean;
  creationOpen?: boolean;
  onCreationOpenChange?: (open: boolean) => void;
  newId?: () => string;
}) {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const [creationByProject, setCreationByProject] = useState<
    Record<string, { open: boolean; title: string }>
  >({});
  const creation = Object.hasOwn(creationByProject, projectKey)
    ? creationByProject[projectKey]
    : { open: false, title: '' };
  const isCreationOpen = creationOpen !== undefined ? creationOpen : creation.open;
  const changeCreation = (patch: Partial<typeof creation>) => {
    if (patch.open !== undefined) onCreationOpenChange?.(patch.open);
    setCreationByProject((previous) => ({
      ...previous,
      [projectKey]: {
        ...(Object.hasOwn(previous, projectKey)
          ? previous[projectKey]
          : { open: false, title: '' }),
        ...patch,
      },
    }));
  };
  const { t: i18nT } = useI18n(locale);
  const t = useMemo<PromiseText>(() => (key) => i18nT(`structure.promise.${key}`), [i18nT]);
  useEffect(() => {
    if (read.status === 'available') {
      const base = buildPromiseUiModel(read);
      if (base.registry) controller.enterProject(projectKey, base.registry, promiseReadStamp(read));
      else controller.leaveProject();
    } else if (controller.getSnapshot().projectKey !== null) controller.leaveProject();
    // Supplied capture/scope/selection changes retire input checkpoints; this creates no qualification.
  }, [projectKey, read, controller]);
  const project = snapshot.projectKey === projectKey ? snapshot.project : undefined;
  const model = useMemo(
    () => buildPromiseUiModel(read, project?.preview, project?.previewBaseline),
    [read, project?.preview, project?.previewBaseline],
  );
  const selected =
    model.status === 'available'
      ? (model.rows.find((row) => row.id === project?.selectedId) ?? null)
      : null;
  const occurrenceActions = useMemo<PromiseSourceActions | undefined>(() => {
    if (sourceActions) return sourceActions;
    if (
      read.status !== 'available' ||
      !read.authorPlans ||
      read.projection ||
      !read.authorSource ||
      !read.authorProgress
    )
      return undefined;
    const expectedSource = read.authorSource;
    return new Map(
      read.authorProgress.entries.flatMap((entry) =>
        entry.occurrences.map(
          (occurrence) =>
            [
              occurrence.id,
              {
                locate: () =>
                  locatePromiseOccurrence({
                    projectDir: projectKey,
                    expectedSource,
                    promiseId: entry.subject.id,
                    occurrenceId: occurrence.id,
                  }),
              },
            ] as const,
        ),
      ),
    );
  }, [projectKey, read, sourceActions]);
  const canCreate =
    !readOnly &&
    !!project &&
    !project.sourceChanged &&
    model.status === 'available' &&
    model.authorPlans &&
    read.status === 'available' &&
    !read.projection;
  const showStandaloneActions = !hostedInStructure && !readOnly;
  const standaloneActions =
    showStandaloneActions && (canCreate || (project && model.authorPlans)) ? (
      <>
        {canCreate && (
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="add" />}
            onClick={() => changeCreation({ open: !isCreationOpen })}
          >
            {t('addSubject')}
          </Button>
        )}
        {project && model.authorPlans && (
          <>
            <Button
              size="small"
              appearance="subtle"
              disabled={
                !project.inverses.length ||
                project.sourceChanged ||
                commitControl?.state === 'saving'
              }
              onClick={() => controller.undoPreview()}
            >
              {t('undo')}
            </Button>
            <Button
              size="small"
              appearance={commitControl?.canCommit ? 'primary' : 'subtle'}
              disabled={!commitControl?.canCommit}
              onClick={commitControl?.onCommit}
              title={!commitControl ? t('commitUnavailable') : undefined}
            >
              {t(commitControl?.state === 'saving' ? 'saving' : 'commit')}
            </Button>
          </>
        )}
      </>
    ) : undefined;

  return (
    <div
      className="closure-detail-host closure-foreshadow"
      data-detail-open={selected ? 'true' : undefined}
    >
      <div className="closure-foreshadow__main">
        <ForeshadowList
          key={`${projectKey}:${snapshot.epoch}`}
          model={model}
          selectedId={project?.selectedId ?? null}
          onSelect={(id) => {
            if (project) controller.select(id);
          }}
          onRetry={onRetry}
          scopeControl={scopeControl}
          t={t}
          extra={standaloneActions}
        />
        {!readOnly && project && model.authorPlans && !selected && (
          <PromiseDraftRecovery project={project} controller={controller} t={t} />
        )}
        {canCreate && isCreationOpen && (
          <form className="closure-foreshadow__create" onSubmit={(event) => event.preventDefault()}>
            <Field label={t('name')} required>
              <Input
                maxLength={200}
                value={creation.title}
                onChange={(_, data) => changeCreation({ title: data.value })}
              />
            </Field>
            <Button
              type="button"
              disabled={!creation.title.trim() || creation.title.trim().length > 200}
              onClick={() => {
                controller.createSubject(newId(), creation.title);
                changeCreation({ title: '', open: false });
              }}
            >
              {t('create')}
            </Button>
          </form>
        )}
        {markerSceneId && (
          <ForeshadowSceneMarkers
            rows={model.rows}
            sceneId={markerSceneId}
            onSelect={(id) => {
              if (project) controller.select(id);
            }}
            t={t}
          />
        )}
      </div>
      {project && (
        <PromiseDetailPane
          key={`${projectKey}:${snapshot.epoch}`}
          row={selected}
          model={model}
          project={project}
          controller={controller}
          sourceActions={occurrenceActions}
          commitControl={commitControl}
          readOnly={readOnly}
          newId={newId}
          t={t}
        />
      )}
    </div>
  );
}
