import { create } from 'zustand';
import type {
  LintChapterFile,
  LintClassifyResult,
  LintFixPatch,
  LintFullReport,
  LintScanFullResult,
  LintSkippedChapter,
} from '@closure/shared-contracts';
import { registerDomainStoreReset } from './resetRegistry';
import { normalizeProjectPathForCompare, sameProjectPath } from './projectRunBusy';
import { useToastStore } from './toastStore';
import { flushPendingEditorContent } from './editorContentFlush';
import { translate } from '../i18n/useI18n';
import { lintApplyFix, lintClassify, lintModelProbe, lintScanFull } from '../api/lint';
import { useAppStore } from './appStore';
import { callDesktop, getDesktopNamespace } from '../api/callDesktop';

export type LintSeverityFilter = 'all' | 'high' | 'medium' | 'low';

export type LintState = {
  lintReport: LintFullReport | null;
  lintChapterFiles: LintChapterFile[];
  lintSkipped: LintSkippedChapter[];
  lintFixPatches: LintFixPatch[];
  lintClassifyResult: LintClassifyResult | null;
  lintModelAvailable: boolean | null;
  lintScanning: boolean;
  lintClassifying: boolean;
  lintApplying: boolean;
  lintSeverityFilter: LintSeverityFilter;
  lintSelectedChapterIds: string[];
  lintConfirmOpen: boolean;
  runLintScan: () => Promise<void>;
  runLintClassify: () => Promise<void>;
  runLintApplyFix: () => Promise<void>;
  runLintSinglePatchFix: (patch: LintFixPatch) => Promise<boolean>;
  probeLintModel: () => Promise<void>;
  setLintSeverityFilter: (filter: LintSeverityFilter) => void;
  toggleLintChapterSelected: (chapterId: string) => void;
  setLintConfirmOpen: (open: boolean) => void;
};

type OpenLintTabLike = {
  path: string;
  kind?: string;
  unloaded?: boolean;
  content: string;
  savedContent: string;
};

function lintErrorMessage(locale: string, error: string, fallback: string): string {
  switch (error) {
    case 'no-project':
      return translate(locale, 'lint.errorNoProject');
    case 'project-not-found':
      return translate(locale, 'lint.errorProjectNotFound');
    case 'engine-unavailable':
      return translate(locale, 'lint.errorEngine');
    case 'invalid-patches':
      return translate(locale, 'lint.errorInvalidPatches');
    case 'operation-failed':
      return translate(locale, 'lint.errorOperation', { reason: fallback });
    default:
      return translate(locale, 'lint.errorOperation', { reason: fallback || error });
  }
}

function toastError(locale: string, error: string, message?: string): void {
  useToastStore.getState().showToast(lintErrorMessage(locale, error, message ?? ''), 'error');
}

function findMatchingOpenTab(
  tabs: OpenLintTabLike[] | undefined,
  filePath: string,
): OpenLintTabLike | undefined {
  if (!Array.isArray(tabs) || tabs.length === 0) return undefined;
  const targetNorm = normalizeProjectPathForCompare(filePath);
  return tabs.find(
    (tab) => tab.path === filePath || normalizeProjectPathForCompare(tab.path) === targetNorm,
  );
}

function isTextEditableTab(tab: OpenLintTabLike): boolean {
  return tab.kind !== 'image' && tab.kind !== 'docx' && !tab.unloaded;
}

async function flushEditorsBeforeLintDiskWrite(
  locale: string,
  isStillCurrent?: () => boolean,
): Promise<boolean> {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('closure:flush-pending-edits'));
  }
  flushPendingEditorContent();

  const state = useAppStore.getState();
  if (typeof state.flushDirty === 'function') {
    const flushed = await state.flushDirty();
    if (isStillCurrent && !isStillCurrent()) return false;
    if (flushed.failed.length > 0 || flushed.error) {
      const reason = flushed.error ?? flushed.failed.join(', ');
      useToastStore
        .getState()
        .showToast(translate(locale, 'lint.flushFailed', { reason }), 'error');
      return false;
    }
    return true;
  }

  if (typeof state.saveFile === 'function' && Array.isArray(state.openFiles)) {
    const dirtyTabs = state.openFiles.filter(
      (f) => isTextEditableTab(f) && f.content !== f.savedContent,
    );
    for (const tab of dirtyTabs) {
      if (isStillCurrent && !isStillCurrent()) return false;
      const ok = await state.saveFile(tab.path);
      if (isStillCurrent && !isStillCurrent()) return false;
      if (!ok) {
        useToastStore
          .getState()
          .showToast(translate(locale, 'lint.flushFailed', { reason: tab.path }), 'error');
        return false;
      }
    }
  }
  return true;
}

async function reloadWrittenFilesSafely(
  writtenResults: ReadonlyArray<{ chapterId: string; filePath: string; written: boolean }>,
  isStillCurrent?: () => boolean,
): Promise<void> {
  for (const r of writtenResults) {
    if (isStillCurrent && !isStillCurrent()) return;
    flushPendingEditorContent();
    const state = useAppStore.getState();
    const openTab = findMatchingOpenTab(state.openFiles, r.filePath);
    if (openTab && isTextEditableTab(openTab) && openTab.content !== openTab.savedContent) {
      if (
        typeof state.reconcileExternalFile === 'function' &&
        typeof window !== 'undefined' &&
        getDesktopNamespace('fs')?.readFile
      ) {
        try {
          const disk = await callDesktop('fs', 'readFile', openTab.path);
          if (isStillCurrent && !isStillCurrent()) return;
          if (typeof disk === 'string') {
            useAppStore
              .getState()
              .reconcileExternalFile?.(openTab.path, disk, openTab.savedContent);
          }
        } catch {
          // Keep user's dirty in-memory buffer untouched on read failure
        }
      }
      continue;
    }
    if (typeof state.reloadFile === 'function') {
      await state.reloadFile(openTab?.path ?? r.filePath);
      if (isStillCurrent && !isStillCurrent()) return;
    }
  }
}

let projectEpoch = 0;
let scanSeq = 0;
let classifySeq = 0;
let applySeq = 0;

const isCurrentProjectScope = (epoch: number, openEpoch: number, projectPath: string): boolean => {
  const app = useAppStore.getState();
  return (
    epoch === projectEpoch &&
    app.projectOpenEpoch === openEpoch &&
    sameProjectPath(app.currentProject?.path, projectPath)
  );
};

export const useLintStore = create<LintState>()((set, get) => {
  const executeLintApplyFix = async (
    patches: LintFixPatch[],
    options: { showSuccessToast: boolean; closeConfirm: boolean },
  ): Promise<boolean> => {
    const app = useAppStore.getState();
    const locale = app.resolvedLocale ?? 'en-US';
    const projectPath = app.currentProject?.path;
    if (!projectPath || patches.length === 0) return false;
    const epoch = projectEpoch;
    const openEpoch = app.projectOpenEpoch;
    const reqSeq = ++applySeq;
    const isCurrentApply = () =>
      reqSeq === applySeq && isCurrentProjectScope(epoch, openEpoch, projectPath);
    set({ lintApplying: true, ...(options.closeConfirm ? { lintConfirmOpen: false } : {}) });
    try {
      const flushed = await flushEditorsBeforeLintDiskWrite(locale, isCurrentApply);
      if (!isCurrentApply() || !flushed) return false;
      const rawResult = (await lintApplyFix(projectPath, patches)) as
        | { ok: true; results: Array<{ chapterId: string; filePath: string; written: boolean }> }
        | { ok: false; error: string; message?: string }
        | {
            ok?: undefined;
            applied: number;
            chapterId?: string;
            chapterIds?: string[];
            filePath?: string;
          }
        | null;
      if (!isCurrentApply()) return false;
      const result =
        rawResult &&
        rawResult.ok === undefined &&
        typeof (rawResult as { applied?: unknown }).applied === 'number'
          ? (() => {
              const legacy = rawResult as {
                applied: number;
                chapterId?: string;
                chapterIds?: string[];
                filePath?: string;
              };
              const seenChapters = new Set<string>();
              const dedupedTargets = patches.filter((p) => {
                if (seenChapters.has(p.chapterId)) return false;
                seenChapters.add(p.chapterId);
                return true;
              });
              const explicitIds = Array.isArray(legacy.chapterIds)
                ? new Set(legacy.chapterIds)
                : typeof legacy.chapterId === 'string'
                  ? new Set([legacy.chapterId])
                  : null;
              const legacyNormPath =
                typeof legacy.filePath === 'string' && legacy.filePath
                  ? normalizeProjectPathForCompare(legacy.filePath)
                  : null;
              return {
                ok: true as const,
                results:
                  legacy.applied > 0
                    ? dedupedTargets.map((p, idx) => {
                        const matchesTarget = explicitIds
                          ? explicitIds.has(p.chapterId)
                          : legacyNormPath
                            ? normalizeProjectPathForCompare(p.filePath) === legacyNormPath
                            : dedupedTargets.length === 1 || idx < legacy.applied;
                        return {
                          chapterId: p.chapterId,
                          filePath: p.filePath,
                          written: matchesTarget,
                        };
                      })
                    : [],
              };
            })()
          : (rawResult as
              | {
                  ok: true;
                  results: Array<{ chapterId: string; filePath: string; written: boolean }>;
                }
              | { ok: false; error: string; message?: string }
              | null);
      if (result && result.ok) {
        const writtenResults = result.results.filter((r) => r.written);
        if (writtenResults.length > 0) {
          if (options.showSuccessToast) {
            useToastStore
              .getState()
              .showToast(
                translate(locale, 'lint.applySuccess', { n: writtenResults.length }),
                'success',
              );
          }
          await reloadWrittenFilesSafely(writtenResults, isCurrentApply);
          if (!isCurrentApply()) return false;
          await get().runLintScan();
        }
        return true;
      }
      if (result && !result.ok) {
        toastError(locale, result.error, result.message);
      }
      return false;
    } catch (err) {
      if (!isCurrentApply()) return false;
      toastError(locale, 'operation-failed', err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (isCurrentApply()) {
        set({ lintApplying: false });
      }
    }
  };

  return {
    lintReport: null,
    lintChapterFiles: [],
    lintSkipped: [],
    lintFixPatches: [],
    lintClassifyResult: null,
    lintModelAvailable: null,
    lintScanning: false,
    lintClassifying: false,
    lintApplying: false,
    lintSeverityFilter: 'all',
    lintSelectedChapterIds: [],
    lintConfirmOpen: false,

    async runLintScan() {
      const app = useAppStore.getState();
      const locale = app.resolvedLocale ?? 'en-US';
      const projectPath = app.currentProject?.path;
      if (!projectPath) {
        useToastStore.getState().showToast(translate(locale, 'lint.noProject'), 'error');
        return;
      }
      const epoch = projectEpoch;
      const openEpoch = app.projectOpenEpoch;
      const reqSeq = ++scanSeq;
      const isCurrentScan = () =>
        reqSeq === scanSeq && isCurrentProjectScope(epoch, openEpoch, projectPath);
      set({ lintScanning: true });
      try {
        const result = (await lintScanFull(projectPath)) as LintScanFullResult | null;
        if (!isCurrentScan()) return;
        if (result && result.ok) {
          classifySeq += 1;
          set({
            lintReport: result.report,
            lintChapterFiles: result.chapterFiles,
            lintSkipped: result.skipped ?? [],
            lintFixPatches: result.fixPatches,
            lintClassifyResult: null,
            lintClassifying: false,
            lintSelectedChapterIds: [],
            lintConfirmOpen: false,
            lintScanning: false,
          });
        } else if (result && !result.ok) {
          toastError(locale, result.error, result.message);
          set({ lintScanning: false });
        } else {
          set({ lintScanning: false });
        }
      } catch (err) {
        if (!isCurrentScan()) return;
        toastError(locale, 'operation-failed', err instanceof Error ? err.message : String(err));
        set({ lintScanning: false });
      }
    },

    async runLintClassify() {
      const app = useAppStore.getState();
      const projectPath = app.currentProject?.path;
      if (!projectPath || !get().lintReport) return;
      const epoch = projectEpoch;
      const openEpoch = app.projectOpenEpoch;
      const reqSeq = ++classifySeq;
      const isCurrentClassify = () =>
        reqSeq === classifySeq && isCurrentProjectScope(epoch, openEpoch, projectPath);
      set({ lintClassifying: true });
      try {
        const result = (await lintClassify(projectPath)) as LintClassifyResult | null;
        if (!isCurrentClassify()) return;
        set({
          lintClassifyResult: result ?? { verdicts: [], degraded: true },
          lintClassifying: false,
        });
      } catch {
        if (!isCurrentClassify()) return;
        set({ lintClassifyResult: { verdicts: [], degraded: true }, lintClassifying: false });
      }
    },

    async runLintApplyFix() {
      const app = useAppStore.getState();
      const locale = app.resolvedLocale ?? 'en-US';
      const projectPath = app.currentProject?.path;
      const { lintFixPatches, lintSelectedChapterIds } = get();
      if (!projectPath) return;
      const selected = new Set(lintSelectedChapterIds);
      const patches = lintFixPatches.filter((patch) => selected.has(patch.chapterId));
      if (patches.length === 0) {
        useToastStore.getState().showToast(translate(locale, 'lint.noFixSelection'), 'error');
        return;
      }
      await executeLintApplyFix(patches, { showSuccessToast: true, closeConfirm: true });
    },

    async runLintSinglePatchFix(patch) {
      return executeLintApplyFix([patch], { showSuccessToast: false, closeConfirm: false });
    },

    async probeLintModel() {
      try {
        const result = await lintModelProbe();
        set({ lintModelAvailable: result?.available ?? false });
      } catch {
        set({ lintModelAvailable: false });
      }
    },

    setLintSeverityFilter(filter) {
      set({ lintSeverityFilter: filter });
    },

    toggleLintChapterSelected(chapterId) {
      set((s) => ({
        lintSelectedChapterIds: s.lintSelectedChapterIds.includes(chapterId)
          ? s.lintSelectedChapterIds.filter((id) => id !== chapterId)
          : [...s.lintSelectedChapterIds, chapterId],
      }));
    },

    setLintConfirmOpen(open) {
      set({ lintConfirmOpen: open });
    },
  };
});

registerDomainStoreReset('lint', () => {
  projectEpoch += 1;
  scanSeq += 1;
  classifySeq += 1;
  applySeq += 1;
  useLintStore.setState({
    lintReport: null,
    lintChapterFiles: [],
    lintSkipped: [],
    lintFixPatches: [],
    lintClassifyResult: null,
    lintScanning: false,
    lintClassifying: false,
    lintApplying: false,
    lintSelectedChapterIds: [],
    lintConfirmOpen: false,
  });
});
