import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { parse as loadYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILT_IN_STYLE_SUITES as CONTRACTS_STYLE_SUITES,
  BUILTIN_ATLAS_GENRE_PRESETS,
  BUILTIN_CUSTOM_TABLE_PRESETS,
  BUILTIN_TITLE_PRESETS as CONTRACTS_TITLE_PRESETS,
  BUILTIN_WORLD_SIM_PRESET_PACKS,
  LEGACY_STYLE_SUITE_ID_ALIASES as CONTRACTS_ALIASES,
  PATTERN_SEEDS,
  applyStyleSuiteToWritingRulesConfig,
  buildRecommendedWorldGuardrails,
  cardSchemaSpecSchema,
  createDefaultWritingRulesConfig,
  resolveCanonicalStyleSuiteId as contractsResolveCanonicalSuiteId,
  resolveGenrePresetBundle,
  type WorldSimDashboardState,
} from '@closure/shared-contracts';
import {
  useChapterAlignedReference,
  type ChapterAlignedReferenceResult,
} from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import {
  BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESETS,
  LEGACY_STYLE_SUITE_ID_ALIASES,
  resolveCanonicalStyleSuiteId,
} from '../src/features/writing-rules/builtInSuites';
import { WritingRulesPage, extractGenreTags } from '../src/features/writing-rules/WritingRulesPage';
import {
  clearCachedWritingRules,
  listPersonalWritingPresets,
} from '../src/features/writing-rules/writingRulesApi';
import { GenreCascadeBar } from '../src/features/overview/GenreCascadeBar';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import {
  CORE_DOMAIN_PRESET_KEYS,
  SUBGENRE_PRESET_KEYS,
} from '../src/features/overview/plotRulerHelpers';
import {
  hasConfiguredWorldGuardrails,
  isUntouchedUniversalDefaultGuardrails,
} from '../src/shared/store/agentSettingsSlice';
import { SettingPage, resolveSettingAdultUnlocked } from '../src/features/setting/SettingPage';
import { CardSchemaDrawer } from '../src/features/setting/CardSchemaDrawer';
import {
  WorldTableDesignerDialog,
  buildPresetTableDef,
} from '../src/features/world-state/WorldTableDesignerDialog';
import { WorldUndercurrentView } from '../src/features/world-state/WorldUndercurrentView';
import { VOLUME_TITLE_PRESET_CARDS } from '../src/features/outline/PhaseTitleRuleQuickCard';
import { PatternSeedsQuickPicker } from '../src/features/structure/PatternSeedsQuickPicker';
import { ScenarioLauncherSection } from '../src/features/deep-creative/v2/ScenarioLauncherSection';
import { WritingReferenceDrawer } from '../src/features/writing/referenceDrawer/WritingReferenceDrawer';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { AtlasEditor } from '../src/features/atlas/AtlasEditor';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return prefix ? [prefix] : [];
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

function createEmptyWorldSimDashboard(): WorldSimDashboardState {
  return {
    schemaVersion: 2,
    projectId: 'proj-w10',
    effectiveAutonomyMode: 'undercurrent_auto',
    autonomySource: 'project_default',
    lastTickAtChapterOrdinal: 1,
    lastTickStoryTimeDay: 1,
    activeActors: [],
    factionClocks: [],
    pendingRipples: [],
    recentPatches: [],
    auditLogs: [],
    canRollbackLastTick: false,
  };
}

function createMinimalReference(): ChapterAlignedReferenceResult {
  return {
    hasActiveChapter: true,
    chapterInfo: {
      chapterId: 'ch-001',
      title: '第一章 青云问道',
      displayNumber: 1,
      ordinal: 1,
      totalChapters: 1,
    },
    horizonMode: 'before_chapter',
    setHorizonMode: () => undefined,
    maxChapterOrdinal: 1,
    dualTrackSanitizedActive: false,
    fullCanonMergeActive: false,
    inSceneCount: 0,
    alignedCharacters: [],
    alignedRelationships: [],
    activeSuppressions: [],
    alignedPropsAndLocations: [],
    pendingPromises: [],
    activeGuardrails: [],
    effectiveRulesSummary: {
      bookDistributionProfile: 'public_serialized',
      povMode: 'third_person_single',
      cameraDistance: 'medium_natural',
      eventSpeed: 'steady_advance',
      endingDiscipline: 'concrete_image_freeze',
      fiveStageStyle: {},
    },
    pinnedCardIds: [],
    pinnedPromiseIds: [],
    togglePinnedCard: () => undefined,
    togglePinnedPromise: () => undefined,
  } as unknown as ChapterAlignedReferenceResult;
}

describe('Wave 10.2 — Genre Cascade Bus, Single-Source Presets, and Cross-Page Integration', () => {
  beforeEach(() => {
    clearCachedWritingRules();
    window.localStorage.clear();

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

    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      activePage: 'overview',
      currentProject: {
        projectId: 'proj-w10',
        name: '青云剑歌',
        path: '/projects/w10-test',
        type: 'novel',
      },
      creativeFields: {
        creative_brief: {
          rawRequirement: '传统修真升级',
          genre: '仙侠',
          genre_tags: ['仙侠', '修真'],
          taboos: [],
          userConstraints: [],
          commitments: [],
          shuangdian_preferences: [],
          core_selling_point: '废材逆袭掌剑开山',
          reader_desire_substitute: '步步破境打脸反派',
          primary_plot_modes: ['宗门大比', '秘境夺宝'],
        },
        world_setting: {
          premise: '九州灵脉复苏',
        },
        creative_preferences: {},
      },
      fieldMetadata: {},
      novelChapters: [],
      openFiles: [],
      pendingAttachments: [],
      attachmentUploadStates: {},
      activeSessionRunning: false,
      sessionSwitching: false,
      agentSessionId: 'sess-w10',
      agentRunStates: {},
      agentMessages: [],
      pendingPassageResolveBySession: {},
      pendingQuestionsBySession: {},
      agentViewReadonly: false,
      projectWritingRulesByPath: {},
      worldCustomTables: [],
      materialsScope: 'global',
      materialsList: [],
    } as never);
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // ── Deliverable 1: Single-source Writing Rules + extractGenreTags + no localStorage ghost ──
  describe('Deliverable 1: Single-source style/title suites, extractGenreTags & no localStorage ghost', () => {
    it('re-exports style suites, title presets, aliases, and resolver identically from @closure/shared-contracts', () => {
      expect(BUILT_IN_STYLE_SUITES).toBe(CONTRACTS_STYLE_SUITES);
      expect(BUILTIN_TITLE_PRESETS).toBe(CONTRACTS_TITLE_PRESETS);
      expect(LEGACY_STYLE_SUITE_ID_ALIASES).toBe(CONTRACTS_ALIASES);
      expect(resolveCanonicalStyleSuiteId).toBe(contractsResolveCanonicalSuiteId);
    });

    it('extractGenreTags reads creativeFields.creative_brief.genre_tags and deduplicates', () => {
      const tags = extractGenreTags(
        { genre: '仙侠' },
        {
          creative_brief: {
            genre_tags: ['仙侠', '修真', '家族修仙'],
            genre: '修真',
          },
        },
      );
      expect(tags).toEqual(['仙侠', '修真', '家族修仙']);
    });

    it('listPersonalWritingPresets never resurrects deleted presets from localStorage when disk IPC returns empty', async () => {
      window.localStorage.setItem(
        'closure.writingPresets.v1',
        JSON.stringify([
          {
            presetId: 'ghost-1',
            name: '幽灵预设',
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
            rules: createDefaultWritingRulesConfig(),
          },
        ]),
      );
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        setting: { listWritingPresets: vi.fn(async () => []) },
      };

      const presets = await listPersonalWritingPresets();
      expect(presets).toEqual([]);
      expect(window.localStorage.getItem('closure.writingPresets.v1')).toBeNull();
    });

    it('WritingRulesPage forwards genre_tags to FiveStageStyleSection, renders wordbank tuning, and saves cross-book pack', async () => {
      const savePack = vi.fn(async (input: Record<string, unknown>) => ({
        ok: true,
        pack: { packId: 'pack-rules-1', ...input, updatedAt: '2026-11-21T00:00:00Z' },
      }));
      const initialRules = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        fs: {
          readFile: vi.fn(async (p: string) => {
            if (p.endsWith('writing-rules.json')) return JSON.stringify(initialRules);
            throw new Error('ENOENT');
          }),
          writeFile: vi.fn(async () => undefined),
          createEntry: vi.fn(async () => true),
        },
        setting: { listWritingPresets: vi.fn(async () => []) },
        settings: { savePack },
      };

      const { container } = render(
        <ClosureFluentProvider>
          <WritingRulesPage />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector('[data-recommended-suite="true"]')).not.toBeNull();
      });

      expect(screen.getByTestId('anti-cliche-wordbank-panel')).toBeTruthy();

      fireEvent.click(screen.getByTestId('save-cross-book-rules-pack-btn'));
      await waitFor(() => {
        expect(savePack).toHaveBeenCalledWith(expect.objectContaining({ kind: 'writing_rules' }));
      });
    });
  });

  // ── Deliverable 2: Overview genre-first, GenreCascadeBar, 25 rulers, empty default guardrail fix ──
  describe('Deliverable 2: Overview genre-first, GenreCascadeBar & guardrail non-locking fix', () => {
    it('exposes all 25 plot rulers (11 domain + 14 subgenre)', () => {
      expect(CORE_DOMAIN_PRESET_KEYS.length).toBe(11);
      expect(SUBGENRE_PRESET_KEYS.length).toBe(14);
      expect(CORE_DOMAIN_PRESET_KEYS.length + SUBGENRE_PRESET_KEYS.length).toBe(25);
    });

    it('treats bare untouched universal-core as NOT user-configured and avoids locking empty all_ages projects', async () => {
      const bareUniversal = buildRecommendedWorldGuardrails({
        genreTags: [],
        bookDistributionProfile: 'public_serialized',
      });
      expect(bareUniversal.presetPackId).toBe('universal-core');
      expect(isUntouchedUniversalDefaultGuardrails(bareUniversal)).toBe(true);
      expect(hasConfiguredWorldGuardrails(bareUniversal)).toBe(false);

      const syncField = vi.fn(async () => ({ ok: true }));
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        setting: {
          initProjectContentMode: vi.fn(async () =>
            createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
          ),
          syncField,
        },
      };
      useAppStore.setState({
        currentProject: {
          projectId: 'proj-empty',
          name: '新空白书',
          path: '/projects/empty-book',
          type: 'novel',
        },
      } as never);
      useAppStore.setState({
        creativeFields: {
          creative_brief: { rawRequirement: '', genre_tags: [], commitments: [] },
          world_setting: { premise: '' },
        },
      } as never);

      await useAppStore.getState().initProjectContentModeConfig('/projects/empty-book', 'all_ages');

      const ws = useAppStore.getState().creativeFields.world_setting as
        | Record<string, unknown>
        | undefined;
      expect(ws?.premise).toBe('');
      expect(ws?.world_guardrails).toBeUndefined();
      expect(syncField).not.toHaveBeenCalled();
    });

    it('renders 5-axis genre_tags section BEFORE RhythmRulerSection in OverviewPage DOM order', async () => {
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        gitStatus: vi.fn(async () => ({ isRepo: false, dirtyCount: 0 })),
        fs: {
          readFile: vi.fn(async () => {
            throw new Error('ENOENT');
          }),
        },
        git: { gitLog: vi.fn(async () => []) },
      };

      render(
        <ClosureFluentProvider>
          <OverviewPage />
        </ClosureFluentProvider>,
      );
      fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

      const genreSection = await screen.findByTestId('overview-genre-tags-section');
      const rulerSection = screen.getByTestId('overview-rhythm-ruler');
      expect(
        Boolean(
          genreSection.compareDocumentPosition(rulerSection) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);
      expect(screen.getByTestId('genre-cascade-bar')).toBeTruthy();
    });

    it('GenreCascadeBar previews all 8 targets, protects customized configs, and non-destructively syncs checked targets only', async () => {
      const onUpdateBrief = vi.fn();
      const onUpdateWorldSetting = vi.fn();
      const onUpdateCreativePreferences = vi.fn();
      const onSaveWritingRules = vi.fn(async () => undefined);
      const applyCardPreset = vi.fn(async () => ({
        ok: true,
        schema: {
          ...cardSchemaSpecSchema.parse({}),
          appliedPresetIds: ['preset-xianxia'],
        },
      }));
      const worldCustomTableUpsert = vi.fn(async () => ({
        tableId: 'cultivation_sect_ledger',
        def: BUILTIN_CUSTOM_TABLE_PRESETS[0]!.tableDef,
        rows: [],
        auditLogs: [],
      }));
      const setAutonomyMode = vi.fn(async () => ({ ok: true }));

      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        setting: {
          getCardSchema: vi.fn(async () => ({ schema: cardSchemaSpecSchema.parse({}) })),
          applyCardPreset,
        },
        world: { worldCustomTableUpsert },
        worldSimV2: {
          getDashboardState: vi.fn(async () => ({
            ok: true,
            state: createEmptyWorldSimDashboard(),
          })),
          setAutonomyMode,
        },
      };

      const customizedRules = applyStyleSuiteToWritingRulesConfig(
        createDefaultWritingRulesConfig({
          bookDistributionProfile: 'public_serialized',
        }),
        'suite-03-classical-xianxia-dao',
      );
      customizedRules.fiveStageStyle.opening = {
        ...customizedRules.fiveStageStyle.opening!,
        userCustomized: true,
      };

      render(
        <ClosureFluentProvider>
          <GenreCascadeBar
            genreTags={['仙侠', '修真']}
            effectiveProfile="public_serialized"
            creativeBrief={
              {
                rawRequirement: '仙侠',
                taboos: [],
                userConstraints: [],
                genre_tags: ['仙侠', '修真'],
                commitments: [],
                shuangdian_preferences: [],
                plot_ruler_profile: {
                  presetKey: 'custom',
                  source: 'author_custom',
                  tightness: 'balanced',
                },
              } as never
            }
            worldSetting={{ premise: '九州' } as never}
            creativePreferences={{} as never}
            writingRules={customizedRules}
            projectPath="/projects/w10-test"
            projectId="proj-w10"
            isSandboxShowcase={false}
            resolvedLocale="zh-CN"
            onUpdateBrief={onUpdateBrief}
            onUpdateWorldSetting={onUpdateWorldSetting}
            onUpdateCreativePreferences={onUpdateCreativePreferences}
            onSaveWritingRules={onSaveWritingRules}
          />
        </ClosureFluentProvider>,
      );

      // All 8 cascade targets present
      for (const key of [
        'styleSuite',
        'guardrails',
        'plotRuler',
        'cardSchema',
        'customTables',
        'worldSim',
        'atlas',
        'visualStyleKit',
      ]) {
        expect(screen.getByTestId(`cascade-check-${key}`)).toBeTruthy();
      }

      // User-customized styleSuite & plotRuler are protected and unchecked by default
      expect(
        document
          .querySelector('[data-cascade-item="styleSuite"]')
          ?.getAttribute('data-cascade-customized'),
      ).toBe('true');
      expect(document.querySelector('[data-cascade-protected-badge="styleSuite"]')).not.toBeNull();
      expect(
        document
          .querySelector('[data-cascade-item="plotRuler"]')
          ?.getAttribute('data-cascade-customized'),
      ).toBe('true');

      // Expand CardSchema field preview
      fireEvent.click(screen.getByTestId('cascade-card-schema-preview-toggle'));
      expect(screen.getByTestId('cascade-card-schema-preview')).toBeTruthy();

      // One-click sync: must NOT overwrite customized styleSuite or plotRuler, MUST sync unchecked-free defaults
      fireEvent.click(screen.getByTestId('genre-cascade-sync-btn'));
      await waitFor(() => {
        expect(onUpdateWorldSetting).toHaveBeenCalled();
      });
      expect(onSaveWritingRules).not.toHaveBeenCalled();
      expect(onUpdateBrief).not.toHaveBeenCalled();
      expect(onUpdateCreativePreferences).toHaveBeenCalled();
      expect(applyCardPreset).toHaveBeenCalled();
    });
  });

  // ── Deliverable 3: SettingPage R18 fix + WorldTableDesignerDialog 6 presets + CardSchemaDrawer Fluent ──
  describe('Deliverable 3: SettingPage R18 unlock, CardSchemaDrawer Fluent v9 & 6 multi-genre custom tables', () => {
    it('resolveSettingAdultUnlocked checks projectContentMode, contentRating.r18, and writingRulesProfile accurately', () => {
      expect(
        resolveSettingAdultUnlocked({
          project: { projectContentMode: 'adult_native_r18' },
        }),
      ).toBe(true);
      expect(
        resolveSettingAdultUnlocked({
          project: { contentRating: { r18: true } },
        }),
      ).toBe(true);
      expect(
        resolveSettingAdultUnlocked({
          project: { projectContentMode: 'all_ages' },
          writingRulesProfile: 'adult_native_r18',
        }),
      ).toBe(true);
      expect(
        resolveSettingAdultUnlocked({
          project: { projectContentMode: 'all_ages', contentRating: { r18: false } },
          writingRulesProfile: 'public_serialized',
        }),
      ).toBe(false);
    });

    it('CardSchemaDrawer uses Fluent v9 (zero raw <button>/<input>), pins genre pack, and saves cross-book pack', async () => {
      const drawerSource = fs.readFileSync(
        path.resolve(__dirname, '../src/features/setting/CardSchemaDrawer.tsx'),
        'utf-8',
      );
      expect(drawerSource).not.toMatch(/<button\b/);
      expect(drawerSource).not.toMatch(/<input\b/);

      const savePack = vi.fn(async (input: Record<string, unknown>) => ({
        ok: true,
        pack: { packId: 'pack-schema-1', ...input, updatedAt: '2026-11-21T00:00:00Z' },
      }));
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        settings: { savePack },
      };

      render(
        <ClosureFluentProvider>
          <CardSchemaDrawer
            open
            onClose={() => undefined}
            cardSchema={cardSchemaSpecSchema.parse({})}
            adultUnlocked={false}
            genreTags={['仙侠', '修真']}
            projectName="青云剑歌"
            onApplyPreset={() => undefined}
            onSaveSchema={() => undefined}
            t={t}
          />
        </ClosureFluentProvider>,
      );

      expect(screen.getByTestId('save-cross-book-card-schema-btn')).toBeTruthy();
      fireEvent.click(screen.getByTestId('save-cross-book-card-schema-btn'));
      await waitFor(() => {
        expect(savePack).toHaveBeenCalledWith(expect.objectContaining({ kind: 'card_schema' }));
      });
    });

    it('WorldTableDesignerDialog exposes all 6 BUILTIN_CUSTOM_TABLE_PRESETS ranked by genre and saves cross-book preset', async () => {
      expect(BUILTIN_CUSTOM_TABLE_PRESETS).toHaveLength(6);
      const built = buildPresetTableDef(BUILTIN_CUSTOM_TABLE_PRESETS[2]!.presetId);
      expect(built.def.tableId).toBe(BUILTIN_CUSTOM_TABLE_PRESETS[2]!.tableDef.tableId);

      const savePack = vi.fn(async (input: Record<string, unknown>) => ({
        ok: true,
        pack: { packId: 'pack-table-1', ...input, updatedAt: '2026-11-21T00:00:00Z' },
      }));
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        settings: { savePack },
      };

      render(
        <ClosureFluentProvider>
          <WorldTableDesignerDialog
            open
            initialDef={null}
            genreTags={['历史', '权谋']}
            projectName="大明风华"
            onClose={() => undefined}
            onSave={async () => undefined}
            t={t}
          />
        </ClosureFluentProvider>,
      );

      const presetsBar = screen.getByTestId('designer-builtin-presets-bar');
      const presetButtons = presetsBar.querySelectorAll('[data-table-preset-id]');
      expect(presetButtons).toHaveLength(6);
      // Historical/court preset pinned first
      expect(presetButtons[0]!.getAttribute('data-table-preset-recommended')).toBe('true');

      // Click preset then save cross-book
      fireEvent.click(presetButtons[0]!);
      fireEvent.click(screen.getByTestId('designer-save-cross-book-preset-btn'));
      await waitFor(() => {
        expect(savePack).toHaveBeenCalledWith(expect.objectContaining({ kind: 'custom_table' }));
      });
    });
  });

  // ── Deliverable 4: Unified Title Presets & 10 PATTERN_SEEDS ──
  describe('Deliverable 4: Single-source title presets & 10 PATTERN_SEEDS quick picker', () => {
    it('PhaseTitleRuleQuickCard derives VOLUME_TITLE_PRESET_CARDS 1:1 from shared-contracts BUILTIN_TITLE_PRESETS', () => {
      expect(VOLUME_TITLE_PRESET_CARDS.map((c) => c.presetCardId)).toEqual(
        CONTRACTS_TITLE_PRESETS.map((p) => p.presetId),
      );
    });

    it('PatternSeedsQuickPicker exposes all 10 PATTERN_SEEDS, ranks recommended first, previews & applies', async () => {
      const updateField = vi.fn();
      useAppStore.setState({ updateField } as never);

      render(
        <ClosureFluentProvider>
          <PatternSeedsQuickPicker />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByTestId('pattern-seeds-picker-trigger'));
      const popover = await screen.findByTestId('pattern-seeds-picker-popover');
      const seedCards = popover.querySelectorAll('[data-pattern-seed]');
      expect(seedCards).toHaveLength(Object.keys(PATTERN_SEEDS).length);
      expect(seedCards).toHaveLength(10);

      const expectedBundle = resolveGenrePresetBundle(['仙侠', '修真'], 'public_serialized');
      expect(seedCards[0]!.getAttribute('data-pattern-recommended')).toBe('true');
      expect(expectedBundle.recommendedPatternIds).toContain(
        seedCards[0]!.getAttribute('data-pattern-seed'),
      );

      const firstSeedId = seedCards[0]!.getAttribute('data-pattern-seed')!;
      fireEvent.click(popover.querySelector(`[data-preview-pattern-seed="${firstSeedId}"]`)!);
      expect(popover.querySelector(`[data-pattern-seed-detail="${firstSeedId}"]`)).not.toBeNull();

      fireEvent.click(popover.querySelector(`[data-apply-pattern-seed="${firstSeedId}"]`)!);
      expect(updateField).toHaveBeenCalledWith(
        'creative_brief',
        expect.objectContaining({ structure_pattern: firstSeedId }),
      );
    });
  });

  // ── Deliverable 5: ScenarioLauncherSection materialsScope leak fix & Fluent v9 ──
  describe('Deliverable 5: ScenarioLauncherSection materialsScope leak isolation & Fluent v9', () => {
    it('isolates project material fetching from global store materialsScope and uses zero raw HTML buttons', async () => {
      const launcherSource = fs.readFileSync(
        path.resolve(__dirname, '../src/features/deep-creative/v2/ScenarioLauncherSection.tsx'),
        'utf-8',
      );
      expect(launcherSource).not.toMatch(/<button\b/);

      const listMaterialsMock = vi.fn(async () => [
        {
          materialId: 'mat-aaaaaaaaaaaa',
          scope: 'project',
          projectId: 'proj-w10',
          name: '本项目专有设定参考.md',
          format: 'md',
          status: 'ready',
          chapterCount: 1,
          chunkCount: 2,
          ingestedAt: '2026-11-20T00:00:00Z',
          provenance: {
            medium: 'novel_text',
            tier: 'original',
            sourcePath: 'materials/ref.md',
            via: 'direct-read',
            extractor: 'builtin-text',
            ingestedAt: '2026-11-20T00:00:00Z',
            author: null,
            lang: 'zh',
            originDate: null,
            description: null,
            url: null,
          },
        },
      ]);
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        assets: { listMaterials: listMaterialsMock },
      };

      // Store materialsScope is polluted with 'global', yet launcher must request 'project'
      useAppStore.setState({ materialsScope: 'global' } as never);

      render(
        <ClosureFluentProvider>
          <ScenarioLauncherSection />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(listMaterialsMock).toHaveBeenCalledWith({
          scope: 'project',
          projectId: 'proj-w10',
        });
      });
    });
  });

  // ── Deliverable 6: WritingReferenceDrawer Card 4 + AgentInput '+' @材料/@手艺/@内置指南 ──
  describe('Deliverable 6: WritingReferenceDrawer Card 4 & AgentInput + attach menu references', () => {
    it('WritingReferenceDrawer Card 4 renders active craft cards, craft-kb playbooks & Wave 7 theory cues with zero raw HTML controls', async () => {
      const drawerSource = fs.readFileSync(
        path.resolve(
          __dirname,
          '../src/features/writing/referenceDrawer/WritingReferenceDrawer.tsx',
        ),
        'utf-8',
      );
      expect(drawerSource).not.toMatch(/<button\b/);
      expect(drawerSource).not.toMatch(/<input\b/);

      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        craft: {
          craftCardList: vi.fn(async () => [
            {
              cardId: 'card-111111111111',
              category: 'qidaigan',
              termId: 'term-11111111',
              title: '延迟兑现与钩子递进',
              claimCondensed: '先压抑预期再在高潮翻倍兑现',
              tags: ['节奏'],
              status: 'verified',
              dispute: false,
              confidence: 0.92,
              teachingCount: 2,
              updatedAt: '2026-11-20T00:00:00Z',
            },
          ]),
          listDocs: vi.fn(async () => ({
            docs: [
              {
                id: 'genre/xianxia-cultivation',
                title: '修真仙侠长线节奏手册',
                craftType: 'genre',
                ratingScope: 'general',
                source: 'bundled',
                hasUserOverlay: false,
                summary: '境界体系与宗门大比爽点节奏指引',
                tags: ['仙侠'],
                genreTags: ['仙侠', '修真'],
                relativePath: 'genre/xianxia-cultivation.md',
              },
            ],
            totalCount: 1,
            overlayCount: 0,
          })),
        },
      };

      render(
        <ClosureFluentProvider>
          <WritingReferenceDrawer
            open
            onClose={() => undefined}
            reference={createMinimalReference()}
            chapterId="ch-001"
            chapterTitle="第一章 青云问道"
          />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('ref-card4-craft-and-playbooks')).toBeTruthy();
        expect(screen.getByText('延迟兑现与钩子递进')).toBeTruthy();
        expect(screen.getByText('修真仙侠长线节奏手册')).toBeTruthy();
      });
      expect(screen.getByTestId('ref-card4-playbooks-block')).toBeTruthy();
      expect(screen.getByTestId('ref-card4-wave7-theory')).toBeTruthy();
    });

    it('AgentInput + attach menu uses minimalist 2+1 layout, hides craft-kb/pattern, opens project-content submenu, and hides submenu on empty projects', async () => {
      const addAttachment = vi.fn();
      useAppStore.setState({ addAttachment } as never);

      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        fs: { readDirectory: vi.fn(async () => []) },
        assets: {
          listMaterials: vi.fn(async (input: { scope: string }) =>
            input.scope === 'project'
              ? [
                  {
                    materialId: 'mat-1234567890ab',
                    scope: 'project',
                    projectId: 'proj-w10',
                    name: '修仙宗门设定集',
                    format: 'md',
                    status: 'ready',
                  },
                ]
              : [],
          ),
        },
        craft: {
          craftCardList: vi.fn(async () => [
            {
              cardId: 'card-abcdef123456',
              category: 'qingxu',
              termId: 'term-12345678',
              title: '先抑后扬反差法',
              status: 'verified',
            },
          ]),
        },
      };

      const { unmount } = render(
        <ClosureFluentProvider>
          <AgentInput />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByLabelText(t('agent.attach')));

      // Root menu shows upload file, upload image, and project content submenu trigger — never craft-kb or structure patterns
      expect(await screen.findByTestId('attach-upload-file')).toBeTruthy();
      expect(screen.getByTestId('attach-upload-image')).toBeTruthy();
      const subTrigger = await screen.findByTestId('attach-project-content-trigger');
      expect(screen.queryByTestId('attach-craft-kb-genre/xianxia-cultivation')).toBeNull();
      expect(screen.queryByText(t('agent.attachPattern'))).toBeNull();

      // Open submenu to pick material / craft card
      fireEvent.click(subTrigger);
      const matItem = await screen.findByTestId('attach-material-mat-1234567890ab');
      expect(screen.getByTestId('attach-craft-card-abcdef123456')).toBeTruthy();
      expect(screen.queryByTestId('attach-craft-kb-genre/xianxia-cultivation')).toBeNull();

      fireEvent.click(matItem);
      expect(addAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'file',
          id: 'material:mat-1234567890ab',
        }),
      );
      unmount();

      // Empty project: project-content submenu row is completely omitted
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        fs: { readDirectory: vi.fn(async () => []) },
        assets: { listMaterials: vi.fn(async () => []) },
        craft: { craftCardList: vi.fn(async () => []) },
      };
      render(
        <ClosureFluentProvider>
          <AgentInput />
        </ClosureFluentProvider>,
      );
      fireEvent.click(screen.getByLabelText(t('agent.attach')));
      expect(await screen.findByTestId('attach-upload-file')).toBeTruthy();
      expect(screen.getByTestId('attach-upload-image')).toBeTruthy();
      await waitFor(() => {
        expect(screen.queryByTestId('attach-project-content-trigger')).toBeNull();
      });
    });
  });

  // ── Deliverable 7: WorldSim V2 Starter Pack & Atlas Genre Terrain Preset ──
  describe('Deliverable 7: WorldSim V2 starter packs & Atlas genre terrain presets', () => {
    it('WorldUndercurrentView loads BUILTIN_WORLD_SIM_PRESET_PACKS and applies starter pack via real IPC', async () => {
      const onSetAutonomyMode = vi.fn(async () => ({ ok: true }));
      const onApplyStarterPack = vi.fn(async () => ({
        ok: true,
        createdFactionClockCount: 2,
        createdActorClockCount: 1,
        skippedDuplicateCount: 0,
      }));
      const dashboard = createEmptyWorldSimDashboard();
      dashboard.effectiveAutonomyMode = 'passive_ledger';

      render(
        <ClosureFluentProvider>
          <WorldUndercurrentView
            dashboard={dashboard}
            loading={false}
            error={null}
            tickRunning={false}
            mutating={false}
            blockedAuditLogs={[]}
            customTablesRadar={null}
            lockedActorIds={new Set()}
            deprecatedActorIds={new Set()}
            resolveEpisodeLabel={() => null}
            resolveSubjectName={() => undefined}
            onRetry={() => undefined}
            onSetAutonomyMode={onSetAutonomyMode}
            onApplyStarterPack={onApplyStarterPack}
            onRunManualTick={async () => ({ ok: true })}
            onRollbackLastTick={async () => ({ ok: true })}
            onOverrideItem={async () => ({ ok: true })}
            onFocusActorOnGraph={() => undefined}
            onOpenActorCard={() => undefined}
            onJumpToOutline={() => undefined}
            onOpenSystemTable={() => undefined}
            onOpenAtlasNode={() => undefined}
            genreTags={['仙侠', '修真']}
            projectPath="/projects/w10-test"
            locale="zh-CN"
            t={t}
            panelId="world-panel"
            labelledBy="world-tab"
          />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByTestId('world-sim-starter-pack-trigger'));
      const popover = await screen.findByTestId('world-sim-starter-pack-popover');
      const packItems = popover.querySelectorAll('[data-world-sim-pack-id]');
      expect(packItems).toHaveLength(BUILTIN_WORLD_SIM_PRESET_PACKS.length);
      expect(packItems[0]!.getAttribute('data-world-sim-pack-recommended')).toBe('true');

      fireEvent.click(packItems[0]!);
      await waitFor(() => {
        expect(onApplyStarterPack).toHaveBeenCalledWith(
          BUILTIN_WORLD_SIM_PRESET_PACKS[0]!.presetId,
          BUILTIN_WORLD_SIM_PRESET_PACKS[0]!.recommendedAutonomyMode,
        );
      });
      expect(await screen.findByTestId('world-sim-active-starter-pack')).toBeTruthy();
    });

    it('AtlasEditor exposes BUILTIN_ATLAS_GENRE_PRESETS picker, pins book match, and applies template + banner', async () => {
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
      const workspace = sharedUiWorkspace('atlas-w10');
      const chain = sharedUiChain(workspace);

      render(
        <ClosureFluentProvider>
          <AtlasEditor
            projectId="atlas-w10"
            projectEpoch="epoch-w10"
            actorId="author-1"
            port={chain.port}
            projectPath="/projects/w10-test"
            locale="zh-CN"
          />
        </ClosureFluentProvider>,
      );

      await screen.findByRole('button', { name: /^Hall ·/ });
      fireEvent.click(screen.getByTestId('atlas-genre-preset-trigger'));
      const popover = await screen.findByTestId('atlas-genre-preset-popover');
      const presetCards = popover.querySelectorAll('[data-testid^="atlas-genre-preset-item-"]');
      expect(presetCards).toHaveLength(BUILTIN_ATLAS_GENRE_PRESETS.length);
      expect(presetCards[0]!.getAttribute('data-recommended')).toBe('true');

      const urbanPreset = BUILTIN_ATLAS_GENRE_PRESETS.find(
        (p) => p.presetId === 'atlas-urban-metro',
      )!;
      fireEvent.click(
        within(popover).getByTestId(`atlas-genre-preset-apply-${urbanPreset.presetId}`),
      );

      const activeBanner = await screen.findByTestId('atlas-active-genre-preset');
      expect(activeBanner.textContent).toContain(urbanPreset.name);
      const templateSelect = screen.getByLabelText('生成模板') as HTMLSelectElement;
      expect(templateSelect.value).toBe('modern');
    });
  });

  // ── Deliverable 8: 1:1 zh-CN / en-US i18n YAML symmetry across all touched namespaces ──
  describe('Deliverable 8: Bilingual zh-CN / en-US i18n YAML 1:1 key symmetry', () => {
    const TOUCHED_NAMESPACES = [
      'writing',
      'outline',
      'setting',
      'agent',
      'workbench',
      'world',
      'atlas',
    ] as const;

    it.each(TOUCHED_NAMESPACES)('%s.yaml has 1:1 identical leaf keys in zh-CN and en-US', (ns) => {
      const zhRaw = fs.readFileSync(
        path.resolve(__dirname, `../src/shared/i18n/zh-CN/${ns}.yaml`),
        'utf-8',
      );
      const enRaw = fs.readFileSync(
        path.resolve(__dirname, `../src/shared/i18n/en-US/${ns}.yaml`),
        'utf-8',
      );
      const zhKeys = collectLeafKeys(loadYaml(zhRaw));
      const enKeys = collectLeafKeys(loadYaml(enRaw));
      expect(zhKeys).toEqual(enKeys);
    });
  });

  // ── Review #897 / CDP #891 Regression Guards ──
  describe('Review #897 / CDP #891 Regression Guards: React #185 snapshot stability & axisLabels i18n', () => {
    it('SettingPage renders stably without React #185 when creative_brief is undefined and when genre_tags is populated', async () => {
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        fs: { readDirectory: vi.fn(async () => []) },
        setting: { getCardSchema: vi.fn(async () => ({ schema: cardSchemaSpecSchema.parse({}) })) },
      };

      // Case A: creative_brief is undefined
      useAppStore.setState({
        creativeFields: {
          asset_cards: [],
        },
        locationCardsByProject: {},
        settingView: {
          tab: 'cards',
          typeFilter: 'all',
          selectedCardId: null,
        },
      } as never);

      const firstRender = render(
        <ClosureFluentProvider>
          <SettingPage />
        </ClosureFluentProvider>,
      );

      // Trigger an unrelated store update to prove useSyncExternalStore snapshot stays referentially stable
      act(() => {
        useAppStore.setState({ activePage: 'setting' } as never);
      });
      expect(firstRender.container.querySelector('.setting-page')).not.toBeNull();
      firstRender.unmount();

      // Case B: creative_brief has populated genre_tags
      useAppStore.setState({
        creativeFields: {
          asset_cards: [],
          creative_brief: {
            rawRequirement: '修真升级',
            genre_tags: ['仙侠', '修真', '   '],
          },
        },
      } as never);

      const secondRender = render(
        <ClosureFluentProvider>
          <SettingPage />
        </ClosureFluentProvider>,
      );

      act(() => {
        useAppStore.setState({ resolvedLocale: 'zh-CN' } as never);
      });
      expect(secondRender.container.querySelector('.setting-page')).not.toBeNull();
      secondRender.unmount();
    });

    it('useChapterAlignedReference keeps stable empty memoryEntries snapshot without React #185 loop', () => {
      let renderCount = 0;

      function Probe() {
        renderCount += 1;
        const ref = useChapterAlignedReference({
          activeChapter: null,
          manuscriptPath: null,
          enabled: true,
        });
        return <div data-testid="ref-probe">{String(ref.hasActiveChapter)}</div>;
      }

      useAppStore.setState({
        creativeFields: {},
        novelChapters: [],
        openFiles: [],
      } as never);

      const view = render(<Probe />);
      expect(screen.getByTestId('ref-probe').textContent).toBe('false');
      expect(renderCount).toBeLessThan(5);

      const beforeUpdate = renderCount;
      act(() => {
        useAppStore.setState({ activePage: 'writing' } as never);
      });
      expect(renderCount - beforeUpdate).toBeLessThan(3);
      view.unmount();
    });

    it('CardTemporalEvidenceSection uses valid worldState.axisLabels.* keys instead of bare worldState.axis.*', () => {
      const source = fs.readFileSync(
        path.resolve(__dirname, '../src/features/setting/CardTemporalEvidenceSection.tsx'),
        'utf-8',
      );
      expect(source).not.toContain('worldState.axis.');
      expect(source).toContain('worldState.axisLabels.${patch.axis}');

      for (const axis of ['physical', 'cognitive', 'emotional', 'relational', 'factional']) {
        const zh = translate('zh-CN', `worldState.axisLabels.${axis}`);
        const en = translate('en-US', `worldState.axisLabels.${axis}`);
        expect(zh).not.toBe(`worldState.axisLabels.${axis}`);
        expect(en).not.toBe(`worldState.axisLabels.${axis}`);
      }
    });
  });
});
