import { create } from 'zustand';
import { assetCardTypeSchema } from '@closure/shared-contracts';
import { registerDomainStoreReset } from './resetRegistry';
import { storage } from './storage';
import { normalizeProjectPathForCompare } from './projectRunBusy';
import { useAppStore } from './appStore';

export type SettingPageTab = 'cards' | 'docs' | 'tables';

const CARD_TYPE_VALUES: readonly string[] = assetCardTypeSchema.options;
export type SettingTypeFilter = 'all' | 'other' | (typeof assetCardTypeSchema.options)[number];

export type SettingViewState = {
  selectedCardId: string | null;
  tab: SettingPageTab;
  typeFilter: SettingTypeFilter;
};

const DEFAULT_VIEW_STATE: SettingViewState = {
  selectedCardId: null,
  tab: 'cards',
  typeFilter: 'all',
};

const VIEW_STATE_KEY_PREFIX = 'setting_view_state:';

function viewStateStorageKey(projectPath: string): string {
  return VIEW_STATE_KEY_PREFIX + normalizeProjectPathForCompare(projectPath);
}

function persistViewState(state: SettingViewState, projectPath: string | null | undefined): void {
  if (!projectPath) return;
  storage.set(viewStateStorageKey(projectPath), state);
}

function coerceSettingTypeFilter(raw: unknown): SettingTypeFilter {
  if (raw === 'all' || raw === 'other') return raw;
  return CARD_TYPE_VALUES.includes(raw as string) ? (raw as SettingTypeFilter) : 'all';
}

function coerceSavedViewState(raw: unknown): SettingViewState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    selectedCardId:
      typeof r.selectedCardId === 'string' && r.selectedCardId.length > 0 ? r.selectedCardId : null,
    tab: r.tab === 'docs' || r.tab === 'tables' ? r.tab : 'cards',
    typeFilter: coerceSettingTypeFilter(r.typeFilter),
  };
}

export type SettingState = {
  settingView: SettingViewState;
  settingViewHydratedPath: string | null;
  settingDetailOpenPending: boolean;
  selectSettingCard: (id: string | null) => void;
  setSettingTab: (tab: SettingPageTab) => void;
  setSettingTypeFilter: (filter: SettingTypeFilter) => void;
  requestSettingDetailOpen: () => void;
  consumeSettingDetailOpenRequest: () => void;
  hydrateSettingViewState: () => void;
};

export const useSettingStore = create<SettingState>()((set, get) => {
  const applyView = (partial: Partial<SettingViewState>) => {
    const projectPath = useAppStore.getState().currentProject?.path;
    const hydrated =
      typeof projectPath === 'string' && get().settingViewHydratedPath === projectPath;
    const base = hydrated
      ? get().settingView
      : ((projectPath
          ? coerceSavedViewState(storage.get<unknown>(viewStateStorageKey(projectPath), null))
          : null) ?? { ...DEFAULT_VIEW_STATE });
    const settingView = { ...base, ...partial };
    persistViewState(settingView, projectPath);
    set(
      projectPath && !hydrated
        ? { settingView, settingViewHydratedPath: projectPath }
        : { settingView },
    );
  };

  return {
    settingView: { ...DEFAULT_VIEW_STATE },
    settingViewHydratedPath: null,
    settingDetailOpenPending: false,

    selectSettingCard: (id) => applyView({ selectedCardId: id }),
    setSettingTab: (tab) => applyView({ tab }),
    setSettingTypeFilter: (filter) => applyView({ typeFilter: filter }),
    requestSettingDetailOpen: () => set({ settingDetailOpenPending: true }),
    consumeSettingDetailOpenRequest: () => set({ settingDetailOpenPending: false }),

    hydrateSettingViewState: () => {
      const projectPath = useAppStore.getState().currentProject?.path;
      if (!projectPath) return;
      if (get().settingViewHydratedPath === projectPath) return;
      const saved = coerceSavedViewState(
        storage.get<unknown>(viewStateStorageKey(projectPath), null),
      );
      set({
        settingViewHydratedPath: projectPath,
        settingView: saved ?? { ...DEFAULT_VIEW_STATE },
      });
    },
  };
});

registerDomainStoreReset('setting', () => {
  useSettingStore.setState({
    settingView: { ...DEFAULT_VIEW_STATE },
    settingViewHydratedPath: null,
    settingDetailOpenPending: false,
  });
});
