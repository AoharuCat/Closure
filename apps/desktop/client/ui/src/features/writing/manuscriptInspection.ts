import { z } from 'zod';
import {
  currentChapterReviewSchema,
  currentChapterReviewUnavailableSchema,
  sourceLifecycleRefSchema,
} from '@closure/shared-contracts';
import { fetchAgentSession, readAgentNativeHistory } from '../../shared/api/agent';
import { useAppStore } from '../../shared/store/appStore';
import type {
  ManuscriptInspectionOrigin,
  ManuscriptInspectionTarget,
  SavedManuscriptReturn,
} from '../../shared/store/writingPageSlice';
import type { IncompleteChapterOutput } from '@closure/shared-contracts/contracts/chapter-review-presentation';
import { extractChainDraftView } from '../agent-panel/chainEnvelope';
import { isChainStubSession, sameProjectPath } from '../../shared/store/projectRunBusy';

const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const text = z.string().max(2_000_000);
const accept = z
  .object({ chapterId: id, runId: id, candidate: z.object({ content: text }).passthrough() })
  .passthrough();
const summary = z
  .object({
    runId: id.optional(),
    chapterId: id.optional(),
    status: id.optional(),
    draftText: text.optional(),
    draftContent: text.optional(),
    chapter_accept: accept.optional(),
  })
  .passthrough();
const detailsSchema = z
  .object({
    runId: id.optional(),
    chainRunId: id.optional(),
    chapterId: id.optional(),
    projectId: id.optional(),
    projectPath: id.optional(),
    sessionId: id.optional(),
    originalRequestId: id.optional(),
    revision: z.number().int().positive().safe().optional(),
    snapshotHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    summary: summary.optional(),
    candidate: accept.optional(),
    draftText: text.optional(),
    draftContent: text.optional(),
    findings: z.object({ chapterId: id.optional() }).passthrough().optional(),
    sourceObservations: z.array(sourceLifecycleRefSchema).max(32).optional(),
    nativeLeafDisposition: z
      .object({
        evidence: z
          .object({
            operation: z
              .object({
                projectPath: id,
                sessionId: id,
                originalRequestId: id,
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
type Details = z.infer<typeof detailsSchema>;
export type ManuscriptInspectionFailure =
  | 'unavailable'
  | 'no-text'
  | 'paused-unavailable'
  | 'no-current-projection'
  | 'identity'
  | 'malformed'
  | 'history-window'
  | 'history-unavailable'
  | 'read-failed'
  | 'superseded'
  | 'origin-unavailable';
export type ManuscriptInspectionRead =
  | {
      status: 'available';
      target: ManuscriptInspectionTarget;
      content: string;
      incompleteOutput?: IncompleteChapterOutput;
    }
  | { status: 'unavailable'; reason: ManuscriptInspectionFailure };
export type ManuscriptCardContext = { sessionId: string; entryId: string; callId: string };
const unavailable = (reason: ManuscriptInspectionFailure): ManuscriptInspectionRead => ({
  status: 'unavailable',
  reason,
});
const unique = (items: Array<string | undefined>) => [
  ...new Set(items.filter((item): item is string => item !== undefined)),
];
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nativeId = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === 'string' && value.length <= 32 && /^[1-9][0-9]*$/.test(value)
      ? value
      : null;
const runs = (value: Details) =>
  unique([
    value.runId,
    value.chainRunId,
    value.summary?.runId,
    value.candidate?.runId,
    value.summary?.chapter_accept?.runId,
  ]);
const chapters = (value: Details) =>
  unique([
    value.chapterId,
    value.summary?.chapterId,
    value.candidate?.chapterId,
    value.summary?.chapter_accept?.chapterId,
    value.findings?.chapterId,
  ]);
function draft(value: Details): string | undefined {
  return (
    value.candidate?.candidate.content ??
    value.summary?.chapter_accept?.candidate.content ??
    value.draftContent ??
    value.draftText ??
    value.summary?.draftText ??
    value.summary?.draftContent
  );
}
function matchesScope(
  value: Details,
  target: Pick<ManuscriptInspectionTarget, 'projectId' | 'projectPath' | 'sessionId'>,
): boolean {
  const operation = value.nativeLeafDisposition?.evidence?.operation;
  return (
    (value.projectId === undefined || value.projectId === target.projectId) &&
    (value.projectPath === undefined || sameProjectPath(value.projectPath, target.projectPath)) &&
    (value.sessionId === undefined || value.sessionId === target.sessionId) &&
    (!operation ||
      (sameProjectPath(operation.projectPath, target.projectPath) &&
        operation.sessionId === target.sessionId)) &&
    (!operation ||
      value.originalRequestId === undefined ||
      operation.originalRequestId === value.originalRequestId) &&
    (value.sourceObservations ?? []).every(
      (ref) => ref.work.namespace !== 'project' || ref.work.registryId === target.projectId,
    )
  );
}

/** Card metadata is an affordance only. Text is read again from the selected native record. */
export function manuscriptCardTarget(
  result: { toolName?: string; toolId?: string; metadata?: unknown },
  context: ManuscriptCardContext | undefined,
  project: { projectId?: string; path: string } | null,
): ManuscriptInspectionTarget | null {
  if (
    (result.toolName ?? result.toolId) !== 'write_chapter' ||
    !context ||
    !project?.projectId ||
    !id.safeParse(context.sessionId).success ||
    !nativeId(context.entryId) ||
    !id.safeParse(context.callId).success
  )
    return null;
  const parsed = detailsSchema.safeParse(result.metadata);
  if (!parsed.success) return null;
  const value = parsed.data;
  if (value.summary?.status === 'running') return null;
  const runIds = runs(value),
    chapterIds = chapters(value);
  if (
    runIds.length !== 1 ||
    chapterIds.length > 1 ||
    (value.revision === undefined) !== (value.snapshotHash === undefined)
  )
    return null;
  const base = {
    projectId: project.projectId,
    projectPath: project.path,
    sessionId: context.sessionId,
    runId: runIds[0]!,
    chapterId: chapterIds[0] ?? '',
    ...((value.originalRequestId ??
    value.nativeLeafDisposition?.evidence?.operation?.originalRequestId)
      ? {
          originalRequestId:
            value.originalRequestId ??
            value.nativeLeafDisposition?.evidence?.operation?.originalRequestId,
        }
      : {}),
    ...(value.sourceObservations ? { sourceObservations: value.sourceObservations } : {}),
    ...(value.revision === undefined
      ? {}
      : { revision: value.revision, snapshotHash: value.snapshotHash }),
  };
  if (!matchesScope(value, base)) return null;
  if (value.summary?.status === 'paused') return { ...base, kind: 'paused' };
  if (chapterIds.length !== 1 || !draft(value)?.trim()) return null;
  return { ...base, kind: 'native-result', entryId: context.entryId, callId: context.callId };
}

/** Existing generic history may ensure its native host. This is not a passive database read. */
export async function readManuscriptInspection(
  target: ManuscriptInspectionTarget,
  isCurrent: () => boolean,
): Promise<ManuscriptInspectionRead> {
  try {
    if (!isCurrent()) return unavailable('superseded');
    // getAgentSession is unknown on the bridge; only the projection below is treated as typed.
    const session: unknown = await fetchAgentSession(target.sessionId, target.projectPath);
    if (!isCurrent()) return unavailable('superseded');
    if (
      !object(session) ||
      session.id !== target.sessionId ||
      (session.sessionRole !== undefined &&
        session.sessionRole !== null &&
        session.sessionRole !== 'primary') ||
      isChainStubSession(session as { agentName?: string }) ||
      (session.parentId !== undefined && session.parentId !== null) ||
      (session.projectPath !== undefined &&
        (typeof session.projectPath !== 'string' ||
          !sameProjectPath(session.projectPath, target.projectPath))) ||
      (session.projectId !== undefined && session.projectId !== target.projectId)
    )
      return unavailable('identity');
    if (target.kind === 'paused') {
      if (session.currentChapterReview != null && session.currentChapterReviewUnavailable != null)
        return unavailable('malformed');
      if (session.currentChapterReview == null) {
        if (session.currentChapterReviewUnavailable == null)
          return unavailable('no-current-projection');
        const missing = currentChapterReviewUnavailableSchema.safeParse(
          session.currentChapterReviewUnavailable,
        );
        if (!missing.success) return unavailable('malformed');
        return unavailable(
          sameProjectPath(missing.data.projectPath, target.projectPath) &&
            missing.data.sessionId === target.sessionId &&
            missing.data.runId === target.runId
            ? 'paused-unavailable'
            : 'identity',
        );
      }
      const parsed = currentChapterReviewSchema.safeParse(session.currentChapterReview);
      if (!parsed.success) return unavailable('malformed');
      const value = parsed.data;
      if (
        !sameProjectPath(value.projectPath, target.projectPath) ||
        value.sessionId !== target.sessionId ||
        value.runId !== target.runId ||
        (target.chapterId !== '' && value.chapterId !== target.chapterId) ||
        (target.revision !== undefined &&
          (value.revision !== target.revision || value.snapshotHash !== target.snapshotHash))
      )
        return unavailable('identity');
      const incompleteOutput =
        'incompleteOutput' in value.summary ? value.summary.incompleteOutput : undefined;
      const content = incompleteOutput
        ? extractChainDraftView(incompleteOutput.rawContent).text
        : 'draftContent' in value.summary
          ? value.summary.draftContent
          : undefined;
      if (!content?.trim()) return unavailable('no-text');
      if (content.length > 2_000_000) return unavailable('malformed');
      // This DTO establishes the current checkpoint, not the card's operation or source observations.
      return {
        status: 'available',
        target: {
          kind: 'paused',
          projectId: target.projectId,
          projectPath: value.projectPath,
          sessionId: value.sessionId,
          runId: value.runId,
          chapterId: value.chapterId,
          revision: value.revision,
          snapshotHash: value.snapshotHash,
          at: value.at,
        },
        content,
        ...(incompleteOutput ? { incompleteOutput } : {}),
      };
    }
    let cursor: string | undefined;
    let conversation: string | undefined;
    const cursors = new Set<string>(),
      entries = new Set<string>();
    for (let page = 0; page < 5; page += 1) {
      const result: unknown = await readAgentNativeHistory(target.sessionId, cursor);
      if (!isCurrent()) return unavailable('superseded');
      if (!object(result) || result.status !== 'ok') return unavailable('history-unavailable');
      if (
        result.sessionId !== target.sessionId ||
        typeof result.conversationId !== 'string' ||
        !nativeId(result.conversationId) ||
        (conversation !== undefined && conversation !== result.conversationId)
      )
        return unavailable('identity');
      conversation = result.conversationId;
      if (!Array.isArray(result.entries) || result.entries.length > 100)
        return unavailable('malformed');
      let selected: Record<string, unknown> | undefined;
      for (const entry of result.entries) {
        if (
          !object(entry) ||
          typeof entry.entryId !== 'string' ||
          !object(entry.raw) ||
          entries.has(entry.entryId) ||
          nativeId(entry.raw.id) !== entry.entryId ||
          nativeId(entry.raw.conversationId) !== conversation
        )
          return unavailable('identity');
        entries.add(entry.entryId);
        if (entry.entryId === target.entryId) selected = entry.raw;
      }
      if (selected) {
        if (
          selected.kind !== 'pi.tool-result' ||
          !Array.isArray(selected.model) ||
          selected.model.length !== 1
        )
          return unavailable('malformed');
        const model: unknown = selected.model[0];
        if (
          !object(model) ||
          model.role !== 'toolResult' ||
          model.toolName !== 'write_chapter' ||
          model.toolCallId !== target.callId
        )
          return unavailable('identity');
        const parsed = detailsSchema.safeParse(model.details);
        if (!parsed.success) return unavailable('malformed');
        const value = parsed.data;
        if ((value.revision === undefined) !== (value.snapshotHash === undefined))
          return unavailable('malformed');
        if (value.summary?.status === 'running') return unavailable('unavailable');
        if (
          !matchesScope(value, target) ||
          runs(value).length !== 1 ||
          runs(value)[0] !== target.runId ||
          chapters(value).length !== 1 ||
          chapters(value)[0] !== target.chapterId ||
          (target.originalRequestId !== undefined &&
            (value.originalRequestId ??
              value.nativeLeafDisposition?.evidence?.operation?.originalRequestId) !==
              target.originalRequestId) ||
          (target.sourceObservations !== undefined &&
            JSON.stringify(value.sourceObservations) !== JSON.stringify(target.sourceObservations))
        )
          return unavailable('identity');
        if (
          target.revision !== undefined &&
          (value.revision !== target.revision || value.snapshotHash !== target.snapshotHash)
        )
          return unavailable('identity');
        const content = draft(value);
        if (!content?.trim()) return unavailable('no-text');
        const originalRequestId =
          value.originalRequestId ??
          value.nativeLeafDisposition?.evidence?.operation?.originalRequestId;
        return {
          status: 'available',
          target: {
            ...target,
            ...(originalRequestId ? { originalRequestId } : {}),
            ...(value.sourceObservations ? { sourceObservations: value.sourceObservations } : {}),
            ...(value.revision === undefined
              ? {}
              : { revision: value.revision, snapshotHash: value.snapshotHash }),
          },
          content,
        };
      }
      if (result.nextCursor === undefined) return unavailable('unavailable');
      if (
        typeof result.nextCursor !== 'string' ||
        !result.nextCursor ||
        result.nextCursor.length > 4096 ||
        cursors.has(result.nextCursor)
      )
        return unavailable('malformed');
      cursor = result.nextCursor;
      cursors.add(cursor);
    }
    return unavailable('history-window');
  } catch {
    return unavailable(isCurrent() ? 'read-failed' : 'superseded');
  }
}

export function captureManuscriptOrigin(): ManuscriptInspectionOrigin | null {
  const state = useAppStore.getState();
  if (!state.agentSessionId || state.agentViewReadonly) return null;
  const input = document.querySelector<HTMLTextAreaElement>(
    '.agent-input-area .agent-input-textarea',
  );
  let retired = false;
  const sameScope = () => {
    const fresh = useAppStore.getState();
    return (
      fresh.manuscriptInspectionEpoch === state.manuscriptInspectionEpoch &&
      sameProjectPath(fresh.currentProject?.path, state.currentProject?.path) &&
      fresh.currentProject?.projectId === state.currentProject?.projectId &&
      fresh.agentSessionId === state.agentSessionId &&
      !fresh.agentViewReadonly &&
      (!input || input.isConnected)
    );
  };
  const unsubscribe = useAppStore.subscribe(() => {
    if (!sameScope()) retired = true;
  });
  return {
    projectEpoch: state.manuscriptInspectionEpoch,
    sessionId: state.agentSessionId,
    activePage: state.activePage,
    mainView: state.mainView,
    agentPanelOpen: state.agentPanelOpen,
    agentExpanded: state.agentExpanded,
    isCurrent: () => !retired && sameScope(),
    dispose: unsubscribe,
    restoreFocus: () => {
      if (!input?.isConnected) return;
      const start = input.selectionStart,
        end = input.selectionEnd,
        direction = input.selectionDirection;
      input.focus({ preventScroll: true });
      input.setSelectionRange(start, end, direction ?? 'none');
    },
  };
}
export function inspectionOriginCurrent(selection: SavedManuscriptReturn): boolean {
  const state = useAppStore.getState();
  return (
    state.currentProject?.projectId === selection.target.projectId &&
    sameProjectPath(state.currentProject.path, selection.target.projectPath) &&
    state.manuscriptInspectionEpoch === selection.origin.projectEpoch &&
    state.agentSessionId === selection.origin.sessionId &&
    !state.agentViewReadonly &&
    selection.origin.isCurrent()
  );
}

/** A navigation away and back still retires this particular read/return/focus lifetime. */
export function captureManuscriptNavigation() {
  const state = useAppStore.getState();
  let retired = false;
  const sameNavigation = () => {
    const fresh = useAppStore.getState();
    return (
      fresh.activePage === state.activePage &&
      fresh.mainView === state.mainView &&
      fresh.activeFilePath === state.activeFilePath &&
      fresh.writingChapterId === state.writingChapterId &&
      fresh.writingView === state.writingView
    );
  };
  const unsubscribe = useAppStore.subscribe(() => {
    if (!sameNavigation()) retired = true;
  });
  return { isCurrent: () => !retired && sameNavigation(), dispose: unsubscribe };
}

/** Bind the bookmark only after its own intended navigation has actually been accepted. */
export function bindManuscriptReturn(origin: ManuscriptInspectionOrigin, request: number) {
  const navigation = captureManuscriptNavigation();
  const disposeScope = origin.dispose;
  origin.acceptedRequest = request;
  origin.returnIsCurrent = navigation.isCurrent;
  origin.dispose = () => {
    navigation.dispose();
    disposeScope();
  };
}

/** No navigation until actual text resolves. A later click or any scope transition wins. */
export async function openManuscriptInspection(
  target: ManuscriptInspectionTarget,
  callerCurrent: () => boolean = () => true,
): Promise<ManuscriptInspectionRead> {
  const origin = captureManuscriptOrigin();
  if (!origin) return unavailable('origin-unavailable');
  if (origin.sessionId !== target.sessionId) {
    origin.dispose();
    return unavailable('origin-unavailable');
  }
  const request = useAppStore.getState().requestManuscriptInspection();
  const navigation = captureManuscriptNavigation();
  let retired = false;
  const current = () =>
    !retired &&
    callerCurrent() &&
    navigation.isCurrent() &&
    inspectionOriginCurrent({ target, origin }) &&
    useAppStore.getState().manuscriptInspectionRequest === request;
  const unsubscribe = useAppStore.subscribe(() => {
    if (!current()) retired = true;
  });
  try {
    const result = await readManuscriptInspection(target, current);
    if (!current()) return unavailable('superseded');
    if (result.status !== 'available') return result;
    // The pending guard ends here; our resolved navigation has a separate return lifetime.
    unsubscribe();
    navigation.dispose();
    const state = useAppStore.getState();
    state.showManuscriptInspection({ ...result, origin }, request);
    if (useAppStore.getState().manuscriptInspection?.origin !== origin)
      return unavailable('superseded');
    state.setAgentExpanded(false);
    state.setActivePage('writing');
    bindManuscriptReturn(origin, request);
    return result;
  } finally {
    unsubscribe();
    navigation.dispose();
    if (useAppStore.getState().manuscriptInspection?.origin !== origin) origin.dispose();
  }
}

export function returnFromManuscriptInspection(selection: SavedManuscriptReturn): boolean {
  if (
    !inspectionOriginCurrent(selection) ||
    !selection.origin.returnIsCurrent?.() ||
    useAppStore.getState().manuscriptInspectionRequest !== selection.origin.acceptedRequest ||
    (useAppStore.getState().manuscriptInspection !== selection &&
      useAppStore.getState().savedManuscriptReturn !== selection)
  )
    return false;
  const state = useAppStore.getState();
  selection.origin.returnRequested = true;
  state.clearManuscriptInspection();
  selection.origin.returnRequest = useAppStore.getState().manuscriptInspectionRequest;
  state.setActivePage(selection.origin.activePage);
  state.setMainView(selection.origin.mainView);
  state.setAgentPanelOpen(selection.origin.agentPanelOpen);
  state.setAgentExpanded(selection.origin.agentExpanded);
  const navigation = captureManuscriptNavigation();
  let retired = false;
  const focusBeforeFrame = document.activeElement;
  const current = () =>
    !retired &&
    navigation.isCurrent() &&
    inspectionOriginCurrent(selection) &&
    useAppStore.getState().manuscriptInspectionRequest === selection.origin.returnRequest;
  const cleanup = () => {
    unsubscribe();
    navigation.dispose();
    document.removeEventListener('focusin', onFocus);
  };
  const cancel = () => {
    retired = true;
    cancelAnimationFrame(frame);
    cleanup();
  };
  const onFocus = (event: FocusEvent) => {
    if (event.target !== focusBeforeFrame) cancel();
  };
  const unsubscribe = useAppStore.subscribe(() => {
    if (!current()) cancel();
  });
  document.addEventListener('focusin', onFocus);
  const frame = requestAnimationFrame(() => {
    const restore = current();
    cleanup();
    if (restore) selection.origin.restoreFocus();
  });
  return true;
}
