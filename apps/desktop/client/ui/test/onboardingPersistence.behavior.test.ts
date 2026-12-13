import { create } from 'zustand';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ONBOARDING_V2_VERSION,
  ONBOARDING_V3_VERSION,
  type OnboardingModalMode,
  type UserPreferencesConfig,
} from '@closure/shared-contracts';
import {
  GUIDE_OPENED_EVENT,
  createSettingsSlice,
  registerGuideOpenListener,
  type SettingsSlice,
} from '../src/shared/store/settingsSlice';
import {
  clearAntigravityKeyAutoProvisioned,
  markAntigravityKeyAutoProvisioned,
} from '../src/shared/model/antigravityAutoProvisionState';

const progress = {
  contentVersion: 'v1',
  status: 'in-progress' as const,
  sections: { resources: 'deferred' as const },
};
const store = () => create<SettingsSlice>()((...args) => createSettingsSlice(...args));
let disk: UserPreferencesConfig;
let savedPayloads: UserPreferencesConfig[];

beforeEach(() => {
  clearAntigravityKeyAutoProvisioned();
  savedPayloads = [];
  disk = {
    theme: 'dark',
    locale: 'zh-CN',
    interfaceScale: 1.15,
    onboarding: progress,
    preferencesPresence: 'present',
  };
  Object.assign(window, {
    closureDesktop: {
      settings: {
        loadUserPreferences: vi.fn(async () => structuredClone(disk)),
        listImportedFonts: vi.fn(async () => []),
        saveUserPreferences: vi.fn(async (next: UserPreferencesConfig) => {
          savedPayloads.push(structuredClone(next));
          // Mirror configIpc.ts L1754: retain omitted owner-specific budget keys from disk.
          const merged: UserPreferencesConfig = structuredClone(next);
          if (!Object.hasOwn(next, 'budgetSoftCny') && disk.budgetSoftCny !== undefined) {
            merged.budgetSoftCny = disk.budgetSoftCny;
          }
          if (!Object.hasOwn(next, 'budgetHardCny') && disk.budgetHardCny !== undefined) {
            merged.budgetHardCny = disk.budgetHardCny;
          }
          merged.preferencesPresence = 'present';
          disk = merged;
        }),
      },
    },
  });
});

describe('guide uses the existing preference pipeline', () => {
  it('retains guide progress in a later appearance save and across a fresh store load', async () => {
    const first = store();
    await first.getState().loadUserPreferences();
    first.getState().setTheme('light');
    expect(disk.onboarding).toEqual(progress);
    const second = store();
    await second.getState().loadUserPreferences();
    expect(second.getState()).toMatchObject({
      onboarding: progress,
      theme: 'light',
      locale: 'zh-CN',
      interfaceScale: 1.15,
    });
  });
  it('awaits guide persistence and propagates failure without reporting completed progress', async () => {
    const current = store();
    await current.getState().loadUserPreferences();
    vi.mocked(window.closureDesktop!.settings.saveUserPreferences).mockRejectedValueOnce(
      new Error('disk-full'),
    );
    await expect(
      current.getState().persistOnboarding({ ...progress, status: 'completed' }),
    ).rejects.toThrow('disk-full');
    expect(current.getState().onboarding).toEqual(progress);
    expect(disk.onboarding).toEqual(progress);
  });
  it('does not overwrite defaults over unread or failed preferences', async () => {
    const current = store();
    await expect(current.getState().persistOnboarding(progress)).rejects.toThrow(
      'preferences-unavailable',
    );
    expect(window.closureDesktop!.settings.saveUserPreferences).not.toHaveBeenCalled();
  });
  it('opens and closes without changing preferences or session state', async () => {
    const current = store();
    await current.getState().loadUserPreferences();
    const saved = structuredClone(disk);
    current.getState().openGuide('resources');
    current.getState().closeGuide();
    current.getState().openGuide();
    expect(current.getState().guideSection).toBe('resources');
    expect(disk).toEqual(saved);
    expect(window.closureDesktop!.settings.saveUserPreferences).not.toHaveBeenCalled();
  });
});

describe('compact onboarding v3 state machine and legacy protection', () => {
  it('auto-opens full mode for brand-new users and never re-opens after complete or skip', async () => {
    disk = { theme: 'system', locale: 'zh-CN', preferencesPresence: 'absent' };
    const first = store();
    await first.getState().loadUserPreferences();
    expect(first.getState().resolveAutoOnboardingMode()).toBe('full');

    first.getState().openGuide('full');
    expect(first.getState()).toMatchObject({ guideOpen: true, onboardingModalMode: 'full' });

    await first.getState().completeOnboarding(4);
    expect(first.getState().guideOpen).toBe(false);
    expect(disk.onboarding).toEqual({
      contentVersion: ONBOARDING_V3_VERSION,
      status: 'completed',
      sections: {},
      wizardStep: 4,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });

    const reloaded = store();
    await reloaded.getState().loadUserPreferences();
    expect(reloaded.getState().resolveAutoOnboardingMode()).toBeNull();

    // Skipping on step 2 for another brand-new user also writes whatsNewSeenVersion and suppresses future popups
    disk = { theme: 'system', locale: 'en-US', preferencesPresence: 'absent' };
    const skipUser = store();
    await skipUser.getState().loadUserPreferences();
    expect(skipUser.getState().resolveAutoOnboardingMode()).toBe('full');
    await skipUser.getState().skipOnboarding(2);
    expect(disk.onboarding).toEqual({
      contentVersion: ONBOARDING_V3_VERSION,
      status: 'dismissed',
      sections: {},
      wizardStep: 2,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });
    const afterSkip = store();
    await afterSkip.getState().loadUserPreferences();
    expect(afterSkip.getState().resolveAutoOnboardingMode()).toBeNull();
  });

  it('auto-opens whats-new exactly once for legacy upgraded users without overwriting preferences, budgets, tourStatus, or modelConfig', async () => {
    const legacyOnboarding = {
      contentVersion: ONBOARDING_V2_VERSION,
      status: 'completed' as const,
      sections: { preferences: 'seen' as const, resources: 'deferred' as const },
      wizardStep: 4,
      tourStatus: 'completed' as const,
      tourStep: 5,
    };
    disk = {
      theme: 'dark',
      themePalette: 'skyline',
      locale: 'zh-CN',
      interfaceScale: 1.2,
      budgetSoftCny: 60,
      budgetHardCny: 120,
      onboarding: legacyOnboarding,
      preferencesPresence: 'present',
    };

    const current = store();
    current.setState({
      modelConfig: {
        keys: [
          {
            id: 'k-legacy',
            provider: 'deepseek',
            apiKey: 'sk-test',
            model: 'deepseek-chat',
            enabled: true,
          } as never,
        ],
      },
    });
    await current.getState().loadUserPreferences();
    expect(current.getState().resolveAutoOnboardingMode()).toBe('whats-new');

    current.getState().openWhatsNewGuide();
    expect(current.getState()).toMatchObject({ guideOpen: true, onboardingModalMode: 'whats-new' });

    await current.getState().dismissWhatsNewGuide();
    expect(current.getState().guideOpen).toBe(false);

    // Only whatsNewSeenVersion is merged; all legacy onboarding fields stay intact
    expect(disk.onboarding).toEqual({
      ...legacyOnboarding,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });
    // Preferences, budgets, and modelConfig are untouched
    expect(disk.theme).toBe('dark');
    expect(disk.themePalette).toBe('skyline');
    expect(disk.locale).toBe('zh-CN');
    expect(disk.interfaceScale).toBe(1.2);
    expect(disk.budgetSoftCny).toBe(60);
    expect(disk.budgetHardCny).toBe(120);
    expect(Object.hasOwn(savedPayloads[0]!, 'budgetSoftCny')).toBe(false);
    expect(Object.hasOwn(savedPayloads[0]!, 'budgetHardCny')).toBe(false);
    expect(current.getState().modelConfig.keys).toHaveLength(1);

    // Subsequent startup never auto-opens again
    const nextBoot = store();
    await nextBoot.getState().loadUserPreferences();
    expect(nextBoot.getState().resolveAutoOnboardingMode()).toBeNull();
  });

  it('classifies legacy users without an onboarding key (present preferences or configured models) as whats-new once', async () => {
    disk = { theme: 'light', locale: 'en-US', preferencesPresence: 'present' };
    const presentOnly = store();
    await presentOnly.getState().loadUserPreferences();
    expect(presentOnly.getState().resolveAutoOnboardingMode()).toBe('whats-new');
    await presentOnly.getState().dismissWhatsNewGuide();
    expect(disk.onboarding).toEqual({
      contentVersion: ONBOARDING_V3_VERSION,
      status: 'completed',
      sections: {},
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });
    expect(presentOnly.getState().resolveAutoOnboardingMode()).toBeNull();

    // Absent preferences file but pre-existing configured model key
    disk = { theme: 'system', locale: 'zh-CN', preferencesPresence: 'absent' };
    const modelOnly = store();
    modelOnly.setState({
      modelConfig: {
        keys: [
          {
            id: 'k-existing',
            provider: 'openai',
            apiKey: 'sk-old',
            model: 'gpt-4o',
            enabled: true,
          } as never,
        ],
      },
    });
    await modelOnly.getState().loadUserPreferences();
    expect(modelOnly.getState().resolveAutoOnboardingMode()).toBe('whats-new');
  });

  it('keeps brand-new users in full 1/4 onboarding when only auto-provisioned Antigravity CLI key is present and routes existing users to whats-new (P1-1)', async () => {
    // 1. Clean profile (0 projects, absent preferences) + ONLY auto-provisioned antigravity-cli key -> 'full'
    disk = { theme: 'system', locale: 'zh-CN', preferencesPresence: 'absent' };
    markAntigravityKeyAutoProvisioned('key_001');
    const freshWithAutoAgy = store();
    freshWithAutoAgy.setState({
      modelConfig: {
        keys: [
          {
            id: 'key_001',
            name: 'Antigravity CLI',
            protocol: 'antigravity-cli',
            models: [
              {
                id: 'gemini-4-neon-high',
                alias: 'Gemini 4 Neon',
                capability: 'text',
                enabled: true,
              },
            ],
          },
        ],
        taskModels: {
          writing: { keyId: 'key_001', modelId: 'gemini-4-neon-high' },
        },
      },
    });
    await freshWithAutoAgy.getState().loadUserPreferences();
    expect(freshWithAutoAgy.getState().resolveAutoOnboardingMode()).toBe('full');

    // Sandbox showcase project (00000) alone still counts as brand-new -> 'full'
    (freshWithAutoAgy.setState as (patch: Record<string, unknown>) => void)({
      recentProjects: [
        {
          projectId: '00000',
          name: 'Showcase',
          path: '/showcase',
          type: 'novel',
          isSandboxShowcase: true,
        },
      ],
    });
    expect(freshWithAutoAgy.getState().resolveAutoOnboardingMode()).toBe('full');

    // 2. Real existing user project + auto-provisioned AGY -> 'whats-new'
    (freshWithAutoAgy.setState as (patch: Record<string, unknown>) => void)({
      recentProjects: [
        { projectId: 'novel-1', name: 'My Novel', path: '/my-novel', type: 'novel' },
      ],
    });
    expect(freshWithAutoAgy.getState().resolveAutoOnboardingMode()).toBe('whats-new');

    // 3. Manually configured Antigravity key (marker cleared) + 0 projects -> 'whats-new'
    (freshWithAutoAgy.setState as (patch: Record<string, unknown>) => void)({
      recentProjects: [],
    });
    clearAntigravityKeyAutoProvisioned('key_001');
    expect(freshWithAutoAgy.getState().resolveAutoOnboardingMode()).toBe('whats-new');
  });

  it('supports manual reopen in full and whats-new modes without downgrading completed status', async () => {
    const completedProgress = {
      contentVersion: ONBOARDING_V2_VERSION,
      status: 'completed' as const,
      sections: { preferences: 'seen' as const },
      wizardStep: 4,
      tourStatus: 'skipped' as const,
      tourStep: 2,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    };
    disk = {
      theme: 'dark',
      locale: 'zh-CN',
      onboarding: completedProgress,
      preferencesPresence: 'present',
    };
    const current = store();
    await current.getState().loadUserPreferences();
    expect(current.getState().resolveAutoOnboardingMode()).toBeNull();

    current.getState().openGuide('whats-new');
    expect(current.getState()).toMatchObject({ guideOpen: true, onboardingModalMode: 'whats-new' });

    current.getState().reopenFullOnboarding();
    expect(current.getState()).toMatchObject({
      guideOpen: true,
      onboardingModalMode: 'full',
      guideSection: 'preferences',
    });

    current.getState().openGuide('connections', 'whats-new');
    expect(current.getState()).toMatchObject({
      guideOpen: true,
      onboardingModalMode: 'whats-new',
      guideSection: 'connections',
    });

    // Skipping after manually reopening full mode keeps status === 'completed'
    current.getState().reopenFullOnboarding('connections');
    await current.getState().skipOnboarding(2);
    expect(disk.onboarding).toEqual(completedProgress);
  });

  it('notifies anti-overlap tour listeners synchronously whenever the guide modal opens', () => {
    const current = store();
    const listenerModes: OnboardingModalMode[] = [];
    const eventModes: OnboardingModalMode[] = [];
    let tourActive = true;

    const unsubscribe = registerGuideOpenListener((mode) => {
      listenerModes.push(mode);
      if (tourActive) {
        tourActive = false;
      }
    });
    const onEvent = (ev: Event) => {
      eventModes.push((ev as CustomEvent<{ mode: OnboardingModalMode }>).detail.mode);
    };
    window.addEventListener(GUIDE_OPENED_EVENT, onEvent);

    try {
      current.getState().openWhatsNewGuide();
      expect(tourActive).toBe(false);
      expect(listenerModes).toEqual(['whats-new']);
      expect(eventModes).toEqual(['whats-new']);

      current.getState().reopenFullOnboarding();
      expect(listenerModes).toEqual(['whats-new', 'full']);
      expect(eventModes).toEqual(['whats-new', 'full']);

      unsubscribe();
      current.getState().openGuide('preferences');
      expect(listenerModes).toEqual(['whats-new', 'full']);
      expect(eventModes).toEqual(['whats-new', 'full', 'full']);
    } finally {
      unsubscribe();
      window.removeEventListener(GUIDE_OPENED_EVENT, onEvent);
    }
  });
});
