import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESETS,
  LEGACY_STYLE_SUITE_ID_ALIASES,
  STYLE_STAGE_SLOTS,
  applyStyleSuiteToConfig,
  applyStyleSuiteToWritingRulesConfig,
  compileFiveStageStyleSlot,
  compileWhiteBoxStyleCard,
  createBuiltInWritingPresets,
  createDefaultWritingRulesConfig,
  getActiveStyleSuiteId,
  getAllBuiltInStyleCards,
  getBuiltInStyleSuites,
  getBuiltInTitlePresetById,
  getBuiltInTitlePresets,
  getStyleSuiteById,
  isWritingStyleEstablished,
  resolveCanonicalStyleSuiteId,
  whiteBoxStyleCardSchema,
  writingRulesConfigSchema,
  BUILTIN_CARD_PRESET_PACKS,
  applyCardSchemaActions,
  cardSchemaSpecSchema,
  doesCustomFieldApplyToCard,
  normalizeCardCategoryId,
  resolveCustomCategoryDef,
  CRAFT_CARD_CATEGORY_VALUES,
  CRAFT_CARD_TO_DOC_TYPE_MAP,
  CRAFT_DOC_TO_CARD_CATEGORY_MAP,
  CRAFT_TYPE_VOCAB,
  getCraftCardCategoriesForDocType,
  getCraftDocTypesForCardCategory,
  normalizeCraftDocType,
  GENRE_PLOT_RULER_PRESET_KEYS,
  GENRE_PLOT_RULER_PRESETS,
  listGenrePlotRulerPresets,
  plotRulerBandSchema,
  resolveGenrePlotRulerPreset,
  BUILTIN_CUSTOM_TABLE_PRESETS,
  applyCustomTableMutation,
  customWorldTableDefSchema,
  evaluateSafeAssertion,
  evaluateSafeFormula,
  getBuiltinCustomTablePreset,
  resolveCustomTablePresetsForGenres,
  BUILTIN_WORLD_SIM_PRESET_PACKS,
  getWorldSimPresetPack,
  resolveWorldSimPresetPackForGenres,
  BUILTIN_ATLAS_GENRE_PRESETS,
  getAtlasGenrePreset,
  resolveAtlasGenrePresetForGenres,
  GENRE_BUNDLE_REGISTRY,
  GENRE_TAXONOMY,
  PATTERN_SEEDS,
  VISUAL_WEBNOVEL_GENRE_RECIPE_KEYS,
  CLICHE_PHRASES_ZH,
  getGenreBundleByTaxonomyValue,
  listGenreBundles,
  mergeAntiClicheWordbanks,
  resolveGenrePresetBundle,
  CRAFT_KB_IPC_CHANNELS,
  PRESET_HUB_IPC_CHANNELS,
  desktopIpcSchema,
} from '../src/index';
import {
  craftKbListDocsInputSchema,
  craftKbReadDocInputSchema,
  craftKbSaveOverlayInputSchema,
  presetHubListPacksInputSchema,
  presetHubPackRecordSchema,
  presetHubReadGlobalMaterialPreviewInputSchema,
  presetHubSavePackInputSchema,
} from '../src/server';
import { STANDARD_TRAVEL_SPEED_PROFILES } from '../src/atlas/index';

const FORBIDDEN_AGE_CONSTRAINT_REGEX = new RegExp(
  [
    '年' + '龄',
    '必须' + '成年',
    '成年' + '角色',
    '未' + '成年',
    '18' + '岁',
    '十八' + '岁',
    '年' + '满',
  ].join('|'),
  'u',
);

const FORBIDDEN_MORALIZING_REGEX = new RegExp(
  [
    '道' + '德',
    '公序' + '良俗',
    '三' + '观',
    '健康' + '向上',
    '平等' + '温和',
    '教' + '化',
    '说' + '教',
    '低' + '俗',
  ].join('|'),
  'u',
);

describe('Genre Rulers, Custom Tables, WorldSim/Atlas Presets & IPC Contracts', () => {
  describe('4. GENRE_PLOT_RULER_PRESETS expanded to 25 (18 + 5 domains + 2 R18)', () => {
    it('hits all 5 newly added domains and 2 R18 rulers accurately without falling back to xianxia', () => {
      expect(GENRE_PLOT_RULER_PRESET_KEYS).toHaveLength(25);
      expect(listGenrePlotRulerPresets({ allowAdult: false })).toHaveLength(23);
      expect(listGenrePlotRulerPresets({ allowAdult: true })).toHaveLength(25);

      for (const key of GENRE_PLOT_RULER_PRESET_KEYS) {
        const preset = GENRE_PLOT_RULER_PRESETS[key];
        for (const band of [
          preset.compressionToReboundRatioBand,
          preset.unitChapterSpanBand,
          preset.hookDensityPer10EpisodesBand,
          preset.foreshadowDensityPer10kBand,
        ]) {
          expect(() => plotRulerBandSchema.parse(band)).not.toThrow();
        }
      }

      // 5 new domain hits
      expect(resolveGenrePlotRulerPreset(['奇幻'])?.presetKey).toBe('fantasy');
      expect(resolveGenrePlotRulerPreset(['武侠'])?.presetKey).toBe('wuxia');
      expect(resolveGenrePlotRulerPreset(['游戏'])?.presetKey).toBe('game');
      expect(resolveGenrePlotRulerPreset(['体育'])?.presetKey).toBe('sports');
      expect(resolveGenrePlotRulerPreset(['军事'])?.presetKey).toBe('military');

      // 2 new R18 hits + adult gate enforcement
      expect(resolveGenrePlotRulerPreset(['禁忌背德'], { allowAdult: false })).toBeUndefined();
      expect(resolveGenrePlotRulerPreset(['禁忌背德'], { allowAdult: true })?.presetKey).toBe(
        'r18-high-tension-taboo-romance',
      );
      expect(resolveGenrePlotRulerPreset(['ABO信息素'], { allowAdult: false })).toBeUndefined();
      expect(resolveGenrePlotRulerPreset(['ABO信息素'], { allowAdult: true })?.presetKey).toBe(
        'r18-special-setting-abo-succubus',
      );
    });
  });

  describe('5. BUILTIN_CUSTOM_TABLE_PRESETS (6 blueprints with safe AST formulas)', () => {
    it('validates all 6 blueprints and executes their AST formulas & invariants cleanly', () => {
      expect(BUILTIN_CUSTOM_TABLE_PRESETS).toHaveLength(6);

      for (const preset of BUILTIN_CUSTOM_TABLE_PRESETS) {
        const parsedDef = customWorldTableDefSchema.parse(preset.tableDef);
        expect(parsedDef.columns.length).toBeGreaterThanOrEqual(5);
        expect(preset.genreTags.length).toBeGreaterThan(0);
        expect(getBuiltinCustomTablePreset(preset.presetId)?.presetId).toBe(preset.presetId);

        // Execute real mutation on sample initial rows to prove every computed_formula & invariant is valid AST
        const sampleRow = preset.sampleInitialRows[0]!;
        const mutated = applyCustomTableMutation(
          parsedDef,
          [],
          [
            {
              op: 'upsert_row',
              rowKey: sampleRow.rowKey,
              values: { ...sampleRow.values },
            },
          ],
        );
        expect(
          mutated.ok,
          `Preset ${preset.presetId} failed mutation: ${JSON.stringify(mutated.violations)}`,
        ).toBe(true);
        expect(mutated.rows.length).toBeGreaterThanOrEqual(1);
        expect(mutated.violations).toEqual([]);
      }

      expect(resolveCustomTablePresetsForGenres(['历史', '权谋']).map((p) => p.presetId)).toContain(
        'court-bureaucracy-faction-board',
      );
      expect(resolveCustomTablePresetsForGenres(['末世囤货']).map((p) => p.presetId)).toContain(
        'apocalypse-base-survival-ledger',
      );
    });
  });

  describe('6. Wave 9A WorldSim V2 genre starter packs (BUILTIN_WORLD_SIM_PRESET_PACKS)', () => {
    it('ships 8 genre packs whose tickFormulaExpr and triggerAssertionExpr evaluate cleanly via safe AST', () => {
      expect(BUILTIN_WORLD_SIM_PRESET_PACKS.length).toBeGreaterThanOrEqual(8);

      for (const pack of BUILTIN_WORLD_SIM_PRESET_PACKS) {
        expect(getWorldSimPresetPack(pack.presetId)?.presetId).toBe(pack.presetId);
        expect(pack.factionClockTemplates.length).toBeGreaterThanOrEqual(1);
        expect(pack.actorAgendaTemplates.length).toBeGreaterThanOrEqual(1);

        for (const clock of pack.factionClockTemplates) {
          const nextVal = evaluateSafeFormula(clock.tickFormulaExpr, { value: 50 });
          expect(Number.isFinite(nextVal)).toBe(true);
          const triggered = evaluateSafeAssertion(clock.triggerAssertionExpr, { value: nextVal });
          expect(typeof triggered).toBe('boolean');
        }
      }

      expect(resolveWorldSimPresetPackForGenres(['历史', '权谋']).presetId).toBe(
        'worldsim-historical-court',
      );
      expect(resolveWorldSimPresetPackForGenres(['末世囤货']).presetId).toBe(
        'worldsim-apocalypse-survival',
      );
      expect(resolveWorldSimPresetPackForGenres(['悬疑', '规则怪谈']).presetId).toBe(
        'worldsim-mystery-rule-horror',
      );
    });
  });

  describe('7. Wave 8B Atlas genre territory & terrain presets (BUILTIN_ATLAS_GENRE_PRESETS)', () => {
    it('ships 7 genre atlas presets bound to valid STANDARD_TRAVEL_SPEED_PROFILES', () => {
      expect(BUILTIN_ATLAS_GENRE_PRESETS.length).toBeGreaterThanOrEqual(7);

      for (const preset of BUILTIN_ATLAS_GENRE_PRESETS) {
        expect(getAtlasGenrePreset(preset.presetId)?.presetId).toBe(preset.presetId);
        expect(STANDARD_TRAVEL_SPEED_PROFILES[preset.defaultPrimarySpeedProfileId]).toBeDefined();
        expect(preset.recommendedSpeedProfileIds).toContain(preset.defaultPrimarySpeedProfileId);
        for (const speedId of preset.recommendedSpeedProfileIds) {
          expect(STANDARD_TRAVEL_SPEED_PROFILES[speedId]).toBeDefined();
        }
        expect(preset.domainTiers.length).toBeGreaterThanOrEqual(3);
        expect(preset.terrainMovementCosts.length).toBeGreaterThanOrEqual(2);
      }

      expect(resolveAtlasGenrePresetForGenres(['仙侠']).presetId).toBe('atlas-xianxia-realms');
      expect(resolveAtlasGenrePresetForGenres(['历史']).presetId).toBe('atlas-historical-empire');
      expect(resolveAtlasGenrePresetForGenres(['奇幻']).presetId).toBe('atlas-western-fantasy');
    });
  });

  describe('8. GENRE_BUNDLE_REGISTRY integrity, R18/General isolation & unified anti-cliche wordbanks', () => {
    it('covers every domain and trope in GENRE_TAXONOMY with 100% valid cross-subsystem references', () => {
      const domainAndTropeValues = GENRE_TAXONOMY.filter(
        (axis) => axis.key === 'domain' || axis.key === 'trope',
      ).flatMap((axis) => axis.values);

      const cardPackIds = new Set(BUILTIN_CARD_PRESET_PACKS.map((p) => p.id));
      const customTableIds = new Set(BUILTIN_CUSTOM_TABLE_PRESETS.map((p) => p.presetId));
      const styleSuiteIds = new Set(BUILT_IN_STYLE_SUITES.map((s) => s.suiteId));
      const titlePresetIds = new Set(BUILTIN_TITLE_PRESETS.map((t) => t.presetId));
      const atlasIds = new Set(BUILTIN_ATLAS_GENRE_PRESETS.map((a) => a.presetId));
      const worldSimIds = new Set(BUILTIN_WORLD_SIM_PRESET_PACKS.map((w) => w.presetId));
      const visualRecipeIds = new Set<string>(VISUAL_WEBNOVEL_GENRE_RECIPE_KEYS);

      for (const entry of domainAndTropeValues) {
        const bundle = GENRE_BUNDLE_REGISTRY[entry.value];
        expect(bundle, `Missing GENRE_BUNDLE_REGISTRY entry for "${entry.value}"`).toBeDefined();
        expect(bundle!.adultOnly).toBe(Boolean(entry.adultOnly));
        expect(GENRE_PLOT_RULER_PRESETS[bundle!.plotRulerKey]).toBeDefined();
        expect(cardPackIds.has(bundle!.cardPresetPackId)).toBe(true);
        expect(styleSuiteIds.has(bundle!.styleSuiteId)).toBe(true);
        expect(titlePresetIds.has(bundle!.titlePresetId)).toBe(true);
        expect(atlasIds.has(bundle!.atlasPresetId)).toBe(true);
        expect(worldSimIds.has(bundle!.worldSimPresetPackId)).toBe(true);
        expect(visualRecipeIds.has(bundle!.visualGenreRecipeKey)).toBe(true);
        for (const pId of bundle!.recommendedPatternIds) {
          expect(PATTERN_SEEDS[pId]).toBeDefined();
        }
        for (const tId of bundle!.customTablePresetIds) {
          expect(customTableIds.has(tId)).toBe(true);
        }
      }
    });

    it('strictly blocks adultOnly bundles in general/public_serialized mode and enables them in R18 mode', () => {
      expect(listGenreBundles({ allowAdult: false }).every((b) => !b.adultOnly)).toBe(true);
      expect(listGenreBundles({ allowAdult: true }).some((b) => b.adultOnly)).toBe(true);
      expect(getGenreBundleByTaxonomyValue('禁忌背德', { allowAdult: false })).toBeUndefined();
      expect(getGenreBundleByTaxonomyValue('强取豪夺', { allowAdult: true })?.taxonomyValue).toBe(
        '禁忌背德',
      );

      // Pure R18 tags passed in general/public_serialized mode MUST NEVER return adultOnly pack
      const generalBlocked = resolveGenrePresetBundle(
        ['禁忌背德', 'ABO信息素'],
        'public_serialized',
      );
      expect(generalBlocked.allowAdult).toBe(false);
      expect(generalBlocked.primary.adultOnly).toBe(false);
      expect(generalBlocked.cardPresetPackId).not.toBe('pack-12-r18-niche-xp-expansion');
      expect(generalBlocked.styleSuiteId).not.toMatch(/^suite-1[12]-r18/);
      expect(generalBlocked.titlePresetId).not.toBe('r18_undercurrent');
      expect(generalBlocked.playbookIds.some((id) => id.startsWith('r18-'))).toBe(false);

      // Mixed domain + R18 trope in general mode falls back to the general domain
      const mixedGeneral = resolveGenrePresetBundle(['仙侠', '禁忌背德'], 'general');
      expect(mixedGeneral.primary.taxonomyValue).toBe('仙侠');
      expect(mixedGeneral.primary.adultOnly).toBe(false);

      // R18 mode unlocks full R18 bundle
      const adultResolved = resolveGenrePresetBundle(['禁忌背德'], 'adult_native_r18');
      expect(adultResolved.allowAdult).toBe(true);
      expect(adultResolved.primary.adultOnly).toBe(true);
      expect(adultResolved.plotRulerKey).toBe('r18-high-tension-taboo-romance');
      expect(adultResolved.cardPresetPackId).toBe('pack-12-r18-niche-xp-expansion');
      expect(adultResolved.styleSuiteId).toBe('suite-11-r18-taboo-power-tension');
      expect(adultResolved.titlePresetId).toBe('r18_undercurrent');

      // Trope priority over domain + alias matching
      const ruleHorror = resolveGenrePresetBundle(['悬疑', '死亡轮回'], 'public_serialized');
      expect(ruleHorror.primary.taxonomyValue).toBe('规则怪谈');
      expect(ruleHorror.plotRulerKey).toBe('rule-horror-time-loop');
      expect(ruleHorror.playbookIds).toContain('rule-horror-time-loop');
      expect(ruleHorror.playbookIds).toContain('playbook-mystery');
    });

    it('merges user anti-cliche wordbank overrides for both pre-write and post-write consumers', () => {
      const merged = mergeAntiClicheWordbanks(
        {
          addCliches: ['命运的丝线', '瞳孔地震'],
          removeCliches: ['然而', '与此同时'],
          addCrutchWords: ['说白了'],
          removeCrutchWords: ['非常'],
          addFilterWords: ['心知肚明'],
          removeFilterWords: ['看到'],
          disabledLintPackIds: ['sensory-and-cliche-zh'],
        },
        ['自定义禁止词'],
      );
      expect(merged.cliches).toContain('命运的丝线');
      expect(merged.cliches).toContain('自定义禁止词');
      expect(merged.cliches).not.toContain('然而');
      expect(merged.crutchAll).toContain('说白了');
      expect(merged.crutchAll).not.toContain('非常');
      expect(merged.filterWords).toContain('心知肚明');
      expect(merged.filterWords).not.toContain('看到');
      expect(merged.allPreWriteBannedTerms).toContain('命运的丝线');
      expect(merged.allPreWriteBannedTerms).toContain('说白了');
      expect(merged.allPostWriteLintTerms).toContain('心知肚明');
      expect(merged.allPostWriteLintTerms.length).toBeGreaterThanOrEqual(CLICHE_PHRASES_ZH.length);
      expect(merged.disabledLintPackIds).toEqual(['sensory-and-cliche-zh']);
    });
  });

  describe('9. Craft-KB / Preset Hub IPC contracts', () => {
    it('registers all 10 Craft-KB and Preset Hub channels in desktopIpcSchema', () => {
      expect(Object.values(CRAFT_KB_IPC_CHANNELS)).toEqual([
        'craft-kb:list-docs',
        'craft-kb:read-doc',
        'craft-kb:save-overlay',
        'craft-kb:reset-overlay',
        'craft-kb:list-skills',
        'craft-kb:read-skill',
      ]);
      expect(Object.values(PRESET_HUB_IPC_CHANNELS)).toEqual([
        'preset-hub:list-packs',
        'preset-hub:save-pack',
        'preset-hub:delete-pack',
        'preset-hub:read-global-material-preview',
      ]);

      for (const ch of [
        ...Object.values(CRAFT_KB_IPC_CHANNELS),
        ...Object.values(PRESET_HUB_IPC_CHANNELS),
      ]) {
        expect(desktopIpcSchema.safeParse({ channel: ch }).success).toBe(true);
      }
    });

    it('validates Craft-KB and Preset Hub IPC DTO schemas with fail-closed allowAdult defaults', () => {
      expect(craftKbListDocsInputSchema.parse({}).allowAdult).toBe(false);
      expect(craftKbReadDocInputSchema.parse({ id: 'playbook-xianxia' }).allowAdult).toBe(false);
      expect(
        craftKbSaveOverlayInputSchema.parse({
          id: 'playbook-xianxia',
          markdown: '# 自定义玄幻手册',
        }).id,
      ).toBe('playbook-xianxia');

      expect(presetHubListPacksInputSchema.parse({}).allowAdult).toBe(false);
      expect(
        presetHubSavePackInputSchema.parse({
          kind: 'genre_bundle',
          name: '我的玄幻起手包',
          payload: { styleSuiteId: 'suite-03-classical-xianxia-dao' },
        }).ratingScope,
      ).toBe('general');
      expect(
        presetHubPackRecordSchema.parse({
          packId: 'pack-user-1',
          kind: 'writing_rules',
          name: '冷硬悬疑自用预设',
          payload: {},
          createdAt: '2026-11-21T00:00:00Z',
          updatedAt: '2026-11-21T00:00:00Z',
        }).schemaVersion,
      ).toBe(1);
      expect(
        presetHubReadGlobalMaterialPreviewInputSchema.parse({ materialId: 'mat-1' }).maxChars,
      ).toBe(24_000);
    });
  });
});
