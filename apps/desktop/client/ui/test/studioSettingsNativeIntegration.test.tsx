import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import {
  StudioServiceSettingsPage,
  syncNovelAiIntoModelConfig,
} from '../src/shared/components/settings/StudioServiceSettingsPage';
import { StudioPreferencesSettingsPage } from '../src/shared/components/settings/StudioPreferencesSettingsPage';
import { StudioDictionarySettingsPage } from '../src/shared/components/settings/StudioDictionarySettingsPage';
import { ProviderDetail } from '../src/features/model-settings/ProviderDetail';
import { emptyKeyDraft } from '../src/features/model-settings/utils';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  window.localStorage.clear();
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    theme: 'light',
    modelConfig: { keys: [] },
    setModelConfig: vi.fn(async (next: ModelConfig) => {
      useAppStore.setState({ modelConfig: next });
    }),
    openSettingsSection: vi.fn(),
  } as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('NovelAI Prompt Studio v2.0.6 native settings integration', () => {
  it('syncs NovelAI token and baseUrl into ModelConfig with official v5/v4.5/v4 models', () => {
    const empty: ModelConfig = { keys: [] };
    const next = syncNovelAiIntoModelConfig(empty, {
      token: 'pst-test-token-123456',
      baseUrl: 'https://image.novelai.net',
    });
    expect(next.keys).toHaveLength(1);
    const key = next.keys[0]!;
    expect(key.id).toBe('novelai-official');
    expect(key.protocol).toBe('openai-compatible');
    expect(key.baseUrl).toBe('https://image.novelai.net');
    expect(key.apiKey).toBe('pst-test-token-123456');
    expect(key.models.map((m) => m.id)).toEqual([
      'nai-diffusion-5-full',
      'nai-diffusion-5-curated',
      'nai-diffusion-4-5-full',
      'nai-diffusion-4-5-curated',
      'nai-diffusion-4-full',
      'nai-diffusion-4-curated-preview',
    ]);
    expect(key.models.every((m) => m.imageApi === 'novelai' && m.capability === 'image')).toBe(
      true,
    );
  });

  it('renders StudioServiceSettingsPage, StudioPreferencesSettingsPage, and StudioDictionarySettingsPage cleanly', async () => {
    render(
      <ClosureFluentProvider>
        <StudioServiceSettingsPage t={t} />
        <StudioPreferencesSettingsPage t={t} />
        <StudioDictionarySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    expect(screen.getByText('NovelAI 官方直连 / 中转服务')).toBeInTheDocument();
    expect(screen.getByText('工作台默认生成参数')).toBeInTheDocument();
    expect(screen.getByText('Danbooru 与自定义翻译词典管理')).toBeInTheDocument();

    const saveBtn = screen.getByRole('button', { name: '保存并同步连接' });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(useAppStore.getState().modelConfig.keys).toHaveLength(1);
    });
  });

  it('fills NovelAI official preset models with imageApi="novelai" in ProviderDetail', () => {
    const updateDraft = vi.fn();
    const fakeLib = {
      draft: emptyKeyDraft(),
      selectedKey: null,
      selectedKeyId: null,
      loading: false,
      saving: false,
      testing: false,
      discovering: false,
      error: null,
      statusMessage: null,
      testStatus: null,
      modelSearch: '',
      expandedModelIds: new Set<string>(),
      discoveredModels: [],
      discoverySummary: null,
      updateDraft,
      selectKey: vi.fn(),
      startNewKey: vi.fn(),
      resetDraft: vi.fn(),
      deleteKey: vi.fn(),
      testConnection: vi.fn(),
      discoverModels: vi.fn(),
      addDiscoveredModel: vi.fn(),
      addAllDiscoveredModels: vi.fn(),
      addManualModel: vi.fn(),
      updateModel: vi.fn(),
      removeModel: vi.fn(),
      toggleModelExpanded: vi.fn(),
      setModelSearch: vi.fn(),
      clearFeedback: vi.fn(),
    } as never;

    render(
      <ClosureFluentProvider>
        <ProviderDetail lib={fakeLib} onBack={() => {}} onSave={() => {}} t={t} />
      </ClosureFluentProvider>,
    );

    const presetBtn = screen.getByRole('button', { name: /一键填充 NovelAI 官方预设/ });
    act(() => {
      fireEvent.click(presetBtn);
    });
    expect(updateDraft).toHaveBeenCalledTimes(1);
    const updated = updateDraft.mock.calls[0]![0];
    expect(updated.baseUrl).toBe('https://image.novelai.net');
    expect(updated.models.map((m: { id: string }) => m.id)).toEqual([
      'nai-diffusion-5-full',
      'nai-diffusion-5-curated',
      'nai-diffusion-4-5-full',
      'nai-diffusion-4-5-curated',
      'nai-diffusion-4-full',
      'nai-diffusion-4-curated-preview',
    ]);
    expect(updated.models.every((m: { imageApi?: string }) => m.imageApi === 'novelai')).toBe(true);
  });

  it('opens Studio Service settings from the native toolbar button', async () => {
    const openSettingsSection = vi.fn();
    useAppStore.setState({
      currentProject: { projectId: 'proj-1', path: 'C:/Test/Novel', name: 'Novel', type: 'novel' },
      openSettingsSection,
    } as never);
    window.closureDesktop = {
      imageStudio: {
        request: vi.fn(async () => ({
          ok: true,
          data: null,
          view: {
            binding: { closureProjectId: 'proj-1', hostSessionId: 'host-1', documentId: 'doc-1' },
            revision: 1,
            projectRevision: 1,
            workbench: { version: 2, activeTabId: 'tab-1', tabs: [] },
            media: [],
            uses: [],
          },
        })),
      },
    } as never;

    render(
      <ClosureFluentProvider>
        <ImageStudioEditor />
      </ClosureFluentProvider>,
    );

    const moreBtn = await screen.findByTestId('vs-topbar-more-btn');
    fireEvent.click(moreBtn);
    const settingsItem = await screen.findByRole('menuitem', { name: t('settings.studioService') });
    fireEvent.click(settingsItem);
    expect(openSettingsSection).toHaveBeenCalledExactlyOnceWith('studio-service');
  });

  it('renders visible single-row topbar in desktop runtime (!VITEST) and reaches StudioOperationPanel and context Popover', async () => {
    const prevVitest = process.env.VITEST;
    delete process.env.VITEST;
    try {
      const openSettingsSection = vi.fn();
      useAppStore.setState({
        currentProject: {
          projectId: 'proj-desktop',
          path: 'C:/Test/DesktopNovel',
          name: 'DesktopNovel',
          type: 'novel',
        },
        modelConfig: { keys: [] },
        visualActiveStudioTab: 'compose',
        openSettingsSection,
      } as never);
      window.closureDesktop = {
        imageStudio: {
          request: vi.fn(async () => ({
            ok: true,
            data: null,
            view: {
              binding: {
                closureProjectId: 'proj-desktop',
                hostSessionId: 'host-desktop',
                documentId: 'doc-desktop',
              },
              revision: 2,
              projectRevision: 5,
              workbench: { version: 2, activeTabId: 'tab-1', tabs: [] },
              media: [],
              uses: [],
              context: {
                novelId: 'proj-desktop',
                sourceId: 'scene:ch1-s2',
                sourceRevision: '5',
                sourceHash: 'hash-5',
                snapshot: '{}',
                prepared: true,
                inputsSent: false,
                sourceQualification: 'not-qualified-for-execution',
                horizon: 'ch1',
                storyTime: 'Day 2',
                viewpoint: 'Mira',
                referenceRoles: [],
                returnTarget: { kind: 'scene', sceneId: 'ch1-s2' },
              },
            },
          })),
        },
      } as never;

      const { container } = render(
        <ClosureFluentProvider>
          <ImageStudioEditor handshakeTimeoutMs={0} />
        </ClosureFluentProvider>,
      );

      const topbar = container.querySelector('.image-studio-topbar') as HTMLElement | null;
      expect(topbar).not.toBeNull();
      expect(topbar!.style.display).not.toBe('none');

      // Wait for open response with context pill
      const contextTrigger = await screen.findByRole('button', {
        name: t('imageStudio.contextPrepared'),
      });
      fireEvent.click(contextTrigger);
      expect(await screen.findByText(t('imageStudio.horizonTimePov'))).toBeInTheDocument();
      expect(screen.getByText('ch1 / Day 2 / Mira')).toBeInTheDocument();

      // Switch to compose submode, then open Managed Ops Drawer from Params tab
      const composeSubmodeTab = container.querySelector(
        '[data-testid="vs-create-subview-tabs"] [data-submode-tab="compose"]',
      ) as HTMLElement | null;
      expect(composeSubmodeTab).not.toBeNull();
      fireEvent.click(composeSubmodeTab!);
      fireEvent.click(await screen.findByTestId('vs-cabin-tab-params'));
      fireEvent.click(screen.getByTestId('vs-open-managed-ops-drawer'));

      const opsPanel = await waitFor(() => {
        const el = document.querySelector('[data-studio-operation="true"]') as HTMLElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      expect(opsPanel).toBeVisible();
      // Studio Service settings remains reachable via single-row topbar overflow menu
      fireEvent.click(screen.getByTestId('vs-topbar-more-btn'));
      fireEvent.click(await screen.findByRole('menuitem', { name: t('settings.studioService') }));
      expect(openSettingsSection).toHaveBeenCalledWith('studio-service');
    } finally {
      if (prevVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = prevVitest;
    }
  });
});
