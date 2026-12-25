import { create } from 'zustand';
import {
  bootstrapAtlasFromProject,
  computeSpatialContinuityIssues,
  getAtlasProjectSnapshot,
  type AtlasProjectSnapshot,
  type AtlasProjectSnapshotOptions,
  type BootstrapAtlasFromProjectOptions,
  type BootstrapAtlasFromProjectResult,
  type SpatialContinuityIssue,
} from '../api/atlasEcosystem';
import { createProjectEpochGuard } from '../hooks/createProjectResource';
import { useAppStore } from './appStore';

export interface ScopedAtlasSnapshotEntry {
  snapshot: AtlasProjectSnapshot;
  projectPath: string;
  viewpoint: string;
  asOfChapterOrdinal?: number;
}

export function normalizeAtlasSnapshotViewpoint(viewpoint?: string): string {
  const trimmed = viewpoint?.trim();
  return trimmed ? trimmed : 'author';
}

export function buildAtlasSnapshotScopeKey(
  projectPath: string,
  opts?: AtlasProjectSnapshotOptions,
): string {
  const trimmedPath = projectPath.trim();
  const viewpoint = normalizeAtlasSnapshotViewpoint(opts?.viewpoint);
  const ordinal =
    typeof opts?.asOfChapterOrdinal === 'number' && Number.isFinite(opts.asOfChapterOrdinal)
      ? String(opts.asOfChapterOrdinal)
      : 'baseline';
  return `${trimmedPath}::${viewpoint}::${ordinal}`;
}

export function selectScopedAtlasSnapshot(
  state: Pick<
    AtlasEcosystemState,
    | 'atlasSnapshot'
    | 'atlasSnapshotProjectPath'
    | 'atlasSnapshotViewpoint'
    | 'atlasSnapshotsByScope'
  >,
  projectPath: string | null | undefined,
  opts?: AtlasProjectSnapshotOptions,
): AtlasProjectSnapshot | null {
  const trimmedPath = projectPath?.trim();
  if (!trimmedPath) return null;
  const scopeKey = buildAtlasSnapshotScopeKey(trimmedPath, opts);
  const scoped = state.atlasSnapshotsByScope[scopeKey];
  if (scoped) return scoped.snapshot;

  if (state.atlasSnapshot === null || state.atlasSnapshotProjectPath !== trimmedPath) {
    return null;
  }
  const desiredViewpoint = normalizeAtlasSnapshotViewpoint(opts?.viewpoint);
  const currentViewpoint = normalizeAtlasSnapshotViewpoint(
    state.atlasSnapshot.viewpoint ?? state.atlasSnapshotViewpoint ?? undefined,
  );
  if (currentViewpoint !== desiredViewpoint) return null;

  const desiredOrdinal =
    typeof opts?.asOfChapterOrdinal === 'number' && Number.isFinite(opts.asOfChapterOrdinal)
      ? opts.asOfChapterOrdinal
      : undefined;
  if (desiredOrdinal === undefined) {
    return state.atlasSnapshot.asOfChapterOrdinal === undefined ? state.atlasSnapshot : null;
  }
  return state.atlasSnapshot.asOfChapterOrdinal === desiredOrdinal ? state.atlasSnapshot : null;
}

export type AtlasEcosystemState = {
  atlasSnapshot: AtlasProjectSnapshot | null;
  atlasSnapshotProjectPath: string | null;
  atlasSnapshotViewpoint: string | null;
  atlasSnapshotAsOfChapterOrdinal: number | null;
  atlasSnapshotsByScope: Record<string, ScopedAtlasSnapshotEntry>;
  atlasSnapshotLoading: boolean;
  atlasSnapshotError: string | null;
  atlasContinuityIssues: SpatialContinuityIssue[];
  atlasContinuityLoading: boolean;
  atlasContinuityError: string | null;
  atlasBootstrapBusy: boolean;
  refreshAtlasSnapshot: (
    projectPath: string,
    opts?: AtlasProjectSnapshotOptions,
  ) => Promise<AtlasProjectSnapshot | null>;
  bootstrapAtlasNodes: (
    projectPath: string,
    opts: BootstrapAtlasFromProjectOptions,
  ) => Promise<BootstrapAtlasFromProjectResult>;
  refreshAtlasContinuityIssues: (projectPath: string) => Promise<SpatialContinuityIssue[]>;
  clearAtlasEcosystemState: () => void;
};

function initialAtlasEcosystemState() {
  return {
    atlasSnapshot: null as AtlasProjectSnapshot | null,
    atlasSnapshotProjectPath: null as string | null,
    atlasSnapshotViewpoint: null as string | null,
    atlasSnapshotAsOfChapterOrdinal: null as number | null,
    atlasSnapshotsByScope: {} as Record<string, ScopedAtlasSnapshotEntry>,
    atlasSnapshotLoading: false,
    atlasSnapshotError: null as string | null,
    atlasContinuityIssues: [] as SpatialContinuityIssue[],
    atlasContinuityLoading: false,
    atlasContinuityError: null as string | null,
    atlasBootstrapBusy: false,
  };
}

let inFlightSnapshots = 0;
let snapshotGen = 0;

const resetState = () => {
  inFlightSnapshots = 0;
  snapshotGen += 1;
  useAtlasEcosystemStore.setState(initialAtlasEcosystemState());
};

const guard = createProjectEpochGuard({
  domainId: 'atlas-ecosystem',
  getProject: () => useAppStore.getState().currentProject,
  onReset: resetState,
});

export const useAtlasEcosystemStore = create<AtlasEcosystemState>()((set, get) => ({
  ...initialAtlasEcosystemState(),

  clearAtlasEcosystemState: () => {
    guard.invalidate();
    resetState();
  },

  refreshAtlasSnapshot: async (projectPath, opts) => {
    const trimmedPath = projectPath.trim();
    if (!trimmedPath) {
      snapshotGen += 1;
      inFlightSnapshots = 0;
      set({
        atlasSnapshot: null,
        atlasSnapshotProjectPath: null,
        atlasSnapshotViewpoint: null,
        atlasSnapshotAsOfChapterOrdinal: null,
        atlasSnapshotsByScope: {},
        atlasSnapshotLoading: false,
        atlasSnapshotError: null,
      });
      return null;
    }
    const viewpoint = normalizeAtlasSnapshotViewpoint(opts?.viewpoint);
    const asOfChapterOrdinal =
      typeof opts?.asOfChapterOrdinal === 'number' && Number.isFinite(opts.asOfChapterOrdinal)
        ? opts.asOfChapterOrdinal
        : undefined;
    const scopeKey = buildAtlasSnapshotScopeKey(trimmedPath, { viewpoint, asOfChapterOrdinal });
    const capturedGen = snapshotGen;
    const capturedOpenEpoch = useAppStore.getState().projectOpenEpoch;
    const req = guard.begin(`snapshot:${scopeKey}`);
    inFlightSnapshots += 1;
    set({ atlasSnapshotLoading: true, atlasSnapshotError: null });
    try {
      const snapshot = await getAtlasProjectSnapshot(trimmedPath, opts);
      if (!req.isSameScope() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) {
        return get().atlasSnapshotsByScope[scopeKey]?.snapshot ?? null;
      }
      inFlightSnapshots = Math.max(0, inFlightSnapshots - 1);
      if (capturedGen !== snapshotGen || !req.isCurrent()) {
        set({ atlasSnapshotLoading: inFlightSnapshots > 0 });
        return get().atlasSnapshotsByScope[scopeKey]?.snapshot ?? null;
      }
      const prev = get();
      const nextByScope: Record<string, ScopedAtlasSnapshotEntry> = {};
      for (const [k, entry] of Object.entries(prev.atlasSnapshotsByScope)) {
        if (entry.projectPath === trimmedPath) nextByScope[k] = entry;
      }
      nextByScope[scopeKey] = {
        snapshot,
        projectPath: trimmedPath,
        viewpoint,
        ...(asOfChapterOrdinal !== undefined ? { asOfChapterOrdinal } : {}),
      };
      const shouldUpdateGlobal =
        viewpoint === 'author' &&
        (asOfChapterOrdinal === undefined ||
          prev.atlasSnapshot === null ||
          prev.atlasSnapshotProjectPath !== trimmedPath);
      set({
        ...(shouldUpdateGlobal
          ? {
              atlasSnapshot: snapshot,
              atlasSnapshotProjectPath: trimmedPath,
              atlasSnapshotViewpoint: viewpoint,
              atlasSnapshotAsOfChapterOrdinal: asOfChapterOrdinal ?? null,
            }
          : {}),
        atlasSnapshotsByScope: nextByScope,
        atlasSnapshotLoading: inFlightSnapshots > 0,
        atlasSnapshotError: null,
      });
      return snapshot;
    } catch (err) {
      if (!req.isSameScope() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) {
        return get().atlasSnapshotsByScope[scopeKey]?.snapshot ?? null;
      }
      inFlightSnapshots = Math.max(0, inFlightSnapshots - 1);
      if (capturedGen !== snapshotGen || !req.isCurrent()) {
        set({ atlasSnapshotLoading: inFlightSnapshots > 0 });
        return get().atlasSnapshotsByScope[scopeKey]?.snapshot ?? null;
      }
      const message = err instanceof Error ? err.message : String(err);
      set({
        atlasSnapshotLoading: inFlightSnapshots > 0,
        atlasSnapshotError: message,
      });
      return null;
    }
  },

  bootstrapAtlasNodes: async (projectPath, opts) => {
    const trimmedPath = projectPath.trim();
    if (!trimmedPath) {
      return { ok: false, createdCount: 0, message: '缺少项目路径' };
    }
    const capturedEpoch = guard.epoch;
    const capturedOpenEpoch = useAppStore.getState().projectOpenEpoch;
    set({ atlasBootstrapBusy: true });
    try {
      const result = await bootstrapAtlasFromProject(trimmedPath, opts);
      if (
        capturedEpoch === guard.epoch &&
        useAppStore.getState().projectOpenEpoch === capturedOpenEpoch
      ) {
        set({ atlasBootstrapBusy: false });
        if (result.ok) {
          snapshotGen += 1;
          set({ atlasSnapshotsByScope: {} });
          await get().refreshAtlasSnapshot(trimmedPath);
        }
      }
      return result;
    } catch (err) {
      if (
        capturedEpoch === guard.epoch &&
        useAppStore.getState().projectOpenEpoch === capturedOpenEpoch
      ) {
        set({ atlasBootstrapBusy: false });
      }
      return {
        ok: false,
        createdCount: 0,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  },

  refreshAtlasContinuityIssues: async (projectPath) => {
    const trimmedPath = projectPath.trim();
    if (!trimmedPath) {
      set({
        atlasContinuityIssues: [],
        atlasContinuityLoading: false,
        atlasContinuityError: null,
      });
      return [];
    }
    const capturedOpenEpoch = useAppStore.getState().projectOpenEpoch;
    const req = guard.begin('continuity');
    set({ atlasContinuityLoading: true, atlasContinuityError: null });
    try {
      const issues = await computeSpatialContinuityIssues(trimmedPath);
      if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) {
        return get().atlasContinuityIssues;
      }
      set({
        atlasContinuityIssues: issues,
        atlasContinuityLoading: false,
        atlasContinuityError: null,
      });
      return issues;
    } catch (err) {
      if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) {
        return get().atlasContinuityIssues;
      }
      const message = err instanceof Error ? err.message : String(err);
      set({
        atlasContinuityLoading: false,
        atlasContinuityError: message,
      });
      return [];
    }
  },
}));
