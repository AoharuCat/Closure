import { create } from 'zustand';
import type {
  MaterialChangedEvent,
  MaterialDeleteResult,
  MaterialDetail,
  MaterialProvenancePatchInput,
  MaterialProvenancePatchResult,
  MaterialReingestResult,
  MaterialsImportResult,
  MaterialSummary,
  MaterialUpdateNameResult,
} from '@closure/shared-contracts';
import type { ImportFileBufferEntry } from '../preload';
import { createProjectEpochGuard } from '../hooks/createProjectResource';
import {
  deleteMaterial,
  getMaterialDetail,
  importMaterials,
  listMaterials,
  reingestMaterial,
  updateMaterialName as updateMaterialNameApi,
  updateMaterialProvenance,
} from '../api/materials';
import { useAppStore } from './appStore';
import { getDesktopBridge } from '../api/callDesktop';

type MaterialScope = 'project' | 'global';

export const MATERIALS_EVENT_DEBOUNCE_MS = 150;

export type MaterialsImportFeedback = Extract<MaterialsImportResult, { ok: true }>;

export type MaterialsImportBatchInput =
  | string[]
  | {
      absolutePaths?: string[];
      buffers?: ImportFileBufferEntry[];
    };

export type MaterialsState = {
  materialsScope: MaterialScope;
  materialsListLoadedFor: string | null;
  materialsList: MaterialSummary[];
  materialsListLoading: boolean;
  materialsListError: string | null;

  materialDetail: MaterialDetail | null;
  materialDetailId: string | null;
  materialDetailLoading: boolean;
  materialDetailError: string | null;

  materialsImporting: boolean;
  materialsImportProgress: { done: number; total: number } | null;
  materialsImportFeedback: MaterialsImportFeedback | null;

  materialsEventsSubscribed: boolean;
  materialsPageVisible: boolean;

  setMaterialsScope: (scope: MaterialScope) => void;
  loadMaterialsList: (force?: boolean) => Promise<void>;
  loadMaterialDetail: (materialId: string, force?: boolean) => Promise<void>;
  clearMaterialDetail: () => void;
  importMaterialFiles: (input: MaterialsImportBatchInput) => Promise<MaterialsImportResult>;
  deleteMaterialById: (materialId: string) => Promise<MaterialDeleteResult>;
  reingestMaterialById: (materialId: string) => Promise<MaterialReingestResult>;
  patchMaterialProvenance: (
    materialId: string,
    patch: MaterialProvenancePatchInput['patch'],
  ) => Promise<MaterialProvenancePatchResult>;
  updateMaterialName: (materialId: string, name: string) => Promise<MaterialUpdateNameResult>;
  subscribeMaterialEvents: () => void;
  handleMaterialChanged: (event: MaterialChangedEvent) => void;
  onMaterialsPageVisibility: (visible: boolean) => void;
};

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let listInFlight: { seq: number; key: string } | null = null;
let burstTimer: ReturnType<typeof setTimeout> | null = null;
let burstHitScope = false;
let burstDetailIds = new Set<string>();

const cancelBurst = () => {
  if (burstTimer !== null) {
    clearTimeout(burstTimer);
    burstTimer = null;
  }
  burstHitScope = false;
  burstDetailIds = new Set();
};

const guard = createProjectEpochGuard({
  domainId: 'materials',
  getProject: () => useAppStore.getState().currentProject,
  onReset: () => {
    cancelBurst();
    listInFlight = null;
    useMaterialsStore.setState({
      materialsListLoadedFor: null,
      materialsList: [],
      materialsListLoading: false,
      materialsListError: null,
      materialDetail: null,
      materialDetailId: null,
      materialDetailLoading: false,
      materialDetailError: null,
      materialsImporting: false,
      materialsImportProgress: null,
      materialsImportFeedback: null,
    });
  },
});

const isMaterialsVisible = () => {
  const s = useAppStore.getState();
  return (s.currentProject ? s.activePage : (s.homeSection ?? s.activePage)) === 'materials';
};

export const useMaterialsStore = create<MaterialsState>()((set, get) => {
  const captureLaneScope = (channel?: string) => {
    const scope = get().materialsScope;
    const capturedOpenEpoch = useAppStore.getState().projectOpenEpoch;
    const token = guard.begin(channel);
    const isScopeValid = () =>
      useAppStore.getState().projectOpenEpoch === capturedOpenEpoch &&
      (scope === 'project' ? token.isSameScope() : token.epoch === guard.epoch);
    return {
      scope,
      token,
      projectId: token.projectId,
      isScopeValid,
      isCurrent: () =>
        useAppStore.getState().projectOpenEpoch === capturedOpenEpoch &&
        (scope === 'project'
          ? token.isCurrent()
          : token.epoch === guard.epoch && token.isCurrent()),
    };
  };

  const fireBurst = () => {
    burstTimer = null;
    const hitScope = burstHitScope;
    const detailIds = burstDetailIds;
    burstHitScope = false;
    burstDetailIds = new Set();
    if (!hitScope || !isMaterialsVisible()) return;
    void get().loadMaterialsList(true);
    const s = get();
    if (s.materialDetailId !== null && detailIds.has(s.materialDetailId)) {
      void get().loadMaterialDetail(s.materialDetailId, true);
    }
  };

  return {
    materialsScope: 'project',
    materialsListLoadedFor: null,
    materialsList: [],
    materialsListLoading: false,
    materialsListError: null,
    materialDetail: null,
    materialDetailId: null,
    materialDetailLoading: false,
    materialDetailError: null,
    materialsImporting: false,
    materialsImportProgress: null,
    materialsImportFeedback: null,
    materialsEventsSubscribed: false,
    materialsPageVisible: false,

    setMaterialsScope: (scope) => {
      if (get().materialsScope === scope) return;
      set({
        materialsScope: scope,
        materialsListLoadedFor: null,
        materialsList: [],
        materialsListError: null,
      });
      void get().loadMaterialsList(false);
    },

    loadMaterialsList: async (force = false) => {
      const scope = get().materialsScope;
      const projectId = useAppStore.getState().currentProject?.projectId ?? null;
      if (scope === 'project' && !projectId) {
        guard.cancelChannel('list');
        listInFlight = null;
        set({
          materialsList: [],
          materialsListLoading: false,
          materialsListError: null,
          materialsListLoadedFor: null,
        });
        return;
      }
      const key = scope === 'project' ? `project:${projectId ?? ''}` : 'global:';
      if (!force && get().materialsListLoadedFor === key) return;
      if (!force && listInFlight?.key === key) return;
      const captured = captureLaneScope('list');
      listInFlight = { seq: captured.token.seq, key };
      set({ materialsListLoading: true, materialsListError: null });
      try {
        const rows = await listMaterials({
          scope,
          ...(scope === 'project' && projectId !== null ? { projectId } : {}),
        });
        if (!captured.isCurrent() || get().materialsScope !== scope) return;
        set({ materialsList: rows, materialsListLoading: false, materialsListLoadedFor: key });
      } catch (err) {
        if (!captured.isCurrent() || get().materialsScope !== scope) return;
        set({ materialsListLoading: false, materialsListError: errorReason(err) });
      } finally {
        if (listInFlight?.seq === captured.token.seq) listInFlight = null;
      }
    },

    loadMaterialDetail: async (materialId, force = false) => {
      const s = get();
      if (!force && s.materialDetailId === materialId && s.materialDetail !== null) return;
      const captured = captureLaneScope('detail');
      set({ materialDetailLoading: true, materialDetailId: materialId, materialDetailError: null });
      try {
        const detail = await getMaterialDetail(materialId);
        if (!captured.isCurrent()) return;
        set({ materialDetail: detail, materialDetailLoading: false });
      } catch (err) {
        if (!captured.isCurrent()) return;
        set({
          materialDetail: null,
          materialDetailLoading: false,
          materialDetailError: errorReason(err),
        });
      }
    },

    clearMaterialDetail: () => {
      guard.cancelChannel('detail');
      set({
        materialDetail: null,
        materialDetailId: null,
        materialDetailLoading: false,
        materialDetailError: null,
      });
    },

    importMaterialFiles: async (input) => {
      const captured = captureLaneScope('write');
      const { scope, projectId } = captured;
      if (scope === 'project' && !projectId) {
        return { ok: false, error: 'invalid-input', message: '无打开项目（project 车道不可导入）' };
      }
      const normalized = Array.isArray(input) ? { absolutePaths: input } : input;
      const absolutePaths = normalized.absolutePaths?.filter((p) => p.length > 0);
      const buffers = normalized.buffers;
      const total = (absolutePaths?.length ?? 0) + (buffers?.length ?? 0);
      if (total === 0) {
        return { ok: false, error: 'invalid-input', message: '空导入列表' };
      }
      if (get().materialsImporting) {
        return { ok: false, error: 'invalid-input', message: '导入进行中——请等当前批次完成再导入' };
      }
      set({ materialsImporting: true, materialsImportProgress: { done: 0, total } });
      try {
        const result = await importMaterials({
          scope,
          ...(scope === 'project' && projectId !== null ? { projectId } : {}),
          ...(absolutePaths && absolutePaths.length > 0 ? { absolutePaths } : {}),
          ...(buffers && buffers.length > 0 ? { buffers } : {}),
        });
        if (!captured.isScopeValid()) return result;
        set({ materialsImportProgress: { done: total, total } });
        set({
          materialsImporting: false,
          materialsImportProgress: null,
          ...(result.ok ? { materialsImportFeedback: result } : {}),
        });
        void get().loadMaterialsList(true);
        return result;
      } catch (err) {
        if (captured.isScopeValid()) {
          set({ materialsImportProgress: { done: total, total } });
          set({ materialsImporting: false, materialsImportProgress: null });
        }
        throw err;
      }
    },

    deleteMaterialById: async (materialId) => {
      const captured = captureLaneScope('write');
      const result = await deleteMaterial(materialId);
      if (!captured.isScopeValid()) return result;
      if (
        result.ok &&
        result.removedSourceFile === true &&
        result.removedDerivedFile === true &&
        get().materialDetailId === materialId
      ) {
        get().clearMaterialDetail();
      }
      void get().loadMaterialsList(true);
      return result;
    },

    reingestMaterialById: async (materialId) => {
      const captured = captureLaneScope('write');
      const result = await reingestMaterial(materialId);
      if (!captured.isScopeValid()) return result;
      void get().loadMaterialsList(true);
      return result;
    },

    patchMaterialProvenance: async (materialId, patch) => {
      const captured = captureLaneScope('write');
      const result = await updateMaterialProvenance({ materialId, patch });
      if (!captured.isScopeValid()) return result;
      if (result.ok) {
        void get().loadMaterialDetail(materialId, true);
        void get().loadMaterialsList(true);
      }
      return result;
    },

    updateMaterialName: async (materialId, name) => {
      const captured = captureLaneScope('write');
      const result = await updateMaterialNameApi({ materialId, name });
      if (!captured.isScopeValid()) return result;
      if (result.ok) {
        void get().loadMaterialDetail(materialId, true);
        void get().loadMaterialsList(true);
      }
      return result;
    },

    subscribeMaterialEvents: () => {
      if (get().materialsEventsSubscribed) return;
      const bridge = getDesktopBridge();
      if (!bridge?.assets?.onMaterialChanged) return;
      try {
        bridge.assets.onMaterialChanged((event) => {
          get().handleMaterialChanged(event);
        });
        set({ materialsEventsSubscribed: true });
      } catch {
        // Swallow partial bridge error so retry stays safe.
      }
    },

    handleMaterialChanged: (event) => {
      if (!isMaterialsVisible()) return;
      const s = get();
      if (event.scope !== s.materialsScope) return;
      if (
        event.scope === 'project' &&
        event.projectId != null &&
        event.projectId !== useAppStore.getState().currentProject?.projectId
      ) {
        return;
      }
      if (event.reason === 'imported' && s.materialsImportProgress !== null) {
        const { done, total } = s.materialsImportProgress;
        set({ materialsImportProgress: { done: Math.min(done + 1, total), total } });
      }
      burstHitScope = true;
      if (event.materialId !== undefined && s.materialDetailId === event.materialId) {
        burstDetailIds.add(event.materialId);
      }
      if (burstTimer === null) {
        burstTimer = setTimeout(fireBurst, MATERIALS_EVENT_DEBOUNCE_MS);
      }
    },

    onMaterialsPageVisibility: (visible) => {
      if (visible === get().materialsPageVisible) return;
      set({ materialsPageVisible: visible });
      if (!visible) return;
      void get().loadMaterialsList(true);
      const id = get().materialDetailId;
      if (id !== null) void get().loadMaterialDetail(id, true);
    },
  };
});
