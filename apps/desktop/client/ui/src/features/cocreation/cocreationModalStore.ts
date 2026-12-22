import { create } from 'zustand';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey, canonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import { normalizePath } from '../../shared/utils/paths';

export type CocreationDrawMode = 'chapter' | 'opening' | 'scenario_pivot';
export type FlushDirtyTabsFn = (targetAbsPath?: string | null) => Promise<boolean> | boolean | void;

export interface OpeningReferenceData {
  sourceLabel: string;
  sanitizedSummary: string;
  antiClicheHints?: string[];
}

export interface OpenDrawModalOptions {
  mode?: CocreationDrawMode;
  projectPath?: string | null;
  ownerProjectKey?: string | null;
  targetChapterId?: string;
  targetRelativePath?: string;
  manuscriptPath?: string | null;
  baselineText?: string;
  initialPrompt?: string;
  openingReference?: OpeningReferenceData;
}

async function saveDirtyTargetTab(targetAbsPath?: string | null): Promise<boolean> {
  if (!targetAbsPath) return true;
  const norm = canonicalProjectPath(targetAbsPath);
  const findTab = () =>
    useAppStore.getState().openFiles?.find((f) => canonicalProjectPath(f.path) === norm);
  let tab = findTab();
  if (!tab || tab.kind !== 'text' || tab.unloaded) return true;
  for (let i = 0; i < 4 && tab && tab.content !== tab.savedContent; i += 1) {
    const saveFile = useAppStore.getState().saveFile;
    if (typeof saveFile !== 'function') break;
    const prev = tab.savedContent;
    const ok = await saveFile(tab.path);
    tab = findTab();
    if (!ok && (!tab || tab.savedContent === prev)) return false;
  }
  return !tab || tab.content === tab.savedContent;
}

const CLOSED_STATE = {
  open: false,
  ownerProjectKey: null as string | null,
  projectPath: null as string | null,
  manuscriptPath: null as string | null,
  targetChapterId: undefined as string | undefined,
  targetRelativePath: undefined as string | undefined,
  baselineText: undefined as string | undefined,
  initialPrompt: undefined as string | undefined,
  openingReference: undefined as OpeningReferenceData | undefined,
};
const hostTokens: string[] = [];
const flushCallbacks = new Map<string, FlushDirtyTabsFn>();

export interface CocreationModalState extends OpenDrawModalOptions {
  open: boolean;
  mode: CocreationDrawMode;
  projectPath: string | null;
  ownerProjectKey: string | null;
  swipeRefreshTick: number;
  ownerToken: string | null;
  claimHost: (token: string, flushCb?: FlushDirtyTabsFn) => () => void;
  registerFlushDirtyTabs: (token: string, cb: FlushDirtyTabsFn) => () => void;
  flushDirtyTabs: (targetAbsPath?: string | null, skipTabSave?: boolean) => Promise<boolean>;
  openDrawModal: (options?: OpenDrawModalOptions) => void;
  openDrawModalAfterFlush: (options?: OpenDrawModalOptions) => Promise<boolean>;
  closeDrawModal: () => void;
  bumpSwipeRefreshTick: () => void;
  notifyDrawCommitted: (writtenRelPath?: string, fallbackProjectPath?: string | null) => void;
  syncProjectKey: (nextProjectKey: string | null) => void;
}

export const useCocreationModalStore = create<CocreationModalState>()((set, get) => ({
  ...CLOSED_STATE,
  mode: 'chapter',
  swipeRefreshTick: 0,
  ownerToken: null,
  claimHost: (token, flushCb) => {
    if (!hostTokens.includes(token)) hostTokens.push(token);
    if (flushCb) flushCallbacks.set(token, flushCb);
    const cur = get().ownerToken;
    if (!cur || !hostTokens.includes(cur)) set({ ownerToken: hostTokens[0] ?? null });
    return () => {
      const idx = hostTokens.indexOf(token);
      if (idx >= 0) hostTokens.splice(idx, 1);
      flushCallbacks.delete(token);
      if (get().ownerToken === token) set({ ownerToken: hostTokens[0] ?? null });
    };
  },
  registerFlushDirtyTabs: (token, cb) => {
    flushCallbacks.set(token, cb);
    return () => {
      if (flushCallbacks.get(token) === cb) flushCallbacks.delete(token);
    };
  },
  flushDirtyTabs: async (targetAbsPath, skipTabSave) => {
    flushPendingEditorContent();
    for (const cb of flushCallbacks.values()) {
      if ((await cb(targetAbsPath)) === false) return false;
    }
    return skipTabSave ? true : saveDirtyTargetTab(targetAbsPath ?? get().manuscriptPath);
  },
  openDrawModal: (options) => {
    flushPendingEditorContent();
    const effective = options?.projectPath ?? useAppStore.getState().currentProject?.path ?? null;
    set({
      ...CLOSED_STATE,
      ...options,
      open: true,
      mode: options?.mode ?? 'chapter',
      projectPath: options?.projectPath ?? null,
      ownerProjectKey: options?.ownerProjectKey ?? canonicalProjectKey(effective),
      manuscriptPath: options?.manuscriptPath ?? null,
    });
  },
  openDrawModalAfterFlush: async (options) => {
    if (!(await get().flushDirtyTabs(options?.manuscriptPath))) return false;
    get().openDrawModal(options);
    return true;
  },
  closeDrawModal: () => {
    if (get().open || get().ownerProjectKey !== null) set(CLOSED_STATE);
  },
  bumpSwipeRefreshTick: () => set((s) => ({ swipeRefreshTick: s.swipeRefreshTick + 1 })),
  notifyDrawCommitted: (writtenRelPath, fallbackProjectPath) => {
    const { projectPath: storedPath, manuscriptPath: storedMs } = get();
    set((s) => ({ swipeRefreshTick: s.swipeRefreshTick + 1 }));
    const app = useAppStore.getState();
    const proj = fallbackProjectPath ?? storedPath ?? app.currentProject?.path ?? '';
    const rel = writtenRelPath?.replace(/\\/g, '/').replace(/^\/+/, '');
    const targetAbs = rel && proj ? `${normalizePath(proj)}/${rel}` : (storedMs ?? null);
    if (!targetAbs) return;
    const tab = app.openFiles.find(
      (f) => canonicalProjectPath(f.path) === canonicalProjectPath(targetAbs),
    );
    if (tab) void app.reloadFile(tab.path);
  },
  syncProjectKey: (nextKey) => {
    const s = get();
    if (s.open && s.ownerProjectKey !== null && s.ownerProjectKey !== nextKey) s.closeDrawModal();
  },
}));
