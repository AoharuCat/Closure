// @vitest-environment jsdom
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  createDefaultWritingRulesConfig,
  type CreativePhilosophy,
  type PresetHubPackRecord,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';
import { useTavernCompatStore } from '../src/shared/store/tavernCompatStore';
import { CreativePhilosophySection } from '../src/features/overview/CreativePhilosophySection';
import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import { SettingPage } from '../src/features/setting/SettingPage';
import { WorldStatePanel } from '../src/features/world-state/WorldStatePanel';
import { WritingSettingsPage } from '../src/shared/components/settings/WritingSettingsPage';

vi.mock('../src/features/world-state/WorldSystemTablesView', () => ({
  WorldSystemTablesView: ({ panelId }: { panelId: string }) => (
    <div data-testid="mock-world-system-tables-view" data-panel-id={panelId}>
      Mock System Tables
    </div>
  ),
}));

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC = resolve(HERE, '../src');

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('Wave R3: Config Single-Source (Philosophy Sync, Preset Hub, Editor Preferences, Wide Tables Tab)', () => {
  const originalDesktop = window.closureDesktop;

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
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      activePage: 'overview',
      currentProject: {
        projectId: 'proj-wr3',
        name: '单源验证书',
        path: 'C:/books/wr3-test',
        type: 'novel',
      },
      novelChapters: [],
      creativeFields: { asset_cards: [] },
      fieldMetadata: {},
      projectWritingRulesByPath: {},
      settingView: { selectedCardId: null, tab: 'cards', typeFilter: 'all' },
      settingViewHydratedPath: 'C:/books/wr3-test',
      worldActiveTab: 'tables',
      worldCustomTables: [
        {
          tableId: 'tbl-1',
          name: '修为境界表',
          description: '境界与突破条件',
          rowCount: 3,
          columnCount: 4,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      settingsDialogOpen: false,
      settingsSectionTarget: null,
    } as never);
    useTavernCompatStore.setState({
      overviewLoaded: false,
      presets: [],
      boundProjectPath: null,
      projectBinding: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.closureDesktop = originalDesktop;
  });

  it('1. removes presetCascadeBridge.ts completely with zero remaining references in ui/src', () => {
    expect(existsSync(resolve(UI_SRC, 'shared/api/presetCascadeBridge.ts'))).toBe(false);
    for (const file of collectSourceFiles(UI_SRC)) {
      const src = readFileSync(file, 'utf-8');
      expect(src, `${file} must not reference presetCascadeBridge`).not.toContain(
        'presetCascadeBridge',
      );
    }
  });

  it('2. CreativePhilosophySection renders read-only proseScaleCalibration summary, falls back to legacy fields without stripping, and jumps to writing_rules', () => {
    const onChange = vi.fn();
    const onOpenWritingRules = vi.fn();
    const legacyPhilosophy: CreativePhilosophy = {
      archetypes: ['plot_drive'],
      emotionalRedline: '不降智背刺',
      expressionLightSource: '冷白描旧光源',
      coreProseRubrics: ['每场必留动作锚点'],
    };

    const { rerender } = render(
      <ClosureFluentProvider>
        <MotionProvider>
          <CreativePhilosophySection
            philosophy={legacyPhilosophy}
            proseScaleCalibration={{
              expressionLight: 'dramatic_immersion',
              primaryRulers: ['thickness', 'space_camera'],
              guardrailRuler: 'speed_pacing',
            }}
            projectPath="C:/books/wr3-test"
            isSandboxShowcase={false}
            resolvedLocale="zh-CN"
            onChange={onChange}
            onOpenWritingRules={onOpenWritingRules}
          />
        </MotionProvider>
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('overview-philosophy-toggle-btn'));

    // Single-source read-only card shows writing-rules proseScaleCalibration (no duplicate editable rubric input)
    expect(screen.getByTestId('philosophy-prose-scale-card')).toBeInTheDocument();
    expect(screen.getByTestId('philosophy-prose-light-badge').textContent).toContain('戏剧沉浸');
    expect(screen.getByTestId('philosophy-prose-ruler-thickness').textContent).toContain(
      '质感厚度',
    );
    expect(screen.getByTestId('philosophy-prose-ruler-space_camera').textContent).toContain(
      '空间与镜头',
    );
    expect(screen.getByTestId('philosophy-prose-guardrail-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('philosophy-rubric-input')).toBeNull();

    // Jump button routes to WritingRulesPage
    fireEvent.click(screen.getByTestId('philosophy-open-writing-rules-btn'));
    expect(onOpenWritingRules).toHaveBeenCalledTimes(1);

    // Fallback: when writing-rules calibration is unset, shows legacy project.yaml fields read-only
    rerender(
      <ClosureFluentProvider>
        <MotionProvider>
          <CreativePhilosophySection
            philosophy={legacyPhilosophy}
            projectPath="C:/books/wr3-test"
            isSandboxShowcase={false}
            resolvedLocale="zh-CN"
            onChange={onChange}
          />
        </MotionProvider>
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('philosophy-prose-light-legacy').textContent).toBe('冷白描旧光源');
    expect(screen.getByTestId('philosophy-prose-rubric-legacy').textContent).toBe(
      '每场必留动作锚点',
    );

    // Default jump without custom callback switches activePage to writing_rules
    fireEvent.click(screen.getByTestId('philosophy-open-writing-rules-btn'));
    expect(useAppStore.getState().activePage).toBe('writing_rules');

    // Editing another field preserves legacy fields without data loss
    const redlineInput = screen.getByLabelText('情绪红线');
    fireEvent.focus(redlineInput);
    fireEvent.change(redlineInput, { target: { value: '绝不强行虐主' } });
    fireEvent.blur(redlineInput);
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        emotionalRedline: '绝不强行虐主',
        expressionLightSource: '冷白描旧光源',
        coreProseRubrics: ['每场必留动作锚点'],
      }),
    );
  });

  it('3. WritingRulesPage uses unified presetHubApi (settings.*Packs) and shows read-only tavern badge only when bound', async () => {
    const projectPath = 'C:/books/wr3-test';
    const rules: WritingRulesConfig = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    let packs: PresetHubPackRecord[] = [
      {
        packId: 'hub-pack-initial',
        kind: 'writing_rules',
        name: '手艺页已有规则包',
        genreTags: ['悬疑'],
        ratingScope: 'general',
        schemaVersion: 1,
        payload: { writingRules: rules },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const listPacks = vi.fn(async () => ({ packs: [...packs] }));
    const savePack = vi.fn(async (input: Record<string, unknown>) => {
      const next: PresetHubPackRecord = {
        packId: String(input.packId ?? `pack-${packs.length + 1}`),
        kind: 'writing_rules',
        name: String(input.name ?? ''),
        genreTags: [],
        ratingScope: 'general',
        schemaVersion: 1,
        payload: (input.payload as Record<string, unknown>) ?? {},
        createdAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      };
      packs = [...packs, next];
      return { ok: true, pack: next };
    });
    const deletePack = vi.fn(async ({ packId }: { packId: string }) => {
      packs = packs.filter((p) => p.packId !== packId);
      return { ok: true, deleted: true, packId };
    });

    window.closureDesktop = {
      setting: {
        loadWritingRules: vi.fn(async () => rules),
        saveWritingRules: vi.fn(async (_p: string, next: WritingRulesConfig) => next),
      },
      settings: { listPacks, savePack, deletePack },
      fs: { readFile: vi.fn(async () => null) },
    } as never;

    useTavernCompatStore.setState({
      overviewLoaded: true,
      presets: [
        {
          id: 'tv-preset-1',
          kind: 'preset',
          name: '冷硬悬疑酒馆预设',
          updatedAt: '2026-12-01T00:00:00.000Z',
          sizeBytes: 1200,
        },
      ],
      boundProjectPath: projectPath,
      projectBinding: {
        version: 1,
        enabledTracks: { allAges: true, r18: false },
        activationPolicy: 'always_on',
        styleSovereignty: 'tavern_auto_yield',
        routingMode: 'native_per_role',
        activePresetId: 'tv-preset-1',
        enabledScriptIds: [],
        isolatedScriptIds: [],
        enabledRegexIds: [],
        sceneOverrides: {},
        matrixUserOverrides: [],
        derivedLeaderExcerpts: [],
      },
    });

    render(
      <ClosureFluentProvider>
        <MotionProvider>
          <WritingRulesPage />
        </MotionProvider>
      </ClosureFluentProvider>,
    );

    // Preset saved in Craft/Preset Hub appears immediately in FiveStageStyleSection
    expect(await screen.findByText('手艺页已有规则包')).toBeInTheDocument();
    expect(listPacks).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'writing_rules', projectPath }),
    );

    // Read-only Tavern badge renders when bound and opens agent settings on click
    const tavernBadge = screen.getByTestId('wr-tavern-binding-badge');
    expect(tavernBadge).toBeInTheDocument();
    fireEvent.click(tavernBadge);
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
    expect(useAppStore.getState().settingsSectionTarget?.section).toBe('agent');

    // Saving a new personal preset writes directly through settings.savePack
    const input = screen.getByPlaceholderText(/输入个人预设名称/);
    fireEvent.change(input, { target: { value: '规则页新预设' } });
    fireEvent.click(screen.getByTestId('save-personal-preset-btn'));
    await waitFor(() => {
      expect(savePack).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'writing_rules', name: '规则页新预设', projectPath }),
      );
      expect(screen.getByText('规则页新预设')).toBeInTheDocument();
    });

    // Deleting delegates directly through settings.deletePack
    fireEvent.click(screen.getByLabelText('删除 规则页新预设'));
    await waitFor(() => {
      expect(deletePack).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('规则页新预设')).toBeNull();
    });
  });

  it('4. SettingPage supports wide-screen tables Tab and WorldStatePanel jumps to SettingPage(tables)', async () => {
    const { container, unmount } = render(
      <ClosureFluentProvider>
        <MotionProvider>
          <WorldStatePanel />
        </MotionProvider>
      </ClosureFluentProvider>,
    );

    const openWideBtn = screen.getByTestId('world-tables-open-wide-btn');
    fireEvent.click(openWideBtn);
    expect(useAppStore.getState().settingView.tab).toBe('tables');
    expect(useAppStore.getState().activePage).toBe('setting');
    expect(container.querySelector('[data-testid="mock-world-system-tables-view"]')).not.toBeNull();
    unmount();

    const settingRender = render(
      <ClosureFluentProvider>
        <MotionProvider>
          <SettingPage />
        </MotionProvider>
      </ClosureFluentProvider>,
    );

    expect(settingRender.container.querySelector('[data-setting-tab="tables"]')).not.toBeNull();
    expect(
      settingRender.container.querySelector('.setting-layout.setting-layout--tables'),
    ).not.toBeNull();
    expect(await screen.findByTestId('setting-tables-workspace')).toBeInTheDocument();
    expect(await screen.findByTestId('mock-world-system-tables-view')).toBeInTheDocument();

    // Switching back to cards restores standard two-pane layout
    act(() => {
      fireEvent.click(settingRender.container.querySelector('[data-setting-tab="cards"]')!);
    });
    expect(useAppStore.getState().settingView.tab).toBe('cards');
    expect(
      settingRender.container.querySelector('.setting-layout.setting-layout--tables'),
    ).toBeNull();
  });

  it('5. WritingSettingsPage renders settings.editorPreferences heading key', () => {
    const tSpy = vi.fn((key: string) => key);
    render(
      <ClosureFluentProvider>
        <WritingSettingsPage
          t={tSpy}
          paragraphIndent={true}
          setParagraphIndent={vi.fn()}
          showWordCount={true}
          setShowWordCount={vi.fn()}
          autoSaveEnabled={true}
          setAutoSaveEnabled={vi.fn()}
          persistPreferences={vi.fn()}
          autoSaveInterval={3000}
          setAutoSaveInterval={vi.fn()}
          spellCheck={false}
          setSpellCheck={vi.fn()}
          wordCountGoal={2000}
          setWordCountGoal={vi.fn()}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.getByText('settings.editorPreferences')).toBeInTheDocument();
    expect(tSpy).toHaveBeenCalledWith('settings.editorPreferences');
  });

  it('6. SettingsCard co-imports self-contained settingsCard.css so cold-start WritingRulesPage never misses expander/card styles', () => {
    const settingsCardTsx = readFileSync(
      resolve(UI_SRC, 'shared/components/settings/SettingsCard.tsx'),
      'utf8',
    );
    const settingsCardCss = readFileSync(
      resolve(UI_SRC, 'shared/components/settings/settingsCard.css'),
      'utf8',
    );
    const settingsLayoutCss = readFileSync(
      resolve(UI_SRC, 'shared/styles/layout/settings.css'),
      'utf8',
    );

    expect(settingsCardTsx).toMatch(/import\s+['"]\.\/settingsCard\.css['"]\s*;/);
    expect(settingsCardCss).toContain('--settings-card-fill:');
    expect(settingsCardCss).toContain('--settings-card-stroke:');
    expect(settingsCardCss).toContain('.closure-settings-card__content');
    expect(settingsCardCss).toContain('.closure-settings-expander__header');
    expect(settingsLayoutCss).not.toContain('.closure-settings-expander__header');
  });
});
