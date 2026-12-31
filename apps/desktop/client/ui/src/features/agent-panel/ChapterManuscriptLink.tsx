import { useEffect, useMemo, useRef, useState } from 'react';
import { sourceLifecycleRefSchema } from '@closure/shared-contracts';
import { Button } from '../../shared/components/fluent';
import { readSourceDetails } from '../../shared/api/sourceLifecycle';
import { readFile } from '../../shared/api/filesystem';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { chapterManuscriptPath, openWriting } from '../editor/openWriting';
import { chapterResultState } from './ChapterResultStatus';
import {
  bindManuscriptReturn,
  captureManuscriptNavigation,
  captureManuscriptOrigin,
  inspectionOriginCurrent,
  manuscriptCardTarget,
  openManuscriptInspection,
  type ManuscriptCardContext,
  type ManuscriptInspectionFailure,
} from '../writing/manuscriptInspection';
import { InlineNotice } from '../../shared/components/feedback';

type Result = Parameters<typeof chapterResultState>[0];
type ReadOperation = { owner: object; retired: boolean };
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function manuscriptTarget(
  result: Result,
  state: Pick<ReturnType<typeof useAppStore.getState>, 'currentProject' | 'novelChapters'>,
) {
  if (chapterResultState(result) !== 'saved') return null;
  const meta = record(result.metadata);
  const evidence = record(record(meta?.nativeLeafDisposition)?.evidence);
  const operation = record(evidence?.operation);
  const project = state.currentProject;
  const chapter = state.novelChapters.find((item) => item.id === meta?.chapterId);
  const relativePath = meta?.relativePath;
  if (
    !project?.projectId ||
    operation?.projectPath !== project.path ||
    evidence?.kind !== 'native-chapter-source-mutation' ||
    !chapter ||
    typeof relativePath !== 'string' ||
    relativePath.includes('\\') ||
    relativePath.includes(':') ||
    relativePath.split('/').some((part) => !part || part === '.' || part === '..') ||
    chapter.sections.find((section) => section.contentFile)?.contentFile !== relativePath ||
    !Array.isArray(meta?.sourceObservations) ||
    meta.sourceObservations.length > 32
  )
    return null;
  const refs = meta.sourceObservations
    .map((value) => sourceLifecycleRefSchema.safeParse(value))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []))
    .filter(
      (ref) =>
        ref.domain === 'chapter-file' &&
        ref.sourceId === chapter.id &&
        ref.work.namespace === 'project' &&
        ref.work.registryId === project.projectId &&
        ref.clock === 'chapter-file-sha' &&
        ref.revision &&
        ref.locator?.kind === 'chapter-file' &&
        ref.locator.key === relativePath,
    );
  return refs.length === 1 ? { project, chapter, ref: refs[0]!, relativePath } : null;
}

/** Existing manuscript navigation only; never starts or resumes writing. */
export function ChapterManuscriptLink({
  result,
  context,
  inspectionOnly = false,
}: {
  result: Result;
  context?: ManuscriptCardContext;
  inspectionOnly?: boolean;
}) {
  const currentProject = useAppStore((state) => state.currentProject);
  const novelChapters = useAppStore((state) => state.novelChapters);
  const resolvedLocale = useAppStore((state) => state.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const target = inspectionOnly
    ? null
    : manuscriptTarget(result, { currentProject, novelChapters });
  const inspectionTarget = manuscriptCardTarget(result, context, currentProject);
  const targetKey = JSON.stringify([
    currentProject?.projectId,
    currentProject?.path,
    context?.sessionId,
    context?.entryId,
    context?.callId,
    inspectionOnly,
    target?.chapter.id,
    target?.relativePath,
    target?.ref,
    inspectionTarget,
  ]);
  const owner = useMemo(() => ({ result, targetKey }), [result, targetKey]);
  const [failure, setFailure] = useState<{
    owner: object;
    reason: ManuscriptInspectionFailure;
  } | null>(null);
  const [pending, setPending] = useState<ReadOperation | null>(null);
  const busy = pending?.owner === owner && !pending.retired;
  const active = useRef<ReadOperation | null>(null);
  const alive = useRef(false);
  const latest = useRef(owner);
  latest.current = owner;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (active.current) active.current.retired = true;
    };
  }, []);
  useEffect(
    () => () => {
      if (active.current?.owner === owner) active.current.retired = true;
    },
    [owner],
  );
  if (!target && !inspectionTarget)
    return context && (result.toolName ?? result.toolId) === 'write_chapter' ? (
      <div className="agent-tool-card-body">
        <span>{t('workbench.manuscript.unavailable')}</span>
      </div>
    ) : null;

  const begin = () => {
    if (active.current?.owner === owner && !active.current.retired) return null;
    const operation = { owner, retired: false };
    active.current = operation;
    setPending(operation);
    setFailure(null);
    return operation;
  };
  const owns = (operation: ReadOperation) =>
    alive.current &&
    !operation.retired &&
    latest.current === operation.owner &&
    active.current === operation;
  const finish = (operation: ReadOperation) => {
    if (active.current === operation) active.current = null;
    if (alive.current) setPending((value) => (value === operation ? null : value));
  };
  const open = async () => {
    if (!target) return;
    const operation = begin();
    if (!operation) return;
    const origin = captureManuscriptOrigin();
    const request = useAppStore.getState().requestManuscriptInspection();
    const navigation = captureManuscriptNavigation();
    const epoch = useAppStore.getState().manuscriptInspectionEpoch;
    let changed = false;
    const unchanged = () => {
      const fresh = manuscriptTarget(result, useAppStore.getState());
      return (
        owns(operation) &&
        navigation.isCurrent() &&
        !changed &&
        fresh?.project.path === target.project.path &&
        fresh.project.projectId === target.project.projectId &&
        fresh.relativePath === target.relativePath &&
        useAppStore.getState().manuscriptInspectionEpoch === epoch &&
        useAppStore.getState().manuscriptInspectionRequest === request &&
        (!origin || origin.isCurrent())
      );
    };
    const unsubscribe = useAppStore.subscribe(() => {
      if (!unchanged()) changed = true;
    });
    try {
      if (!unchanged()) return;
      const details = await readSourceDetails({
        projectPath: target.project.path,
        refs: [target.ref],
      });
      if (!unchanged()) return;
      const qualification = details.items[0]?.qualification;
      if (
        !qualification?.observed ||
        !['current', 'stale'].includes(qualification.status) ||
        qualification.observed.locator?.kind !== 'chapter-file' ||
        qualification.observed.locator.key !== target.relativePath
      ) {
        throw new Error('manuscript-source-unavailable');
      }
      const chapter = useAppStore
        .getState()
        .novelChapters.find((item) => item.id === target.chapter.id);
      if (!chapter) return;
      const path = chapterManuscriptPath(chapter, target.project.path);
      if (!path) return;
      if (!useAppStore.getState().openFiles.some((file) => file.path === path)) {
        const content = await readFile(path);
        if (!unchanged()) return;
        if (content == null) throw new Error('manuscript-file-unavailable');
        if (!useAppStore.getState().openFiles.some((file) => file.path === path)) {
          useAppStore
            .getState()
            .openFile(path, target.relativePath.split('/').pop()!, content, { activate: false });
        }
      }
      if (!unchanged()) return;
      // The already-open file makes openWriting's accepted navigation synchronous; capture its real generation.
      unsubscribe();
      navigation.dispose();
      const opened = openWriting(chapter, { requireExisting: true });
      const acceptedRequest = useAppStore.getState().manuscriptInspectionRequest;
      await opened;
      const fresh = useAppStore.getState();
      if (
        origin &&
        owns(operation) &&
        fresh.manuscriptInspectionRequest === acceptedRequest &&
        fresh.writingChapterId === chapter.id &&
        fresh.activePage === 'writing' &&
        fresh.mainView === 'page' &&
        inspectionOriginCurrent({
          target: {
            projectId: target.project.projectId!,
            projectPath: target.project.path,
            sessionId: origin.sessionId,
            chapterId: chapter.id,
          },
          origin,
        })
      ) {
        bindManuscriptReturn(origin, acceptedRequest);
        fresh.rememberSavedManuscriptReturn({
          target: {
            projectId: target.project.projectId!,
            projectPath: target.project.path,
            sessionId: origin.sessionId,
            chapterId: chapter.id,
          },
          origin,
        });
        fresh.setAgentExpanded(false);
      }
    } catch {
      if (unchanged())
        useToastStore.getState().showToast(t('workbench.chapterResult.openUnavailable'), 'warning');
    } finally {
      unsubscribe();
      navigation.dispose();
      if (origin && useAppStore.getState().savedManuscriptReturn?.origin !== origin)
        origin.dispose();
      finish(operation);
    }
  };
  const inspect = async () => {
    if (!inspectionTarget) return;
    const operation = begin();
    if (!operation) return;
    try {
      const read = await openManuscriptInspection(inspectionTarget, () => owns(operation));
      if (owns(operation) && read.status === 'unavailable' && read.reason !== 'superseded')
        setFailure({ owner, reason: read.reason });
    } finally {
      finish(operation);
    }
  };
  return (
    <div className="agent-tool-card-body">
      {inspectionTarget && (
        <Button
          appearance="transparent"
          size="small"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => {
            void inspect();
          }}
        >
          {t(busy ? 'workbench.manuscript.reading' : 'workbench.chapterResult.open')}
        </Button>
      )}
      {target && (
        <Button
          appearance="transparent"
          size="small"
          disabled={busy}
          onClick={() => {
            void open();
          }}
        >
          {t('workbench.manuscript.openSaved')}
        </Button>
      )}
      {failure?.owner === owner && (
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t(`workbench.manuscript.failure.${failure.reason}`)}
        </InlineNotice>
      )}
    </div>
  );
}
