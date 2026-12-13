import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ImageStudioView,
  MediaUseTarget,
  StudioContextInput,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type { FileTreeEntry } from '@closure/shared-contracts';
import type { CommandSession } from '@closure/novelai-core/commands';
import { readDirectory } from '../../../../shared/api/filesystem';
import { imageStudioAvailable, requestImageStudio } from '../../../../shared/api/imageStudio';
import { canonicalProjectKey } from '../../../../shared/store/canonicalProjectPath';
import { normalizeProjectPathForCompare } from '../../../../shared/store/projectRunBusy';
import { useConfirmStore } from '../../../../shared/store/confirmStore';
import { registerCloseSaveParticipant } from '../../../../shared/hooks/closeSaveParticipants';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../../tour/sandboxGuard';
import {
  beginStudioDraftRetry,
  failStudioDraft,
  forgetRetainedStudioDraft,
  readRetainedStudioDraftsForProject,
  subscribeStudioDrafts,
  type RetainedStudioDraft,
} from './studioDraftRecovery';
import type { ManagedReferenceEdit } from './StudioManagedInputs';
import { useVisualStudioDraftStore } from './visualStudioDraftStore';

function parsePresetDimensions(sizeKey: string): { width: number; height: number } | null {
  const m = /^(\d+)x(\d+)$/i.exec(sizeKey.trim());
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  return Number.isFinite(width) && Number.isFinite(height) && width >= 64 && height >= 64
    ? { width, height }
    : null;
}

export function buildNextWorkbenchForCommit(base: unknown, projectPath: string): unknown {
  const next =
    typeof structuredClone === 'function'
      ? structuredClone(base)
      : JSON.parse(JSON.stringify(base));
  const draft = useVisualStudioDraftStore.getState().draft;
  if (!draft || !draft.dirty || draft.projectKey !== canonicalProjectKey(projectPath)) return next;
  if (!next || typeof next !== 'object' || !Array.isArray((next as { tabs?: unknown }).tabs))
    return next;
  const session = next as {
    activeTabId?: string;
    tabs: Array<{ id?: string; project?: Record<string, unknown> }>;
  };
  const activeTab =
    session.tabs.find((tab) => tab.id && tab.id === session.activeTabId) ?? session.tabs[0];
  if (!activeTab?.project || typeof activeTab.project !== 'object') return next;
  const composer = draft.composer;
  const positive = (
    composer.lastCompiledPayload?.positive ||
    composer.intentText ||
    composer.extraTags ||
    ''
  ).trim();
  const negative = (composer.lastCompiledPayload?.negative || '').trim();
  const dims = parsePresetDimensions(composer.sizeKey);
  if (positive) activeTab.project.prompt = positive;
  if (negative) activeTab.project.negative_prompt = negative;
  if (dims) {
    const prevMeta =
      activeTab.project.metadata && typeof activeTab.project.metadata === 'object'
        ? (activeTab.project.metadata as Record<string, unknown>)
        : {};
    activeTab.project.metadata = { ...prevMeta, width: dims.width, height: dims.height };
  }
  activeTab.project.updated_at = new Date().toISOString();
  return next;
}

export interface NativeDocumentOwner {
  active: boolean;
  view: ImageStudioView;
  closing?: boolean;
  releasePrepare?: () => void;
}

export interface UseNativeImageStudioDocumentOptions {
  projectPath: string;
  locale: string;
  isSandboxShowcase: boolean;
  isTestEnv: boolean;
  context?: StudioContextInput;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Encapsulates the native Image Studio document owner lifecycle, CAS saves,
 * file import, media binding, managed references, legacy fallback list,
 * and retained draft recovery (extracted from ImageStudioEditor for W4A).
 */
export function useNativeImageStudioDocument({
  projectPath,
  locale,
  isSandboxShowcase,
  isTestEnv,
  context,
  t,
}: UseNativeImageStudioDocumentOptions) {
  const sourceContext = useRef(context);
  const text = useRef(t);
  text.current = t;
  const mounted = useRef(false);
  const recoveryOperation = useRef<object | null>(null);
  const owner = useRef<NativeDocumentOwner | null>(null);

  const [view, setView] = useState<ImageStudioView | null>(null);
  const [error, setError] = useState('');
  const [legacy, setLegacy] = useState<FileTreeEntry[]>([]);
  const [showLegacy, setShowLegacy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retained, setRetained] = useState<RetainedStudioDraft[]>([]);

  const requestConfirm = useConfirmStore((s) => s.requestConfirm);

  const publish = useCallback((result: StudioWireResult) => {
    const captured = owner.current;
    if (!captured?.active) return;
    const update = result.ok ? result.view : result.recovery;
    if (update) {
      captured.view = update;
      const selected = sourceContext.current;
      const refreshed =
        selected &&
        update.sourceEntries?.find(
          (entry) =>
            entry.context.novelId === selected.novelId &&
            entry.context.sourceId === selected.sourceId,
        );
      if (refreshed) sourceContext.current = refreshed.context;
      setView(update);
    }
    if (!result.ok) setError(result.error.message);
  }, []);

  const closeCaptured = useCallback(
    (captured: NativeDocumentOwner) => {
      if (captured.closing) return;
      captured.closing = true;
      captured.releasePrepare?.();
      void requestImageStudio({
        projectDir: projectPath,
        action: 'close',
        binding: captured.view.binding,
      });
    },
    [projectPath],
  );

  const saveNativeDraft = useCallback(
    async (captured: NativeDocumentOwner): Promise<ImageStudioView> => {
      if (!captured.active || captured.closing)
        throw new Error(text.current('imageStudio.unavailable'));
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return captured.view;
      }
      const base = captured.view.workbench;
      const next = buildNextWorkbenchForCommit(base, projectPath);
      const result = await requestImageStudio({
        projectDir: projectPath,
        action: 'command',
        binding: captured.view.binding,
        name: 'workbench.commit',
        input: { base, next },
      });
      if (!captured.active || owner.current !== captured)
        throw new Error(text.current('imageStudio.unavailable'));
      publish(result);
      if (!result.ok) throw new Error(result.error.message);
      useVisualStudioDraftStore.getState().markDraftSaved(projectPath);
      return captured.view;
    },
    [isSandboxShowcase, locale, projectPath, publish],
  );

  const saveOperationDraft = useCallback(async (): Promise<ImageStudioView> => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(locale);
      throw new Error(text.current('imageStudio.sandbox.readonlyBlockedError'));
    }
    const captured = owner.current;
    if (!captured?.active) throw new Error(text.current('imageStudio.unavailable'));
    return saveNativeDraft(captured);
  }, [isSandboxShowcase, locale, saveNativeDraft]);

  const saveCurrentDraft = useCallback(() => {
    const captured = owner.current;
    if (captured) {
      void saveNativeDraft(captured).catch((failure) => {
        if (captured.active) setError(failure instanceof Error ? failure.message : String(failure));
      });
    }
  }, [saveNativeDraft]);

  const openDocument = useCallback(
    async (nextContext?: StudioContextInput) => {
      const documentId = crypto.randomUUID();
      const result = await requestImageStudio({
        projectDir: projectPath,
        action: 'open',
        documentId,
        ...(nextContext ? { context: nextContext } : {}),
      });
      if (!mounted.current) {
        if (result.ok) {
          void requestImageStudio({
            projectDir: projectPath,
            action: 'close',
            binding: result.view.binding,
          });
        }
        return null;
      }
      if (!result.ok) {
        setError(result.error.message);
        return null;
      }
      const previous = owner.current;
      const nextOwner: NativeDocumentOwner = { active: true, view: result.view };
      nextOwner.releasePrepare = registerCloseSaveParticipant(
        'studio-live/' + result.view.binding.documentId,
        {
          labelKey: 'imageStudio.title',
          prepare: async () => {
            if (!isSandboxShowcase && nextOwner.active && owner.current === nextOwner) {
              await saveNativeDraft(nextOwner);
            }
          },
          discard() {
            closeCaptured(nextOwner);
          },
        },
      );
      owner.current = nextOwner;
      if (previous) {
        previous.active = false;
        closeCaptured(previous);
      }
      setView(result.view);
      setRetained(
        readRetainedStudioDraftsForProject(projectPath, result.view.binding.closureProjectId),
      );
      return nextOwner;
    },
    [closeCaptured, isSandboxShowcase, projectPath, saveNativeDraft],
  );

  useEffect(() => {
    let active = true;
    mounted.current = true;
    setView(null);
    setError('');
    setBusy(false);

    const refreshDrafts = () => {
      if (active) {
        setRetained(
          readRetainedStudioDraftsForProject(
            projectPath,
            owner.current?.view.binding.closureProjectId,
          ),
        );
      }
    };
    refreshDrafts();
    const releaseDraftSubscription = subscribeStudioDrafts(projectPath, refreshDrafts);

    if (!imageStudioAvailable()) {
      return () => {
        active = false;
        mounted.current = false;
        recoveryOperation.current = null;
        releaseDraftSubscription();
      };
    }

    const documentId = crypto.randomUUID();
    let captured: NativeDocumentOwner | null = null;
    void requestImageStudio({
      projectDir: projectPath,
      action: 'open',
      documentId,
      ...(sourceContext.current ? { context: sourceContext.current } : {}),
    }).then((result) => {
      if (!active) {
        if (result.ok) {
          void requestImageStudio({
            projectDir: projectPath,
            action: 'close',
            binding: result.view.binding,
          });
        }
        return;
      }
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      captured = { active: true, view: result.view };
      captured.releasePrepare = registerCloseSaveParticipant(
        'studio-live/' + result.view.binding.documentId,
        {
          labelKey: 'imageStudio.title',
          prepare: async () => {
            if (!isSandboxShowcase && captured && captured.active && owner.current === captured) {
              await saveNativeDraft(captured);
            }
          },
          discard() {
            if (captured) closeCaptured(captured);
          },
        },
      );
      owner.current = captured;
      setView(result.view);
      refreshDrafts();
    });

    return () => {
      active = false;
      mounted.current = false;
      recoveryOperation.current = null;
      releaseDraftSubscription();
      const currentOwner = owner.current ?? captured;
      if (currentOwner) {
        currentOwner.active = false;
        closeCaptured(currentOwner);
      }
      if (owner.current === currentOwner) owner.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPath]);

  const openSourceContext = useCallback(
    async (next: StudioContextInput) => {
      const captured = owner.current;
      if (!captured?.active || busy) return;
      setBusy(true);
      setError('');
      try {
        if (!isSandboxShowcase) {
          await saveNativeDraft(captured);
          if (!captured.active || owner.current !== captured) return;
        }
        sourceContext.current = next;
        await openDocument(next);
      } catch (failure) {
        if (captured.active && owner.current === captured) {
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [busy, isSandboxShowcase, openDocument, saveNativeDraft],
  );

  const importFile = useCallback(
    async (file: File) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return;
      }
      const captured = owner.current;
      if (!captured?.active || busy) return;
      if (file.size > 25 * 1024 * 1024) {
        setError(text.current('imageStudio.tooLarge'));
        return;
      }
      setBusy(true);
      setError('');
      try {
        await saveNativeDraft(captured);
        if (!captured.active || owner.current !== captured) return;
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!captured.active || owner.current !== captured) return;
        const result = await requestImageStudio({
          projectDir: projectPath,
          action: 'import',
          binding: captured.view.binding,
          bytes,
          sourceName: file.name,
        });
        if (!captured.active || owner.current !== captured) return;
        publish(result);
        if (!isTestEnv && result.ok && result.view.media.length > 0) {
          const newest = result.view.media[result.view.media.length - 1];
          if (newest?.assetId) {
            const opened = await requestImageStudio({
              projectDir: projectPath,
              action: 'command',
              binding: captured.view.binding,
              name: 'workbench.open',
              input: { libraryId: newest.assetId, path: newest.relativePath },
            });
            if (captured.active && owner.current === captured) publish(opened);
          }
        }
      } catch (failure) {
        if (captured.active) {
          setError(
            failure instanceof Error ? failure.message : text.current('imageStudio.unavailable'),
          );
        }
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [busy, isSandboxShowcase, isTestEnv, locale, projectPath, publish, saveNativeDraft],
  );

  const bindMedia = useCallback(
    async (assetId: string, requested?: MediaUseTarget) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return;
      }
      const captured = owner.current;
      if (!captured?.active || busy) return;
      setBusy(true);
      setError('');
      try {
        await saveNativeDraft(captured);
        if (!captured.active || owner.current !== captured) return;
        const target = captured.view.usageTargets?.find((entry) =>
          requested
            ? entry.target.kind === requested.kind &&
              entry.target.subjectId === requested.subjectId &&
              entry.target.slot === requested.slot
            : entry.target.kind === 'project-cover',
        )?.target;
        if (!target) throw new Error(text.current('imageStudio.operation.usesUnavailable'));
        const result = await requestImageStudio({
          projectDir: projectPath,
          action: 'bind',
          binding: captured.view.binding,
          assetId,
          target,
          expectedRevision: captured.view.revision,
          expectedProjectRevision: captured.view.projectRevision ?? -1,
        });
        if (captured.active && owner.current === captured) publish(result);
      } catch (failure) {
        if (captured.active) {
          setError(
            failure instanceof Error ? failure.message : text.current('imageStudio.unavailable'),
          );
        }
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [busy, isSandboxShowcase, locale, projectPath, publish, saveNativeDraft],
  );

  const addReference = useCallback(
    async (assetId: string) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return;
      }
      const captured = owner.current;
      if (!captured?.active || busy) return;
      setBusy(true);
      setError('');
      try {
        await saveNativeDraft(captured);
        if (!captured.active || owner.current !== captured) return;
        const workbench = captured.view.workbench as {
          activeTabId?: string;
          tabs?: { id: string; revision?: number }[];
        };
        const tab = workbench.tabs?.find((value) => value.id === workbench.activeTabId);
        if (!tab) throw new Error(text.current('imageStudio.selectWork'));
        const result = await requestImageStudio({
          projectDir: projectPath,
          action: 'command',
          binding: captured.view.binding,
          name: 'reference.add-precise',
          input: { tabId: tab.id, imageId: assetId, expectedRevision: tab.revision ?? 0 },
        });
        if (!captured.active || owner.current !== captured) return;
        publish(result);
      } catch (failure) {
        if (captured.active) {
          setError(
            failure instanceof Error ? failure.message : text.current('imageStudio.unavailable'),
          );
        }
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [busy, isSandboxShowcase, locale, projectPath, publish, saveNativeDraft],
  );

  const saveManagedReference = useCallback(
    async (edit: ManagedReferenceEdit) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return;
      }
      const captured = owner.current;
      if (!captured?.active || busy) return;
      setBusy(true);
      setError('');
      try {
        await saveNativeDraft(captured);
        if (!captured.active || owner.current !== captured) return;
        const send = async (name: string, inputPayload: unknown) => {
          const result = await requestImageStudio({
            projectDir: projectPath,
            action: 'command',
            binding: captured.view.binding,
            name,
            input: inputPayload,
          });
          if (!captured.active || owner.current !== captured)
            throw new Error(text.current('imageStudio.unavailable'));
          publish(result);
          if (!result.ok) throw new Error(result.error.message);
          return result;
        };
        const base = captured.view.workbench as CommandSession;
        const tab = base.tabs.find((entry) => entry.id === base.activeTabId);
        if (!tab?.project) throw new Error(text.current('imageStudio.selectWork'));
        if (edit.kind === 'base') {
          const media =
            edit.assetId === null
              ? null
              : captured.view.media.find(
                  (asset) =>
                    asset.assetId === edit.assetId &&
                    ['indexed', 'bound', 'notified'].includes(asset.stage),
                );
          if (edit.assetId !== null && !media)
            throw new Error(text.current('imageStudio.managed.chooseImage'));
          const next = structuredClone(base);
          const project = next.tabs.find((entry) => entry.id === tab.id)!.project!;
          project.references = {
            ...(project.references ?? { vibes: [], precise: [] }),
            base: media
              ? {
                  id: media.assetId,
                  name: media.provenance.sourceName,
                  path: media.relativePath,
                  thumbnail: media.relativePath,
                  width: media.width,
                  height: media.height,
                  strength: edit.strength,
                  noise: edit.noise,
                }
              : null,
          };
          await send('workbench.commit', { base, next });
        } else {
          await send(
            edit.kind === 'remove'
              ? 'reference.remove'
              : edit.kind === 'vibe'
                ? 'reference.add-vibe'
                : 'reference.add-precise',
            {
              tabId: tab.id,
              expectedRevision: tab.revision ?? 0,
              ...(edit.kind === 'remove' ? { id: edit.referenceId } : { imageId: edit.assetId }),
            },
          );
        }
        const latest = (captured.view.workbench as CommandSession).tabs.find(
          (entry) => entry.id === tab.id,
        )!;
        await send('work.save', { tabId: latest.id, expectedRevision: latest.revision ?? 0 });
      } catch (failure) {
        if (captured.active) {
          setError(
            failure instanceof Error ? failure.message : text.current('imageStudio.unavailable'),
          );
        }
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [busy, isSandboxShowcase, locale, projectPath, publish, saveNativeDraft],
  );

  const recoverDraft = useCallback(
    async (draft: RetainedStudioDraft) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return;
      }
      const captured = owner.current;
      if (
        draft.status === 'pending' ||
        busy ||
        normalizeProjectPathForCompare(draft.projectPath) !== projectPath
      )
        return;
      let retry: RetainedStudioDraft | null = null;
      const operation = {};
      recoveryOperation.current = operation;
      const currentOperation = () => mounted.current && recoveryOperation.current === operation;
      const currentUI = () =>
        currentOperation() && owner.current === captured && (!captured || captured.active);
      setBusy(true);
      setError('');
      try {
        if (!currentUI()) return;
        retry = beginStudioDraftRetry(projectPath, draft.binding.closureProjectId, draft.bufferId);
        if (!retry) return;
        const result = await requestImageStudio({
          projectDir: retry.projectPath,
          action: 'draft-handoff',
          binding: retry.binding,
          base: retry.base,
          next: retry.next,
        });
        if (!result.ok) {
          failStudioDraft(retry.binding.closureProjectId, retry.bufferId, result.error.message);
          if (currentUI()) setError(result.error.message);
        } else {
          await forgetRetainedStudioDraft(retry.binding.closureProjectId, retry.bufferId);
        }
      } catch (failure) {
        const message =
          failure instanceof Error ? failure.message : text.current('imageStudio.unavailable');
        if (retry) failStudioDraft(retry.binding.closureProjectId, retry.bufferId, message);
        if (currentUI()) setError(message);
      } finally {
        if (currentOperation()) {
          recoveryOperation.current = null;
          setBusy(false);
        }
      }
    },
    [busy, isSandboxShowcase, locale, projectPath],
  );

  const loadLegacy = useCallback(async () => {
    setShowLegacy((value) => !value);
    const captured = owner.current;
    if (!captured?.active) return;
    try {
      const entries = await readDirectory(
        projectPath.replace(/[\\/]+$/, '') + '/temp/images/generation',
        1,
      );
      if (captured.active && owner.current === captured) {
        setLegacy(
          entries.filter((entry) => !entry.isDir && /\.(png|jpe?g|webp)$/i.test(entry.name)),
        );
      }
    } catch (failure) {
      if (captured.active) {
        setError(
          failure instanceof Error ? failure.message : text.current('imageStudio.unavailable'),
        );
      }
    }
  }, [projectPath]);

  const discardDraft = useCallback(
    (draft: RetainedStudioDraft) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return;
      }
      void requestConfirm({
        title: text.current('imageStudio.discardDraft'),
        message: text.current('imageStudio.discardConfirm'),
        variant: 'danger',
        confirmLabel: text.current('imageStudio.discardDraft'),
      }).then(async (confirmed) => {
        if (
          confirmed &&
          mounted.current &&
          normalizeProjectPathForCompare(draft.projectPath) === projectPath
        ) {
          await forgetRetainedStudioDraft(draft.binding.closureProjectId, draft.bufferId);
        }
      });
    },
    [isSandboxShowcase, locale, projectPath, requestConfirm],
  );

  return {
    view,
    error,
    busy,
    setBusy,
    retained,
    legacy,
    showLegacy,
    publish,
    saveCurrentDraft,
    saveOperationDraft,
    openSourceContext,
    importFile,
    bindMedia,
    addReference,
    saveManagedReference,
    recoverDraft,
    loadLegacy,
    discardDraft,
  };
}

export { isSandboxShowcaseMeta };
