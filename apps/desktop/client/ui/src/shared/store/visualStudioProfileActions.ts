import type { StoreApi } from 'zustand';
import type { OptionalLocalVisualToolId } from '@closure/shared-contracts';
import { visualStudioApi } from '../api/visualStudioApi';
import { mergeOptionalVisualToolStatus } from '../api/optionalVisualToolHelpers';
import { sameProjectPath } from './projectRunBusy';
import { useAppStore } from './appStore';
import type { VisualStudioState } from './visualStudioTypes';
import { getDesktopBridge } from '../api/callDesktop';

let profileResourcesReqSeq = 0;
const toolPickSeq = new Map<OptionalLocalVisualToolId, number>();

export function bumpVisualProfileReqSeq(): void {
  profileResourcesReqSeq += 1;
}

export function createVisualProfileActionGroup(getProjectEpoch: () => number) {
  return (
    set: (
      partial: Partial<VisualStudioState> | ((s: VisualStudioState) => Partial<VisualStudioState>),
    ) => void,
    get: () => VisualStudioState,
  ): Pick<
    VisualStudioState,
    | 'refreshVisualProfileResources'
    | 'updateVisualDictionaryScopePrefs'
    | 'installVisualCommunityPack'
    | 'removeVisualCommunityPack'
    | 'importVisualPersonalCodex'
    | 'toggleVisualCodexSource'
    | 'removeVisualCodexSource'
    | 'downloadVisualOptionalTool'
    | 'cancelVisualOptionalToolDownload'
    | 'pickVisualOptionalToolPath'
  > => ({
    refreshVisualProfileResources: async () => {
      const app = useAppStore.getState();
      const capturedProjectEpoch = getProjectEpoch();
      const capturedOpenEpoch = app.projectOpenEpoch;
      const capturedProjectPath = app.currentProject?.path ?? null;
      const reqSeq = ++profileResourcesReqSeq;
      set({ visualProfileLoading: true, visualProfileError: null });
      const statsInput = capturedProjectPath ? { projectPath: capturedProjectPath } : undefined;
      const [statsRes, scopeRes, packsRes, sourcesRes, creditsRes, toolsRes] = await Promise.all([
        visualStudioApi.dictionaryStats(statsInput),
        visualStudioApi.getScopePrefs(),
        visualStudioApi.listCommunityPacks(),
        visualStudioApi.codexListSources(),
        visualStudioApi.creditsList(),
        visualStudioApi.publishToolsStatus(),
      ]);

      const latestApp = useAppStore.getState();
      if (
        capturedProjectEpoch !== getProjectEpoch() ||
        latestApp.projectOpenEpoch !== capturedOpenEpoch ||
        reqSeq !== profileResourcesReqSeq ||
        !sameProjectPath(capturedProjectPath, latestApp.currentProject?.path ?? null)
      ) {
        return;
      }

      const firstError =
        (!statsRes.ok && !statsRes.unavailable ? statsRes.error : null) ??
        (!scopeRes.ok && !scopeRes.unavailable ? scopeRes.error : null) ??
        (!packsRes.ok && !packsRes.unavailable ? packsRes.error : null) ??
        (!sourcesRes.ok && !sourcesRes.unavailable ? sourcesRes.error : null) ??
        (!creditsRes.ok && !creditsRes.unavailable ? creditsRes.error : null) ??
        (!toolsRes.ok && !toolsRes.unavailable ? toolsRes.error : null);

      set((state) => ({
        visualDictionaryStats: statsRes.ok ? statsRes.data : state.visualDictionaryStats,
        visualDictionaryScopePrefs: scopeRes.ok ? scopeRes.data : state.visualDictionaryScopePrefs,
        visualSafeBlurShieldEnabled: scopeRes.ok
          ? scopeRes.data.linkSafeVisualBlurShield
          : state.visualSafeBlurShieldEnabled,
        visualCommunityPacks: packsRes.ok ? packsRes.data : state.visualCommunityPacks,
        visualCodexSources: sourcesRes.ok ? sourcesRes.data : state.visualCodexSources,
        visualCredits: creditsRes.ok ? creditsRes.data : state.visualCredits,
        visualOptionalTools: toolsRes.ok ? toolsRes.data.tools : state.visualOptionalTools,
        visualAutoMosaicsHook: toolsRes.ok
          ? toolsRes.data.autoMosaicsHook
          : state.visualAutoMosaicsHook,
        visualProfileLoading: false,
        visualProfileError: firstError,
      }));
    },

    updateVisualDictionaryScopePrefs: async (patch) => {
      const res = await visualStudioApi.setScopePrefs(patch);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return null;
      }
      set({
        visualDictionaryScopePrefs: res.data,
        visualSafeBlurShieldEnabled: res.data.linkSafeVisualBlurShield,
        visualProfileError: null,
      });
      return res.data;
    },

    installVisualCommunityPack: async (input) => {
      const res = await visualStudioApi.installCommunityPack(input);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      await get().refreshVisualProfileResources();
      return true;
    },

    removeVisualCommunityPack: async (packId) => {
      const res = await visualStudioApi.removeCommunityPack(packId);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      await get().refreshVisualProfileResources();
      return res.data.removed;
    },

    importVisualPersonalCodex: async (input) => {
      const res = await visualStudioApi.codexImportLocal(input);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      await get().refreshVisualProfileResources();
      return true;
    },

    toggleVisualCodexSource: async (sourceId, enabled) => {
      const res = await visualStudioApi.codexToggleSource({ sourceId, enabled });
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      if (res.data) {
        set((state) => ({
          visualCodexSources: state.visualCodexSources.map((s) =>
            s.sourceId === sourceId ? res.data! : s,
          ),
        }));
      }
      return true;
    },

    removeVisualCodexSource: async (sourceId) => {
      const res = await visualStudioApi.codexRemoveSource(sourceId);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      set((state) => ({
        visualCodexSources: state.visualCodexSources.filter((s) => s.sourceId !== sourceId),
      }));
      return res.data.removed;
    },

    downloadVisualOptionalTool: async (descriptor) => {
      const res = await visualStudioApi.publishToolDownload({
        descriptor,
        explicitUserConfirmed: true,
      });
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      const statusRes = await visualStudioApi.publishToolsStatus();
      if (statusRes.ok) {
        set({
          visualOptionalTools: statusRes.data.tools,
          visualAutoMosaicsHook: statusRes.data.autoMosaicsHook,
        });
      }
      return true;
    },

    cancelVisualOptionalToolDownload: async (toolId) => {
      const res = await visualStudioApi.publishToolCancel(toolId);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      return res.data.cancelled;
    },

    pickVisualOptionalToolPath: async (input) => {
      const seq = (toolPickSeq.get(input.toolId) ?? 0) + 1;
      toolPickSeq.set(input.toolId, seq);
      set({ visualProfileError: null });
      const res = await visualStudioApi.pickPublishToolPath(input);
      if (toolPickSeq.get(input.toolId) !== seq) return null;
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return null;
      }
      const nextStatus = res.data.status;
      set((state) => ({
        visualOptionalTools: nextStatus
          ? mergeOptionalVisualToolStatus(state.visualOptionalTools, nextStatus)
          : state.visualOptionalTools,
        visualProfileError: null,
      }));
      return res.data;
    },
  });
}

let activeVisualBridgeRef: unknown = null;
let activeVisualUnsubs: Array<() => void> = [];

export function ensureVisualStudioEventSubscription(
  store: Pick<StoreApi<VisualStudioState>, 'getState'>,
): void {
  const currentBridge =
    typeof window !== 'undefined'
      ? ((getDesktopBridge() as { visualStudio?: unknown } | undefined)?.visualStudio ?? null)
      : null;

  if (currentBridge === activeVisualBridgeRef) return;

  for (const unsub of activeVisualUnsubs) {
    try {
      unsub();
    } catch {
      // Ignore teardown races
    }
  }
  activeVisualUnsubs = [];
  activeVisualBridgeRef = currentBridge;

  if (!currentBridge) return;

  activeVisualUnsubs = [
    visualStudioApi.onAssetsChanged((ev) => store.getState().applyVisualAssetsChangedEvent(ev)),
    visualStudioApi.onJobProgress((ev) => store.getState().applyVisualJobProgressEvent(ev)),
    visualStudioApi.onDirectorUpdated((ev) => store.getState().applyVisualDirectorUpdatedEvent(ev)),
    visualStudioApi.onToolDownloadProgress((ev) =>
      store.getState().applyVisualToolDownloadProgressEvent(ev),
    ),
    visualStudioApi.onCommunityDictInstallProgress((ev) =>
      store.getState().applyVisualCommunityDictInstallProgressEvent(ev),
    ),
  ];
}
