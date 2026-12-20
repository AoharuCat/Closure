import { lazy } from 'react';

export const GeneralSettingsPage = lazy(() =>
  import('./GeneralSettingsPage').then((m) => ({ default: m.GeneralSettingsPage })),
);
export const AppearanceSettingsPage = lazy(() =>
  import('./AppearanceSettingsPage').then((m) => ({ default: m.AppearanceSettingsPage })),
);
export const WritingSettingsPage = lazy(() =>
  import('./WritingSettingsPage').then((m) => ({ default: m.WritingSettingsPage })),
);
export const AgentSettingsPage = lazy(() =>
  import('./AgentSettingsPage').then((m) => ({ default: m.AgentSettingsPage })),
);
export const PersonaSettingsPage = lazy(() =>
  import('./PersonaSettingsPage').then((m) => ({ default: m.PersonaSettingsPage })),
);
export const AboutSettingsPage = lazy(() =>
  import('./AboutSettingsPage').then((m) => ({ default: m.AboutSettingsPage })),
);
export const StudioServiceSettingsPage = lazy(() =>
  import('./StudioServiceSettingsPage').then((m) => ({ default: m.StudioServiceSettingsPage })),
);
export const StudioPreferencesSettingsPage = lazy(() =>
  import('./StudioPreferencesSettingsPage').then((m) => ({
    default: m.StudioPreferencesSettingsPage,
  })),
);
export const StudioDictionarySettingsPage = lazy(() =>
  import('./StudioDictionarySettingsPage').then((m) => ({
    default: m.StudioDictionarySettingsPage,
  })),
);
export const ModelSettingsPage = lazy(() =>
  import('../../../features/model-settings/ModelSettingsPage').then((m) => ({
    default: m.ModelSettingsPage,
  })),
);
export const KbIndexSettingsPage = lazy(() =>
  import('../../../features/kb-index/KbIndexSettingsPage').then((m) => ({
    default: m.KbIndexSettingsPage,
  })),
);
export const ResearchSettingsPage = lazy(() =>
  import('../../../features/research-settings/ResearchSettingsPage').then((m) => ({
    default: m.ResearchSettingsPage,
  })),
);
export const UsageSettingsPage = lazy(() =>
  import('../../../features/usage/UsageSettingsPage').then((m) => ({
    default: m.UsageSettingsPage,
  })),
);
export const PrivacySettingsPage = lazy(() =>
  import('../../../features/observability/PrivacySettingsPage').then((m) => ({
    default: m.PrivacySettingsPage,
  })),
);
export const CloudSyncSettingsPage = lazy(() =>
  import('../../../features/cloud-sync/CloudSyncSettingsPage').then((m) => ({
    default: m.CloudSyncSettingsPage,
  })),
);
