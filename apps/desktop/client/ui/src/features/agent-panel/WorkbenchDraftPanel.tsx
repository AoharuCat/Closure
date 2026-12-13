import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  canonicalSourceRefJson,
  type PiNativeChapterCheckpointRef,
  type WorkbenchDraft,
  type WorkbenchDraftRef,
  type WorkbenchDraftStatus,
  type WorkbenchDraftType,
  type WorkbenchDiscussionRef,
  type WorkbenchHistoryMigration,
  type SourceQualification,
} from '@closure/shared-contracts';
import { formatShortcut } from '../../shared/platform/macosShortcuts';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Textarea,
} from '../../shared/components/fluent';
import { PanelBody, PanelError, PanelLoading, PanelShell } from '../../shared/components/panel';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useToastStore } from '../../shared/store/toastStore';
import {
  browseWorkbenchDrafts,
  readWorkbenchCheckpointHistory,
  readWorkbenchDiscussion,
  readWorkbenchDraft,
  writeWorkbenchDraft,
} from '../../shared/api/workbench';
import { AgentFluentIcon } from './fluentAgentIcons';
import { renderAgentMessageMarkdown } from './markdown';
import { WorkbenchRetainedRecordsView } from './WorkbenchRetainedRecordsView';
import {
  applyWorkbenchDraftWithConfirmation,
  CREATE_NEW_TARGET_ID,
  resolveDraftApplyTargets,
  type DraftApplyCardCategory,
  type DraftApplyResolution,
  type DraftApplyTargetKind,
} from './workbenchDraftApply';
import './workbench.css';

type DraftContent = Omit<
  WorkbenchDraft,
  'workId' | 'sessionId' | 'version' | 'updatedAtMs' | 'sourceQualifications'
>;
interface DraftEditor {
  content: DraftContent;
  owner: string;
  version: number;
  dirty: boolean;
  sourceQualifications?: readonly SourceQualification[];
}
export interface WorkbenchDraftBuffer {
  selected: string;
  editors: Map<string, DraftEditor>;
  handledRequest?: string;
  handledCreateRequest?: number;
  pendingSave?: string;
  saveFailed?: string;
  failedRead?: WorkbenchDraftRef;
  suppressListRefresh?: boolean;
  listeners?: Set<() => void>;
}
type Summary = Omit<WorkbenchDraft, 'body'>;

function draftKey(sessionId: string, id: string) {
  return JSON.stringify([sessionId, id]);
}
function draftContent(draft: WorkbenchDraft): DraftContent {
  return {
    id: draft.id,
    title: draft.title,
    body: draft.body,
    ...(draft.draftType !== undefined ? { draftType: draft.draftType } : {}),
    status: draft.status,
    sourceRefs: draft.sourceRefs,
    checkpointRefs: draft.checkpointRefs,
    discussionRefs: draft.discussionRefs,
    derivedFrom: draft.derivedFrom,
    excluded: draft.excluded,
    deleted: draft.deleted,
  };
}
function formatDraftTime(ms: number | undefined, todayLabel: string): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return `${todayLabel} ${hhmm}`;
  }
  const mmdd = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`;
  if (date.getFullYear() === now.getFullYear()) return mmdd;
  return `${date.getFullYear()}-${mmdd}`;
}

/** Editors are retained by AgentPanel while history/task views temporarily replace this pane. */
export function WorkbenchDraftPanel({
  projectPath,
  sessionId,
  locale,
  hidden,
  embedded = false,
  buffers,
  onClose,
  initialRef,
  initialRequestId,
  viewSessionId = sessionId,
  onEnsureSession,
  sessionPending = false,
  sessionError = false,
  initialCreateRequestId,
}: {
  projectPath: string;
  sessionId: string | null;
  locale: string;
  hidden: boolean;
  embedded?: boolean;
  buffers: Map<string, WorkbenchDraftBuffer>;
  onClose: () => void;
  initialRef?: WorkbenchDraftRef;
  initialRequestId?: number;
  viewSessionId?: string | null;
  onEnsureSession?: () => void;
  sessionPending?: boolean;
  sessionError?: boolean;
  initialCreateRequestId?: number;
}) {
  const { t } = useI18n(locale);
  const scopeKey = JSON.stringify([projectPath, sessionId]);
  const buffer = useRef<WorkbenchDraftBuffer>(
    buffers.get(scopeKey) ?? { selected: '', editors: new Map() },
  );
  const [selected, setSelected] = useState(buffer.current.selected);
  const [, setEditorRevision] = useState(0);
  const [summaries, setSummaries] = useState<Summary[]>([]);
  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [listRevision, setListRevision] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | undefined>();
  const [migration, setMigration] = useState<WorkbenchHistoryMigration>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(Boolean(buffer.current.pendingSave));
  const [error, setError] = useState<'list' | 'read' | 'save' | null>(
    buffer.current.saveFailed ? 'save' : buffer.current.failedRead ? 'read' : null,
  );
  const [source, setSource] = useState<{
    key: string;
    text?: string;
    loading: boolean;
    error: boolean;
  }>({ key: '', loading: false, error: false });
  const [qualificationRead, setQualificationRead] = useState({
    key: '',
    loading: false,
    error: false,
  });
  const [viewMode, setViewMode] = useState<'edit' | 'preview'>('edit');
  const [applyDialogOpen, setApplyDialogOpen] = useState(false);
  const [applyResolution, setApplyResolution] = useState<DraftApplyResolution | null>(null);
  const [applyTargetKind, setApplyTargetKind] = useState<DraftApplyTargetKind>('chapter_prose');
  const [applyTargetId, setApplyTargetId] = useState<string>(CREATE_NEW_TARGET_ID);
  const [applyCardCategory, setApplyCardCategory] = useState<DraftApplyCardCategory>('lore');
  const [applyingDraft, setApplyingDraft] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const applyDialogMotion = useDialogMotion(applyDialogOpen);
  useModalStackRegistration('workbench-draft-apply-dialog', applyDialogOpen, 'dialog', () => {
    if (!applyingDraft) setApplyDialogOpen(false);
  });
  const panelRef = useRef<HTMLElement>(null);
  const titleTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const readSequence = useRef(0);
  const listSequence = useRef(0);
  const qualificationSequence = useRef(0);
  const alive = useRef(true);
  const resetQualificationRead = useCallback(() => {
    qualificationSequence.current += 1;
    setQualificationRead({ key: '', loading: false, error: false });
  }, []);

  useEffect(() => {
    const retained = buffer.current;
    buffers.set(scopeKey, retained);
    const changed = () => {
      setSaving(Boolean(retained.pendingSave));
      setError(retained.saveFailed === retained.selected ? 'save' : null);
      setEditorRevision((value) => value + 1);
      if (!retained.pendingSave && !retained.saveFailed && !retained.suppressListRefresh) {
        setListRevision((value) => value + 1);
      }
    };
    retained.listeners ??= new Set();
    retained.listeners.add(changed);
    alive.current = true;
    return () => {
      retained.listeners?.delete(changed);
      alive.current = false;
      readSequence.current += 1;
      qualificationSequence.current += 1;
    };
  }, [buffers, scopeKey]);
  useEffect(() => {
    if (!hidden) panelRef.current?.focus();
  }, [hidden]);

  useEffect(() => {
    if (hidden || !sessionId) return;
    const sequence = ++listSequence.current;
    let disposed = false;
    setLoading(true);
    setError((previous) => (previous === 'list' ? null : previous));
    void browseWorkbenchDrafts({ projectPath, sessionId, query: submittedQuery, limit: 25 })
      .then((result) => {
        if (disposed || listSequence.current !== sequence) return;
        setSummaries(result.drafts);
        setNextOffset(result.nextOffset);
        setMigration(result.historyMigration);
      })
      .catch(() => {
        if (!disposed && listSequence.current === sequence) setError('list');
      })
      .finally(() => {
        if (!disposed && listSequence.current === sequence) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [projectPath, sessionId, hidden, submittedQuery, listRevision]);

  const select = useCallback(
    async (ref: WorkbenchDraftRef) => {
      if (!sessionId) return;
      const key = draftKey(ref.sessionId, ref.draftId);
      const sequence = ++readSequence.current;
      resetQualificationRead();
      buffer.current.failedRead = undefined;
      buffer.current.selected = key;
      setSelected(key);
      setError(null);
      setSource({ key: '', loading: false, error: false });
      const cached = buffer.current.editors.get(key);
      if (cached && (cached.version === ref.version || cached.dirty)) {
        if (cached.version !== ref.version) setError('read');
        setLoading(false);
        return;
      }
      setLoading(true);
      try {
        const draft = await readWorkbenchDraft({ projectPath, sessionId, ref });
        if (!alive.current || readSequence.current !== sequence) return;
        if (
          !draft ||
          draft.id !== ref.draftId ||
          draft.sessionId !== ref.sessionId ||
          draft.version !== ref.version
        )
          throw new Error('draft reference mismatch');
        buffer.current.editors.set(key, {
          content: draftContent(draft),
          owner: draft.sessionId,
          version: draft.version,
          dirty: false,
          sourceQualifications: draft.sourceQualifications,
        });
        setEditorRevision((value) => value + 1);
      } catch {
        if (alive.current && readSequence.current === sequence) {
          buffer.current.failedRead = ref;
          setError('read');
        }
      } finally {
        if (alive.current && readSequence.current === sequence) setLoading(false);
      }
    },
    [projectPath, sessionId, resetQualificationRead],
  );
  useEffect(() => {
    if (hidden || !initialRef) return;
    const request = JSON.stringify([initialRequestId, initialRef]);
    if (buffer.current.handledRequest === request) return;
    buffer.current.handledRequest = request;
    void select(initialRef);
  }, [hidden, initialRef, initialRequestId, select]);

  const isSandboxShowcase = useAppStore((s) =>
    Boolean((s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase),
  );
  const editor = buffer.current.editors.get(selected);
  const hasEditor = Boolean(editor);
  const own = !isSandboxShowcase && editor?.owner === sessionId;
  const editorTitle = editor?.content.title ?? '';

  const syncTitleHeight = useCallback(() => {
    const el = titleTextareaRef.current;
    if (!el) return;
    el.style.height = '0px';
    if (el.scrollHeight > 0) {
      const computed = typeof window !== 'undefined' ? window.getComputedStyle(el) : null;
      const borderY = computed
        ? (parseFloat(computed.borderTopWidth) || 0) + (parseFloat(computed.borderBottomWidth) || 0)
        : 0;
      el.style.height = `${Math.max(30, Math.ceil(el.scrollHeight + borderY))}px`;
    } else {
      el.style.height = '30px';
    }
  }, []);

  useLayoutEffect(() => {
    if (hidden || !hasEditor) return;
    syncTitleHeight();
  }, [editorTitle, selected, hidden, hasEditor, syncTitleHeight]);

  useEffect(() => {
    if (hidden || !hasEditor) return;
    const el = titleTextareaRef.current;
    if (!el) return;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      let lastWidth = el.clientWidth;
      observer = new ResizeObserver(() => {
        if (el.clientWidth !== lastWidth) {
          lastWidth = el.clientWidth;
          syncTitleHeight();
        }
      });
      observer.observe(el);
    }
    let cancelled = false;
    const fontsReady =
      typeof document !== 'undefined'
        ? (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready
        : undefined;
    if (fontsReady && typeof fontsReady.then === 'function') {
      void fontsReady.then(() => {
        if (!cancelled) syncTitleHeight();
      });
    }
    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [selected, hidden, hasEditor, syncTitleHeight]);
  const update = (patch: Partial<DraftContent>) => {
    if (!editor || !own || buffer.current.pendingSave) return;
    buffer.current.editors.set(selected, {
      ...editor,
      content: { ...editor.content, ...patch },
      dirty: true,
    });
    setEditorRevision((value) => value + 1);
    setError(null);
  };

  const create = useCallback(() => {
    if (isSandboxShowcase || sessionPending || buffer.current.pendingSave) return;
    if (!sessionId) {
      onEnsureSession?.();
      return;
    }
    resetQualificationRead();
    const content: DraftContent = {
      id: crypto.randomUUID(),
      title: t('workbench.drafts.untitled'),
      body: '',
      status: 'candidate',
      discussionRefs: [],
      excluded: false,
      deleted: false,
    };
    const key = draftKey(sessionId, content.id);
    buffer.current.editors.set(key, { content, owner: sessionId, version: 0, dirty: true });
    buffer.current.selected = key;
    setSelected(key);
    setError(null);
    readSequence.current += 1;
    setLoading(false);
    setSource({ key: '', loading: false, error: false });
  }, [isSandboxShowcase, sessionId, sessionPending, onEnsureSession, resetQualificationRead, t]);
  useEffect(() => {
    if (
      !sessionId ||
      initialCreateRequestId === undefined ||
      buffer.current.handledCreateRequest === initialCreateRequestId
    )
      return;
    buffer.current.handledCreateRequest = initialCreateRequestId;
    create();
  }, [sessionId, initialCreateRequestId, create]);

  const save = async () => {
    if (!sessionId || !editor || !own || !editor.content.title.trim() || buffer.current.pendingSave)
      return;
    const retained = buffer.current;
    const captured = selected;
    retained.pendingSave = captured;
    retained.saveFailed = undefined;
    for (const listener of retained.listeners ?? []) listener();
    try {
      const draft = await writeWorkbenchDraft({
        projectPath,
        sessionId,
        expectedVersion: editor.version,
        draft: editor.content,
      });
      if (
        draft.sessionId !== sessionId ||
        draft.id !== editor.content.id ||
        draft.version !== editor.version + 1
      )
        throw new Error('draft save identity mismatch');
      const current = retained.editors.get(captured);
      // Native acknowledgement survives pane unmount. Never replace a newer local body or CAS base.
      if (current?.version === editor.version)
        retained.editors.set(
          captured,
          current.content === editor.content
            ? {
                content: draftContent(draft),
                owner: sessionId,
                version: draft.version,
                dirty: false,
                sourceQualifications: draft.sourceQualifications,
              }
            : {
                ...current,
                version: draft.version,
                dirty: true,
                sourceQualifications: draft.sourceQualifications,
              },
        );
    } catch {
      retained.saveFailed = captured;
    } finally {
      retained.pendingSave = undefined;
      for (const listener of retained.listeners ?? []) listener();
    }
  };

  const copyHere = () => {
    if (
      isSandboxShowcase ||
      !sessionId ||
      !editor ||
      buffer.current.pendingSave ||
      (own && !editor.dirty)
    )
      return;
    resetQualificationRead();
    const content: DraftContent = {
      ...editor.content,
      id: crypto.randomUUID(),
      status: 'candidate',
      excluded: false,
      deleted: false,
      derivedFrom:
        editor.version > 0
          ? { sessionId: editor.owner, draftId: editor.content.id, version: editor.version }
          : editor.content.derivedFrom,
    };
    const key = draftKey(sessionId, content.id);
    // Only evict the stale renderer cache; the native original remains intact and can be read again.
    if (own) buffer.current.editors.delete(selected);
    buffer.current.saveFailed = undefined;
    buffer.current.failedRead = undefined;
    buffer.current.editors.set(key, { content, owner: sessionId, version: 0, dirty: true });
    buffer.current.selected = key;
    setSelected(key);
    setError(null);
    setSource({ key: '', loading: false, error: false });
  };

  const refreshQualifications = async () => {
    if (!sessionId || !editor || editor.version === 0 || !editor.content.sourceRefs?.length) return;
    const key = selected;
    const version = editor.version;
    const sequence = ++qualificationSequence.current;
    setQualificationRead({ key, loading: true, error: false });
    try {
      const draft = await readWorkbenchDraft({
        projectPath,
        sessionId,
        ref: { sessionId: editor.owner, draftId: editor.content.id, version },
      });
      if (
        !draft ||
        draft.sessionId !== editor.owner ||
        draft.id !== editor.content.id ||
        draft.version !== version
      )
        throw new Error('draft reference mismatch');
      if (
        !alive.current ||
        sequence !== qualificationSequence.current ||
        buffer.current.selected !== key
      )
        return;
      const current = buffer.current.editors.get(key);
      if (!current || current.version !== version) return;
      // Refresh only the read projection. Preserve unsaved wording, author status and the CAS base.
      buffer.current.editors.set(key, {
        ...current,
        sourceQualifications: draft.sourceQualifications,
      });
      setQualificationRead({ key, loading: false, error: false });
      setEditorRevision((value) => value + 1);
    } catch {
      if (
        !alive.current ||
        sequence !== qualificationSequence.current ||
        buffer.current.selected !== key
      )
        return;
      const current = buffer.current.editors.get(key);
      if (!current || current.version !== version) return;
      buffer.current.editors.set(key, { ...current, sourceQualifications: undefined });
      setQualificationRead({ key, loading: false, error: true });
      setEditorRevision((value) => value + 1);
    } finally {
      if (alive.current && sequence === qualificationSequence.current) {
        setQualificationRead((previous) => ({ ...previous, loading: false }));
      }
    }
  };

  const showSource = async (
    kind: 'discussion' | 'checkpoint',
    ref: WorkbenchDiscussionRef | PiNativeChapterCheckpointRef,
  ) => {
    if (!sessionId) return;
    const key = JSON.stringify([selected, kind, ref]);
    const capturedSelection = selected;
    setSource({ key, loading: true, error: false });
    try {
      const text =
        kind === 'discussion'
          ? await readWorkbenchDiscussion({
              projectPath,
              sessionId,
              ref: ref as WorkbenchDiscussionRef,
            })
          : await readWorkbenchCheckpointHistory({
              projectPath,
              sessionId,
              ref: ref as PiNativeChapterCheckpointRef,
            });
      if (alive.current && buffer.current.selected === capturedSelection)
        setSource((previous) =>
          previous.key === key ? { key, text, loading: false, error: false } : previous,
        );
    } catch {
      if (alive.current && buffer.current.selected === capturedSelection)
        setSource((previous) =>
          previous.key === key ? { key, loading: false, error: true } : previous,
        );
    }
  };

  const more = async () => {
    if (!sessionId || nextOffset === undefined || loading) return;
    setLoading(true);
    const offset = nextOffset;
    const sequence = listSequence.current;
    try {
      const result = await browseWorkbenchDrafts({
        projectPath,
        sessionId,
        query: submittedQuery,
        limit: 25,
        offset,
      });
      if (!alive.current || listSequence.current !== sequence) return;
      if (result.nextOffset !== undefined && result.nextOffset <= offset)
        throw new Error('draft pagination did not advance');
      setSummaries((previous) => [
        ...previous,
        ...result.drafts.filter(
          (draft) =>
            !previous.some(
              (item) => draftKey(item.sessionId, item.id) === draftKey(draft.sessionId, draft.id),
            ),
        ),
      ]);
      setNextOffset(result.nextOffset);
      setMigration(result.historyMigration);
    } catch {
      if (alive.current && listSequence.current === sequence) setError('list');
    } finally {
      if (alive.current && listSequence.current === sequence) setLoading(false);
    }
  };

  const copyRetained = (title: string, body: string) => {
    if (isSandboxShowcase || !sessionId || buffer.current.pendingSave) return;
    resetQualificationRead();
    const content: DraftContent = {
      id: crypto.randomUUID(),
      title,
      body,
      status: 'unverified',
      discussionRefs: [],
      excluded: true,
      deleted: false,
    };
    const key = draftKey(sessionId, content.id);
    buffer.current.editors.set(key, { content, owner: sessionId, version: 0, dirty: true });
    buffer.current.selected = key;
    setSelected(key);
    readSequence.current += 1;
    setLoading(false);
    setError(null);
    setSource({ key: '', loading: false, error: false });
  };
  const retainedRecords = (
    <WorkbenchRetainedRecordsView
      projectPath={projectPath}
      sessionId={viewSessionId}
      locale={locale}
      canCopy={!isSandboxShowcase && Boolean(sessionId) && !saving}
      onCopy={copyRetained}
    />
  );

  const migrationNotice =
    migration && !migration.complete ? (
      <div className="workbench-draft-history" role="status">
        <span>{t('workbench.drafts.historyRemaining')}</span>
        <Button
          appearance="subtle"
          size="small"
          disabled={loading || saving}
          onClick={() => setListRevision((value) => value + 1)}
        >
          {t('workbench.drafts.continueHistory')}
        </Button>
      </div>
    ) : null;

  const agentSessions = useAppStore((s) => s.agentSessions);
  const loadAgentSessions = useAppStore((s) => s.loadAgentSessions);
  const [projectSessions, setProjectSessions] = useState<
    Array<{ id: string; title?: string; updatedAt?: string | number }>
  >([]);

  useEffect(() => {
    if (hidden || !projectPath) return;
    let cancelled = false;
    const desktop = (
      window as unknown as {
        closureDesktop?: {
          agent?: {
            listAgentSessions?: (
              path: string,
              opts?: { includeAllRoles?: boolean },
            ) => Promise<Array<{ id: string; title?: string; updatedAt?: string | number }>>;
          };
        };
      }
    ).closureDesktop;
    if (typeof desktop?.agent?.listAgentSessions === 'function') {
      void desktop.agent
        .listAgentSessions(projectPath, { includeAllRoles: true })
        .then((rows) => {
          if (!cancelled && Array.isArray(rows)) setProjectSessions(rows);
        })
        .catch(() => {});
    }
    if (desktop?.agent?.listAgentSessions && typeof loadAgentSessions === 'function') {
      void loadAgentSessions().catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [hidden, projectPath, loadAgentSessions, listRevision]);

  const resolveSessionMeta = useCallback(
    (targetSessionId: string, draftUpdatedAtMs?: number) => {
      const matched =
        projectSessions.find((sess) => sess.id === targetSessionId) ??
        (Array.isArray(agentSessions)
          ? agentSessions.find((sess) => sess.id === targetSessionId)
          : undefined);
      const rawTitle = matched?.title?.trim();
      const normalizedTitle =
        locale !== 'en-US' && rawTitle === 'New conversation' ? t('agent.draftSession') : rawTitle; // i18n-guard-allow: localize legacy backend sentinel title
      const sessionName = normalizedTitle
        ? normalizedTitle
        : matched
          ? t('agent.untitledSession')
          : targetSessionId.length > 16
            ? t('workbench.drafts.sessionPrefix', { id: targetSessionId.slice(0, 8) })
            : targetSessionId;
      const fallbackMs = matched?.updatedAt ? new Date(matched.updatedAt).getTime() : undefined;
      const effectiveMs = draftUpdatedAtMs && draftUpdatedAtMs > 0 ? draftUpdatedAtMs : fallbackMs;
      const timeLabel = formatDraftTime(effectiveMs, t('workbench.drafts.today'));
      return { sessionName, timeLabel };
    },
    [projectSessions, agentSessions, locale, t],
  );

  const deleteDraft = async (targetKey = selected) => {
    if (isSandboxShowcase || !sessionId || !targetKey || buffer.current.pendingSave) return;
    const retained = buffer.current;
    const cachedEditor = retained.editors.get(targetKey);
    const summaryItem = summaries.find((item) => draftKey(item.sessionId, item.id) === targetKey);
    const owner = cachedEditor?.owner ?? summaryItem?.sessionId;
    if (owner !== sessionId) return;
    const persistedVersion = Math.max(cachedEditor?.version ?? 0, summaryItem?.version ?? 0);

    if (persistedVersion === 0) {
      retained.editors.delete(targetKey);
      if (retained.saveFailed === targetKey) retained.saveFailed = undefined;
      if (retained.selected === targetKey) {
        retained.selected = '';
        setSelected('');
        setError(null);
        setSource({ key: '', loading: false, error: false });
        resetQualificationRead();
      }
      setEditorRevision((value) => value + 1);
      return;
    }

    const draftTitle =
      cachedEditor?.content.title.trim() ||
      summaryItem?.title?.trim() ||
      t('workbench.drafts.untitled');
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('workbench.drafts.deleteConfirmTitle'),
      message: t('workbench.drafts.deleteConfirmMessage', { title: draftTitle }),
      confirmLabel: t('workbench.drafts.delete'),
      cancelLabel: t('workbench.drafts.cancel'),
      variant: 'danger',
    });
    if (!confirmed || !alive.current || !sessionId || buffer.current.pendingSave) return;

    const latestEditor = retained.editors.get(targetKey);
    const latestSummary = summaries.find((item) => draftKey(item.sessionId, item.id) === targetKey);
    const latestOwner = latestEditor?.owner ?? latestSummary?.sessionId;
    if (latestOwner !== sessionId) return;
    const latestVersion = Math.max(latestEditor?.version ?? 0, latestSummary?.version ?? 0);
    if (latestVersion === 0) return;

    const tombstoneContent: DraftContent = latestEditor
      ? {
          ...latestEditor.content,
          title:
            latestEditor.content.title.trim() ||
            latestSummary?.title?.trim() ||
            t('workbench.drafts.untitled'),
          deleted: true,
        }
      : {
          id: latestSummary!.id,
          title: latestSummary!.title.trim() || t('workbench.drafts.untitled'),
          body: '',
          ...(latestSummary!.draftType !== undefined
            ? { draftType: latestSummary!.draftType }
            : {}),
          status: latestSummary!.status,
          sourceRefs: latestSummary!.sourceRefs,
          checkpointRefs: latestSummary!.checkpointRefs,
          discussionRefs: latestSummary!.discussionRefs,
          derivedFrom: latestSummary!.derivedFrom,
          excluded: latestSummary!.excluded,
          deleted: true,
        };

    retained.pendingSave = targetKey;
    retained.saveFailed = undefined;
    for (const listener of retained.listeners ?? []) listener();
    try {
      const draft = await writeWorkbenchDraft({
        projectPath,
        sessionId,
        expectedVersion: latestVersion,
        draft: tombstoneContent,
      });
      if (
        draft.sessionId !== sessionId ||
        draft.id !== tombstoneContent.id ||
        draft.version !== latestVersion + 1
      ) {
        throw new Error('draft delete identity mismatch');
      }
      retained.editors.delete(targetKey);
      retained.suppressListRefresh = true;
      if (alive.current) {
        setSummaries((previous) =>
          previous.filter((item) => draftKey(item.sessionId, item.id) !== targetKey),
        );
      }
      if (retained.selected === targetKey) {
        retained.selected = '';
        if (alive.current) {
          setSelected('');
          setError(null);
          setSource({ key: '', loading: false, error: false });
          resetQualificationRead();
        }
      }
    } catch {
      retained.suppressListRefresh = false;
      retained.saveFailed = targetKey;
    } finally {
      retained.pendingSave = undefined;
      try {
        for (const listener of retained.listeners ?? []) listener();
      } finally {
        retained.suppressListRefresh = false;
      }
    }
  };

  const localUnsavedItems = [...buffer.current.editors.entries()]
    .filter(([key, val]) => !summaries.some((item) => draftKey(item.sessionId, item.id) === key))
    .map(([key, val]) => {
      const meta = resolveSessionMeta(val.owner);
      return {
        key,
        sessionId: val.owner,
        id: val.content.id,
        title: val.content.title,
        status: val.content.status,
        draftType: (val.content.draftType ?? 'general') as WorkbenchDraftType,
        version: val.version,
        dirty: val.dirty,
        discussionCount: val.content.discussionRefs.length,
        localOnly: true,
        updatedAtMs: undefined as number | undefined,
        sessionName: meta.sessionName,
        timeLabel: meta.timeLabel,
      };
    });
  const summaryItems = summaries.map((item) => {
    const key = draftKey(item.sessionId, item.id);
    const cached = buffer.current.editors.get(key);
    const meta = resolveSessionMeta(item.sessionId, item.updatedAtMs);
    return {
      key,
      sessionId: item.sessionId,
      id: item.id,
      title: cached ? cached.content.title : item.title,
      status: cached ? cached.content.status : item.status,
      draftType: ((cached ? cached.content.draftType : item.draftType) ??
        'general') as WorkbenchDraftType,
      version: cached ? cached.version : item.version,
      dirty: Boolean(cached?.dirty),
      discussionCount: cached ? cached.content.discussionRefs.length : item.discussionRefs.length,
      localOnly: false,
      updatedAtMs: item.updatedAtMs,
      sessionName: meta.sessionName,
      timeLabel: meta.timeLabel,
    };
  });
  const allItems = [...localUnsavedItems, ...summaryItems];
  const currentSessionItems = allItems.filter((item) => item.sessionId === sessionId);
  const otherSessionItems = allItems.filter((item) => item.sessionId !== sessionId);
  const selectedItemMeta = editor
    ? resolveSessionMeta(
        editor.owner,
        summaries.find((item) => draftKey(item.sessionId, item.id) === selected)?.updatedAtMs,
      )
    : undefined;

  const activateDraftItem = (item: (typeof allItems)[number]) => {
    setViewMode('edit');
    const cached = buffer.current.editors.get(item.key);
    if (cached && (item.localOnly || cached.dirty)) {
      readSequence.current += 1;
      resetQualificationRead();
      buffer.current.selected = item.key;
      setSelected(item.key);
      setError(null);
      setLoading(false);
      setSource({ key: '', loading: false, error: false });
      return;
    }
    void select({ sessionId: item.sessionId, draftId: item.id, version: item.version });
  };

  const openApplyDialog = () => {
    if (!editor || editor.content.deleted || !editor.content.body.trim()) return;
    const store = useAppStore.getState();
    const resolved = resolveDraftApplyTargets({
      draft: editor.content,
      novelChapters: store.novelChapters,
      writingChapterId: store.writingChapterId,
      episodeOutlines: store.creativeFields.episode_outlines,
      assetCards: store.creativeFields.asset_cards,
      openFiles: store.openFiles,
      projectPath,
    });
    setApplyResolution(resolved);
    setApplyTargetKind(resolved.defaultKind);
    setApplyTargetId(
      resolved.defaultKind === 'chapter_prose'
        ? resolved.defaultChapterId
        : resolved.defaultKind === 'episode_outline'
          ? resolved.defaultEpisodeId
          : resolved.defaultCardId,
    );
    setApplyCardCategory('lore');
    setApplyError(null);
    setApplyDialogOpen(true);
  };

  const handleApplyKindChange = (nextKind: DraftApplyTargetKind) => {
    setApplyTargetKind(nextKind);
    setApplyError(null);
    if (!applyResolution) return;
    if (nextKind === 'chapter_prose') setApplyTargetId(applyResolution.defaultChapterId);
    else if (nextKind === 'episode_outline') setApplyTargetId(applyResolution.defaultEpisodeId);
    else if (nextKind === 'setting_card') setApplyTargetId(applyResolution.defaultCardId);
    else setApplyTargetId('setting_note');
  };

  const confirmApplyDraft = async () => {
    if (!editor || applyingDraft) return;
    setApplyingDraft(true);
    setApplyError(null);
    try {
      let res = await applyWorkbenchDraftWithConfirmation({
        draft: editor.content,
        projectPath,
        targetKind: applyTargetKind,
        targetId: applyTargetId,
        cardCategory: applyCardCategory,
      });
      if (!res.ok && res.requiresConfirmation) {
        const confirmed = await useConfirmStore.getState().requestConfirm({
          title: t('workbench.drafts.apply.settingNoteOverwriteConfirmTitle'),
          message: t('workbench.drafts.apply.settingNoteOverwriteConfirmMsg', {
            path: res.existingRelPath ?? 'settings/',
          }),
          confirmLabel: t('workbench.drafts.apply.settingNoteOverwriteConfirmBtn'),
          variant: 'danger',
        });
        if (!confirmed) {
          setApplyError(
            t('workbench.drafts.apply.settingNoteExistsError', {
              path: res.existingRelPath ?? 'settings/',
            }),
          );
          return;
        }
        res = await applyWorkbenchDraftWithConfirmation({
          draft: editor.content,
          projectPath,
          targetKind: applyTargetKind,
          targetId: applyTargetId,
          cardCategory: applyCardCategory,
          confirmOverwriteExistingNote: true,
        });
      }
      if (res.ok) {
        setApplyDialogOpen(false);
        useToastStore
          .getState()
          .showToast(
            t('workbench.drafts.apply.appliedToast', { target: res.targetLabel }),
            'success',
            2800,
          );
      } else {
        setApplyError(
          res.error.startsWith('workbench.')
            ? t(res.error, { path: res.existingRelPath ?? 'settings/' })
            : res.error,
        );
      }
    } finally {
      setApplyingDraft(false);
    }
  };

  const applyButtonLabel = (() => {
    const dt = editor?.content.draftType ?? 'general';
    if (dt === 'chapter_prose') return t('workbench.drafts.apply.btnChapter');
    if (dt === 'episode_outline') return t('workbench.drafts.apply.btnOutline');
    if (dt === 'setting_card') return t('workbench.drafts.apply.btnSetting');
    return t('workbench.drafts.apply.btnGeneral');
  })();

  const activeApplyOptions =
    applyTargetKind === 'chapter_prose'
      ? (applyResolution?.chapterOptions ?? [])
      : applyTargetKind === 'episode_outline'
        ? (applyResolution?.episodeOptions ?? [])
        : applyTargetKind === 'setting_card'
          ? (applyResolution?.cardOptions ?? [])
          : [];
  const selectedExistingOption = activeApplyOptions.find((opt) => opt.id === applyTargetId);

  const handleQuoteToChat = () => {
    if (!editor) return;
    const titleText = editor.content.title.trim() || t('workbench.drafts.untitled');
    const snippet = `@${t('workbench.drafts.quoteMention')}《${titleText}》\n`;
    useAppStore.getState().presetDraft?.(snippet);
    onClose();
  };

  return (
    <aside
      ref={panelRef}
      hidden={hidden}
      className={`agent-child-inspector workbench-drafts${embedded ? ' workbench-drafts--embedded' : ''}`}
      tabIndex={-1}
      aria-label={t('workbench.drafts.title')}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          if (own && editor && editor.dirty && editor.content.title.trim() && !saving) {
            void save();
          }
          return;
        }
        if (!embedded && event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <PanelShell as="div" className="agent-child-inspector-shell">
        <PanelBody className={`workbench-drafts-body${editor ? ' has-editor' : ''}`}>
          {sessionPending && <PanelLoading rows={1} label={t('workbench.drafts.preparing')} />}
          {sessionError && (
            <PanelError
              message={t('workbench.drafts.prepareFailed')}
              onRetry={onEnsureSession}
              retryDisabled={sessionPending}
            />
          )}
          {error && (
            <PanelError
              message={t(`workbench.drafts.${error}Failed`)}
              onRetry={() => {
                if (error === 'save') {
                  void save();
                  return;
                }
                if (error === 'read' && buffer.current.failedRead) {
                  void select(buffer.current.failedRead);
                  return;
                }
                const summary = summaries.find(
                  (item) => draftKey(item.sessionId, item.id) === selected,
                );
                if (error === 'read' && summary) {
                  void select({
                    sessionId: summary.sessionId,
                    draftId: summary.id,
                    version: summary.version,
                  });
                  return;
                }
                setListRevision((value) => value + 1);
              }}
              retryDisabled={saving || loading}
            />
          )}

          <div className="wb-draft-layout">
            <div className="wb-draft-sidebar">
              <div className="wb-draft-sidebar__top">
                <form
                  className="wb-draft-search-bar"
                  onSubmit={(event) => {
                    event.preventDefault();
                    setSubmittedQuery(query);
                    setListRevision((value) => value + 1);
                  }}
                >
                  <Input
                    size="small"
                    className="wb-draft-search-input"
                    aria-label={t('workbench.drafts.search')}
                    placeholder={t('workbench.drafts.searchPlaceholder')}
                    value={query}
                    onChange={(_, data) => {
                      setQuery(data.value);
                      if (!data.value.trim() && submittedQuery) {
                        setSubmittedQuery('');
                        setListRevision((value) => value + 1);
                      }
                    }}
                  />
                  {query.trim() !== submittedQuery && (
                    <Button
                      type="submit"
                      size="small"
                      appearance="subtle"
                      className="wb-draft-search-submit"
                    >
                      {t('workbench.drafts.searchAction')}
                    </Button>
                  )}
                </form>
                <Button
                  type="button"
                  appearance="outline"
                  size="small"
                  className="wb-draft-new-btn"
                  aria-label={t('workbench.drafts.new')}
                  title={t('workbench.drafts.new')}
                  disabled={
                    isSandboxShowcase ||
                    saving ||
                    sessionPending ||
                    (!sessionId && !onEnsureSession)
                  }
                  icon={<AgentFluentIcon name="add" />}
                  onClick={() => {
                    setViewMode('edit');
                    create();
                  }}
                >
                  {t('workbench.drafts.newShort')}
                </Button>
              </div>

              {!editor && retainedRecords}
              {!editor && migrationNotice}

              {loading && allItems.length === 0 ? (
                <PanelLoading rows={3} />
              ) : (
                <div className="workbench-draft-list wb-draft-card-list">
                  <div className="wb-draft-group">
                    <div className="wb-draft-group__header">
                      <span className="wb-draft-group__label">
                        {t('workbench.drafts.currentSessionGroup')}
                      </span>
                      <span className="wb-draft-group__badge">{currentSessionItems.length}</span>
                    </div>
                    {currentSessionItems.length > 0 ? (
                      currentSessionItems.map((item) => (
                        <div
                          key={item.key}
                          className={`wb-draft-card-item${selected === item.key ? ' is-active' : ''}`}
                        >
                          <button
                            type="button"
                            aria-label={item.title || t('workbench.drafts.untitled')}
                            className={`wb-draft-card${selected === item.key ? ' is-active' : ''}`}
                            onClick={() => activateDraftItem(item)}
                          >
                            <div className="wb-draft-card__top" aria-hidden="true">
                              <span className="wb-draft-card__title">
                                {item.title || t('workbench.drafts.untitled')}
                              </span>
                              <span
                                className={`wb-draft-card__status wb-draft-card__status--${item.status}`}
                              >
                                {`● ${t(`workbench.drafts.status.${item.status}`)}`}
                              </span>
                            </div>
                            <div className="wb-draft-card__meta" aria-hidden="true">
                              <span
                                className={`wb-draft-card__type wb-draft-card__type--${item.draftType}`}
                              >
                                {t(`workbench.drafts.types.${item.draftType}`)}
                              </span>
                              <span className="wb-draft-card__version">
                                {`v${item.version}${item.dirty ? ` · ${t('workbench.drafts.unsaved')}` : ''}`}
                              </span>
                              {item.timeLabel && (
                                <span className="wb-draft-card__time">{item.timeLabel}</span>
                              )}
                              {item.discussionCount > 0 && (
                                <span className="wb-draft-card__refs">
                                  <AgentFluentIcon name="format_quote" />
                                  <span>{item.discussionCount}</span>
                                </span>
                              )}
                            </div>
                          </button>
                          <button
                            type="button"
                            className="wb-draft-card__delete"
                            aria-label={`${t('workbench.drafts.delete')}: ${item.title || t('workbench.drafts.untitled')}`}
                            title={t('workbench.drafts.delete')}
                            disabled={isSandboxShowcase || saving}
                            onClick={(event) => {
                              event.stopPropagation();
                              void deleteDraft(item.key);
                            }}
                          >
                            <AgentFluentIcon name="delete" />
                          </button>
                        </div>
                      ))
                    ) : (
                      <div className="wb-draft-group__empty">
                        {t('workbench.drafts.currentSessionEmpty')}
                      </div>
                    )}
                  </div>

                  {otherSessionItems.length > 0 && (
                    <div className="wb-draft-group">
                      <div className="wb-draft-group__header">
                        <span className="wb-draft-group__label">
                          {t('workbench.drafts.otherSessionGroup')}
                        </span>
                        <span className="wb-draft-group__badge">{otherSessionItems.length}</span>
                      </div>
                      {otherSessionItems.map((item) => (
                        <div
                          key={item.key}
                          className={`wb-draft-card-item${selected === item.key ? ' is-active' : ''}`}
                        >
                          <button
                            type="button"
                            aria-label={item.title || t('workbench.drafts.untitled')}
                            className={`wb-draft-card wb-draft-card--other${selected === item.key ? ' is-active' : ''}`}
                            onClick={() => activateDraftItem(item)}
                          >
                            <div className="wb-draft-card__top" aria-hidden="true">
                              <span className="wb-draft-card__title">
                                {item.title || t('workbench.drafts.untitled')}
                              </span>
                              <span
                                className={`wb-draft-card__status wb-draft-card__status--${item.status}`}
                              >
                                {`● ${t(`workbench.drafts.status.${item.status}`)}`}
                              </span>
                            </div>
                            <div className="wb-draft-card__session-row" aria-hidden="true">
                              <span
                                className="wb-draft-card__session-name"
                                title={item.sessionName}
                              >
                                <AgentFluentIcon
                                  name="history"
                                  className="wb-draft-card__session-icon"
                                />
                                <span>{item.sessionName}</span>
                              </span>
                              {item.timeLabel && (
                                <span className="wb-draft-card__session-time">
                                  {item.timeLabel}
                                </span>
                              )}
                            </div>
                            <div className="wb-draft-card__meta" aria-hidden="true">
                              <span
                                className={`wb-draft-card__type wb-draft-card__type--${item.draftType}`}
                              >
                                {t(`workbench.drafts.types.${item.draftType}`)}
                              </span>
                              <span className="wb-draft-card__version">v{item.version}</span>
                              {item.discussionCount > 0 && (
                                <span className="wb-draft-card__refs">
                                  <AgentFluentIcon name="format_quote" />
                                  <span>{item.discussionCount}</span>
                                </span>
                              )}
                            </div>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {summaries.length === 0 && localUnsavedItems.length === 0 && (
                    <p className="wb-draft-empty-text">{t('workbench.drafts.empty')}</p>
                  )}
                  {nextOffset !== undefined && (
                    <Button
                      size="small"
                      appearance="subtle"
                      disabled={loading}
                      onClick={() => {
                        void more();
                      }}
                    >
                      {t('workbench.drafts.more')}
                    </Button>
                  )}
                </div>
              )}
            </div>

            <div className="wb-draft-canvas">
              {editor ? (
                <div className="wb-draft-sheet">
                  <div className="wb-draft-canvas__header">
                    <Textarea
                      className="wb-draft-title-input"
                      resize="none"
                      textarea={{
                        ref: titleTextareaRef,
                        rows: 1,
                        title: editor.content.title || t('workbench.drafts.untitled'),
                        onKeyDown: (event) => {
                          if (
                            event.key === 'Enter' &&
                            !event.nativeEvent.isComposing &&
                            event.keyCode !== 229
                          ) {
                            event.preventDefault();
                            event.currentTarget.blur();
                          }
                        },
                      }}
                      aria-label={t('workbench.drafts.objectTitle')}
                      placeholder={t('workbench.drafts.untitled')}
                      value={editor.content.title}
                      readOnly={!own}
                      disabled={saving}
                      onChange={(_, data) => update({ title: data.value.replace(/[\r\n]+/g, ' ') })}
                    />
                    <div className="workbench-draft-meta wb-draft-toolbar">
                      <span className={`wb-draft-owner-pill${own ? ' is-own' : ' is-shared'}`}>
                        {own
                          ? t('workbench.drafts.ownerOwn')
                          : selectedItemMeta?.timeLabel
                            ? t('workbench.drafts.ownerSharedWithTime', {
                                session: selectedItemMeta.sessionName,
                                time: selectedItemMeta.timeLabel,
                              })
                            : t('workbench.drafts.ownerShared', {
                                session: selectedItemMeta?.sessionName ?? editor.owner,
                              })}
                      </span>

                      {own ? (
                        <>
                          <Select
                            size="small"
                            className="wb-draft-status-select"
                            aria-label={t('workbench.drafts.markStatus')}
                            value={editor.content.status}
                            disabled={saving}
                            onChange={(_, data) =>
                              update({ status: data.value as WorkbenchDraftStatus })
                            }
                          >
                            {(['candidate', 'confirmed', 'unverified', 'abandoned'] as const).map(
                              (status) => (
                                <option key={status} value={status}>
                                  {t(`workbench.drafts.status.${status}`)}
                                </option>
                              ),
                            )}
                          </Select>
                          <Select
                            size="small"
                            className="wb-draft-type-select"
                            aria-label={t('workbench.drafts.typeLabel')}
                            value={editor.content.draftType ?? 'general'}
                            disabled={saving}
                            onChange={(_, data) =>
                              update({ draftType: data.value as WorkbenchDraftType })
                            }
                          >
                            {(
                              [
                                'general',
                                'chapter_prose',
                                'episode_outline',
                                'setting_card',
                              ] as const
                            ).map((draftType) => (
                              <option key={draftType} value={draftType}>
                                {t(`workbench.drafts.types.${draftType}`)}
                              </option>
                            ))}
                          </Select>
                        </>
                      ) : (
                        <>
                          <Badge appearance="tint" size="small">
                            {t(`workbench.drafts.status.${editor.content.status}`)}
                          </Badge>
                          <Badge appearance="outline" size="small" className="wb-draft-type-badge">
                            {t(`workbench.drafts.types.${editor.content.draftType ?? 'general'}`)}
                          </Badge>
                        </>
                      )}

                      {editor.content.excluded && (
                        <Badge appearance="outline" size="small">
                          {t('workbench.drafts.excluded')}
                        </Badge>
                      )}

                      <span role="status" className="wb-draft-version-status">
                        {t(editor.dirty ? 'workbench.drafts.unsaved' : 'workbench.drafts.version', {
                          version: editor.version,
                        })}
                      </span>

                      <div className="wb-draft-toolbar__right">
                        <div
                          className="wb-draft-mode-switch"
                          role="group"
                          aria-label={t('workbench.drafts.viewModeGroup')}
                        >
                          <button
                            type="button"
                            aria-pressed={viewMode === 'edit'}
                            className={`wb-draft-mode-btn${viewMode === 'edit' ? ' is-active' : ''}`}
                            onClick={() => setViewMode('edit')}
                          >
                            <AgentFluentIcon name="edit_note" />
                            <span>{t('workbench.drafts.editMode')}</span>
                          </button>
                          <button
                            type="button"
                            aria-pressed={viewMode === 'preview'}
                            className={`wb-draft-mode-btn${viewMode === 'preview' ? ' is-active' : ''}`}
                            onClick={() => setViewMode('preview')}
                          >
                            <AgentFluentIcon name="visibility" />
                            <span>{t('workbench.drafts.previewMode')}</span>
                          </button>
                        </div>

                        <Button
                          type="button"
                          appearance="outline"
                          size="small"
                          className="wb-draft-apply-btn wb-draft-apply-btn"
                          data-testid="wb-draft-apply-btn"
                          aria-label={applyButtonLabel}
                          icon={<AgentFluentIcon name="check" />}
                          disabled={
                            isSandboxShowcase ||
                            saving ||
                            editor.content.deleted ||
                            !editor.content.body.trim()
                          }
                          onClick={openApplyDialog}
                        >
                          {applyButtonLabel}
                        </Button>

                        <Button
                          type="button"
                          appearance="outline"
                          size="small"
                          className="wb-draft-quote-btn"
                          aria-label={t('workbench.drafts.quoteToChat')}
                          icon={<AgentFluentIcon name="format_quote" />}
                          onClick={handleQuoteToChat}
                          title={t('workbench.drafts.quoteToChatHint')}
                        >
                          {t('workbench.drafts.quoteToChat')}
                        </Button>

                        <Popover
                          positioning="below-end"
                          onOpenChange={(_, data) => {
                            if (data.open) void refreshQualifications();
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
                                checked={editor.content.excluded}
                                disabled={!own || saving}
                                onChange={(_, data) => update({ excluded: data.checked === true })}
                              />
                              <span className="wb-draft-popover__hint">
                                {t('workbench.drafts.recallSettingHint')}
                              </span>
                            </div>

                            <div className="wb-draft-popover__section">
                              <div className="wb-draft-popover__section-head">
                                <span className="wb-draft-popover__section-title">
                                  {t('workbench.drafts.linkedSourcesTitle')}
                                </span>
                                {Boolean(editor.content.sourceRefs?.length) && (
                                  <Button
                                    appearance="subtle"
                                    size="small"
                                    disabled={
                                      editor.version === 0 ||
                                      (qualificationRead.key === selected &&
                                        qualificationRead.loading)
                                    }
                                    onClick={() => {
                                      void refreshQualifications();
                                    }}
                                  >
                                    {t('workbench.drafts.refreshSources')}
                                  </Button>
                                )}
                              </div>

                              {qualificationRead.key === selected && qualificationRead.error && (
                                <PanelError message={t('workbench.drafts.qualificationFailed')} />
                              )}

                              {(editor.content.sourceRefs ?? []).map((ref, index) => {
                                const candidate = editor.sourceQualifications?.[index];
                                const qualification =
                                  candidate?.expected &&
                                  canonicalSourceRefJson(candidate.expected) ===
                                    canonicalSourceRefJson(ref)
                                    ? candidate
                                    : undefined;
                                const checking =
                                  qualificationRead.key === selected && qualificationRead.loading;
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
                                      <span>
                                        {t(`workbench.drafts.sourceReason.${qualification.reason}`)}
                                      </span>
                                    )}
                                    {!checking && qualification && (
                                      <span>
                                        {t('workbench.drafts.lastChecked', {
                                          time: new Date(qualification.checkedAtMs).toLocaleString(
                                            locale,
                                          ),
                                        })}
                                      </span>
                                    )}
                                  </div>
                                );
                              })}

                              {editor.content.discussionRefs.map((ref) => (
                                <Button
                                  key={JSON.stringify(ref)}
                                  appearance="subtle"
                                  size="small"
                                  onClick={() => {
                                    void showSource('discussion', ref);
                                  }}
                                >
                                  {t(
                                    ref.lcmSummaryEntryId
                                      ? 'workbench.drafts.expandOriginal'
                                      : 'workbench.drafts.readDiscussion',
                                  )}
                                </Button>
                              ))}

                              {(editor.content.checkpointRefs ?? []).map((ref) => (
                                <Button
                                  key={JSON.stringify(ref)}
                                  appearance="subtle"
                                  size="small"
                                  onClick={() => {
                                    void showSource('checkpoint', ref);
                                  }}
                                >
                                  {t('workbench.drafts.readCheckpoint', { version: ref.revision })}
                                </Button>
                              ))}

                              {!editor.content.sourceRefs?.length &&
                                !editor.content.discussionRefs.length &&
                                !editor.content.checkpointRefs?.length && (
                                  <span className="wb-draft-popover__empty">
                                    {t('workbench.drafts.noBoundSources')}
                                  </span>
                                )}

                              {source.loading && <PanelLoading rows={1} />}
                              {source.error && (
                                <PanelError message={t('workbench.drafts.sourceFailed')} />
                              )}
                              {source.text !== undefined && (
                                <pre className="workbench-draft-original">{source.text}</pre>
                              )}
                              {retainedRecords}
                              {migrationNotice}
                            </div>
                          </PopoverSurface>
                        </Popover>

                        {own ? (
                          <>
                            <Button
                              appearance="subtle"
                              size="small"
                              className="wb-draft-delete-btn"
                              aria-label={t('workbench.drafts.delete')}
                              title={t('workbench.drafts.delete')}
                              disabled={saving}
                              icon={<AgentFluentIcon name="delete" />}
                              onClick={() => {
                                void deleteDraft(selected);
                              }}
                            >
                              {t('workbench.drafts.deleteShort')}
                            </Button>
                            {editor.dirty && (error === 'save' || error === 'read') && (
                              <Button
                                appearance="secondary"
                                size="small"
                                disabled={saving}
                                onClick={copyHere}
                              >
                                {t('workbench.drafts.copyHere')}
                              </Button>
                            )}
                            <Button
                              appearance="primary"
                              size="small"
                              disabled={saving || !editor.dirty || !editor.content.title.trim()}
                              onClick={() => {
                                void save();
                              }}
                            >
                              {t('workbench.drafts.save')}
                            </Button>
                          </>
                        ) : (
                          <Button
                            appearance="primary"
                            size="small"
                            disabled={isSandboxShowcase || saving}
                            onClick={copyHere}
                          >
                            {t('workbench.drafts.copyHere')}
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>

                  {viewMode === 'preview' ? (
                    <div
                      className="wb-draft-preview agent-msg-md"
                      dangerouslySetInnerHTML={{
                        __html: renderAgentMessageMarkdown(
                          editor.content.body.trim()
                            ? editor.content.body
                            : t('workbench.drafts.emptyPreviewMarkdown'),
                        ),
                      }}
                    />
                  ) : (
                    <Textarea
                      className="workbench-draft-editor"
                      aria-label={t('workbench.drafts.body')}
                      placeholder={t('workbench.drafts.bodyPlaceholder', {
                        shortcut: formatShortcut({ mod: true, key: 'S' }),
                      })}
                      value={editor.content.body}
                      readOnly={!own}
                      disabled={saving}
                      resize="none"
                      onChange={(_, data) => update({ body: data.value })}
                    />
                  )}
                </div>
              ) : (
                <div className="wb-draft-empty-canvas">
                  <div className="wb-draft-empty-canvas__card">
                    <AgentFluentIcon name="description" className="wb-draft-empty-canvas__icon" />
                    <h4 className="wb-draft-empty-canvas__title">
                      {t('workbench.drafts.emptyCanvasTitle')}
                    </h4>
                    <p className="wb-draft-empty-canvas__desc">{t('workbench.drafts.boundary')}</p>
                    <Button
                      appearance="primary"
                      disabled={
                        isSandboxShowcase || sessionPending || (!sessionId && !onEnsureSession)
                      }
                      onClick={() => {
                        setViewMode('edit');
                        create();
                      }}
                    >
                      {t('workbench.drafts.new')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </PanelBody>
      </PanelShell>
      <Dialog
        open={applyDialogOpen}
        onOpenChange={(_, data) => {
          if (!applyingDraft) setApplyDialogOpen(data.open);
        }}
      >
        <DialogSurface
          className="closure-global-dialog closure-global-dialog--md wb-draft-apply-dialog"
          {...applyDialogMotion.surface}
        >
          <DialogBody>
            <DialogTitle>{t('workbench.drafts.apply.dialogTitle')}</DialogTitle>
            <DialogContent>
              <div className="wb-draft-apply-dialog__body">
                <p className="wb-draft-apply-dialog__subtitle">
                  {t('workbench.drafts.apply.dialogSubtitle')}
                </p>
                {applyResolution && (
                  <>
                    <Field label={t('workbench.drafts.apply.targetKindLabel')}>
                      <Select
                        aria-label={t('workbench.drafts.apply.targetKindLabel')}
                        value={applyTargetKind}
                        disabled={applyingDraft || applyResolution.availableKinds.length <= 1}
                        onChange={(_, data) =>
                          handleApplyKindChange(data.value as DraftApplyTargetKind)
                        }
                      >
                        {applyResolution.availableKinds.map((kind) => (
                          <option key={kind} value={kind}>
                            {kind === 'chapter_prose'
                              ? t('workbench.drafts.apply.kindChapter')
                              : kind === 'episode_outline'
                                ? t('workbench.drafts.apply.kindOutline')
                                : kind === 'setting_card'
                                  ? t('workbench.drafts.apply.kindSettingCard')
                                  : t('workbench.drafts.apply.kindSettingNote')}
                          </option>
                        ))}
                      </Select>
                    </Field>

                    {applyTargetKind !== 'setting_note' && (
                      <Field label={t('workbench.drafts.apply.targetItemLabel')}>
                        <Select
                          aria-label={t('workbench.drafts.apply.targetItemLabel')}
                          value={applyTargetId}
                          disabled={applyingDraft}
                          onChange={(_, data) => setApplyTargetId(data.value)}
                        >
                          {activeApplyOptions.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.label}
                            </option>
                          ))}
                          <option value={CREATE_NEW_TARGET_ID}>
                            {applyTargetKind === 'chapter_prose'
                              ? t('workbench.drafts.apply.createNewChapter')
                              : applyTargetKind === 'episode_outline'
                                ? t('workbench.drafts.apply.createNewEpisode')
                                : t('workbench.drafts.apply.createNewCard')}
                          </option>
                        </Select>
                      </Field>
                    )}

                    {applyTargetKind === 'setting_card' &&
                      applyTargetId === CREATE_NEW_TARGET_ID && (
                        <Field label={t('workbench.drafts.apply.cardCategoryLabel')}>
                          <Select
                            aria-label={t('workbench.drafts.apply.cardCategoryLabel')}
                            value={applyCardCategory}
                            disabled={applyingDraft}
                            onChange={(_, data) =>
                              setApplyCardCategory(data.value as DraftApplyCardCategory)
                            }
                          >
                            <option value="lore">{t('workbench.drafts.apply.categoryLore')}</option>
                            <option value="character">
                              {t('workbench.drafts.apply.categoryCharacter')}
                            </option>
                            <option value="prop">{t('workbench.drafts.apply.categoryProp')}</option>
                            <option value="organization">
                              {t('workbench.drafts.apply.categoryOrganization')}
                            </option>
                            <option value="rule">{t('workbench.drafts.apply.categoryRule')}</option>
                          </Select>
                        </Field>
                      )}

                    <div className="wb-draft-apply-preview">
                      <div className="wb-draft-apply-preview__pane">
                        <span className="wb-draft-apply-preview__label">
                          {t('workbench.drafts.apply.previewCurrentLabel')}
                        </span>
                        <div className="wb-draft-apply-preview__text">
                          {selectedExistingOption?.existingExcerpt ||
                            t('workbench.drafts.apply.previewCurrentEmpty')}
                        </div>
                      </div>
                      <div className="wb-draft-apply-preview__pane wb-draft-apply-preview__pane--incoming">
                        <span className="wb-draft-apply-preview__label">
                          {t('workbench.drafts.apply.previewIncomingLabel')}
                        </span>
                        <div className="wb-draft-apply-preview__text">
                          {(editor?.content.title ? `# ${editor.content.title}\n` : '') +
                            (editor?.content.body ?? '').slice(0, 320)}
                        </div>
                      </div>
                    </div>
                  </>
                )}
                {applyError && (
                  <p className="wb-draft-apply-dialog__error" role="alert">
                    {applyError}
                  </p>
                )}
              </div>
            </DialogContent>
            <DialogActions>
              <Button
                appearance="secondary"
                disabled={applyingDraft}
                onClick={() => setApplyDialogOpen(false)}
              >
                {t('workbench.drafts.apply.cancelBtn')}
              </Button>
              <Button
                appearance="primary"
                data-testid="wb-draft-apply-confirm-btn"
                disabled={applyingDraft}
                onClick={() => {
                  void confirmApplyDraft();
                }}
              >
                {t(
                  applyingDraft
                    ? 'workbench.drafts.apply.applyingBtn'
                    : 'workbench.drafts.apply.confirmBtn',
                )}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </aside>
  );
}
