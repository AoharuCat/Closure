import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

describe('Wave 10.1A — Preset Modernization & Shared Contracts Single Source of Truth', () => {
  describe('1. Unified BUILT_IN_STYLE_SUITES (12×5=60 cards) & BUILTIN_TITLE_PRESETS (8) + Legacy Aliases', () => {
    it('exports 12 canonical suites (10 general + 2 R18) = 60 valid white-box cards <= 250 chars each and cleanroom safe', () => {
      expect(BUILT_IN_STYLE_SUITES).toHaveLength(12);
      expect(getBuiltInStyleSuites({ allowAdult: false })).toHaveLength(10);
      expect(getBuiltInStyleSuites({ allowAdult: true })).toHaveLength(12);

      const allCards = getAllBuiltInStyleCards({ allowAdult: true });
      expect(allCards).toHaveLength(60);

      const seenCardIds = new Set<string>();
      for (const suite of BUILT_IN_STYLE_SUITES) {
        expect(suite.name).toBe(suite.suiteName);
        expect(suite.adultOnly).toBe(suite.isAdultR18Only);
        for (const slot of STYLE_STAGE_SLOTS) {
          const parsed = whiteBoxStyleCardSchema.parse(suite.cards[slot]);
          expect(seenCardIds.has(parsed.cardId)).toBe(false);
          seenCardIds.add(parsed.cardId);

          const compiled = compileWhiteBoxStyleCard(parsed);
          expect(Array.from(compiled).length).toBeGreaterThan(20);
          expect(Array.from(compiled).length).toBeLessThanOrEqual(250);
          expect(FORBIDDEN_AGE_CONSTRAINT_REGEX.test(compiled)).toBe(false);
          expect(FORBIDDEN_MORALIZING_REGEX.test(compiled)).toBe(false);
        }
      }

      expect(createBuiltInWritingPresets({ allowAdult: false })).toHaveLength(10);
      expect(createBuiltInWritingPresets({ allowAdult: true })).toHaveLength(12);
    });

    it('resolves all historical Agent/UI 02–09 legacy suiteIds losslessly and enforces R18 gate', () => {
      const canonicalIds = new Set(BUILT_IN_STYLE_SUITES.map((s) => s.suiteId));
      for (const [legacyId, targetId] of Object.entries(LEGACY_STYLE_SUITE_ID_ALIASES)) {
        expect(canonicalIds.has(targetId)).toBe(true);
        expect(resolveCanonicalStyleSuiteId(legacyId)).toBe(targetId);
        expect(getStyleSuiteById(legacyId)?.suiteId).toBe(targetId);
      }

      // Specific legacy Agent & UI split examples
      expect(resolveCanonicalStyleSuiteId('suite-02-rule-weird-cold')).toBe(
        'suite-02-weird-rules-taboo',
      );
      expect(resolveCanonicalStyleSuiteId('suite-03-ancient-romance-court')).toBe(
        'suite-06-delicate-romance-tension',
      );
      expect(resolveCanonicalStyleSuiteId('suite-04-folklore-xuanhuan')).toBe(
        'suite-02-weird-rules-taboo',
      );
      expect(resolveCanonicalStyleSuiteId('suite-05-suspense-noir-hardboiled')).toBe(
        'suite-04-hardboiled-noir-suspense',
      );
      expect(resolveCanonicalStyleSuiteId('suite-08-infinite-survival-game')).toBe(
        'suite-08-infinite-tactical-game',
      );
      expect(resolveCanonicalStyleSuiteId('suite-09-cyber-wasteland-punk')).toBe(
        'suite-09-cyber-wasteland-epic',
      );
      expect(resolveCanonicalStyleSuiteId('suite-09-epic-western-fantasy')).toBe(
        'suite-09-cyber-wasteland-epic',
      );
      // Custom user IDs pass through untouched
      expect(resolveCanonicalStyleSuiteId('user-custom-suite-42')).toBe('user-custom-suite-42');

      // R18 adult gate
      expect(
        applyStyleSuiteToConfig('suite-11-r18-taboo-power-tension', { allowAdult: false }),
      ).toBeUndefined();
      const adultCfg = applyStyleSuiteToConfig('suite-12-adult-r18-sensory', { allowAdult: true });
      expect(adultCfg?.proseNarrative?.sourceSuiteId).toBe('suite-12-r18-sensory-world-immersion');
      expect(compileFiveStageStyleSlot(adultCfg, 'proseNarrative', { allowAdult: false })).toBe('');
      expect(
        compileFiveStageStyleSlot(adultCfg, 'proseNarrative', { allowAdult: true }).length,
      ).toBeGreaterThan(20);

      // UI helper applies canonical suite while preserving public_serialized R18 lock
      const publicRules = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      const blocked = applyStyleSuiteToWritingRulesConfig(
        publicRules,
        'suite-11-r18-taboo-power-tension',
      );
      expect(blocked.fiveStageStyle.proseNarrative).toBeUndefined();
      const applied = applyStyleSuiteToWritingRulesConfig(publicRules, 'suite-02-rule-weird-cold');
      expect(applied.fiveStageStyle.proseNarrative?.sourceSuiteId).toBe(
        'suite-02-weird-rules-taboo',
      );
      expect(applied.styleConfirmed).toBe(true);
      expect(getActiveStyleSuiteId(applied.fiveStageStyle)).toBe('suite-02-weird-rules-taboo');

      // Wave 1A: empty/partial fiveStageStyle NEVER silently falls back to suite-01-urban-power-slap
      expect(publicRules.styleConfirmed).toBe(false);
      expect(publicRules.fiveStageStyle).toEqual({});
      expect(publicRules.adultIntimacy.intimacyTone).toBe('gentle_mutual');
      expect(getActiveStyleSuiteId(undefined)).toBeNull();
      expect(getActiveStyleSuiteId({})).toBeNull();
      expect(getActiveStyleSuiteId({ opening: applied.fiveStageStyle.opening })).toBeNull();

      // Wave 1A: isWritingStyleEstablished truth table (new & legacy backward compat)
      expect(isWritingStyleEstablished(publicRules)).toBe(false);
      expect(
        isWritingStyleEstablished(publicRules, '非空 style.md 也不覆盖显式 styleConfirmed=false'),
      ).toBe(false);
      expect(isWritingStyleEstablished(applied)).toBe(true);
      const legacyWithCard = writingRulesConfigSchema.parse({
        fiveStageStyle: { proseNarrative: applied.fiveStageStyle.proseNarrative },
      });
      expect(legacyWithCard.styleConfirmed).toBeUndefined();
      expect(isWritingStyleEstablished(legacyWithCard)).toBe(true);
      const legacyEmpty = writingRulesConfigSchema.parse({ fiveStageStyle: {} });
      expect(legacyEmpty.styleConfirmed).toBeUndefined();
      expect(isWritingStyleEstablished(legacyEmpty)).toBe(false);
      expect(isWritingStyleEstablished(legacyEmpty, '老书手写文风指南')).toBe(true);
    });

    it('unifies 8 BUILTIN_TITLE_PRESETS with synced examples/sampleTitles/defaultSamples and R18 gate', () => {
      expect(BUILTIN_TITLE_PRESETS).toHaveLength(8);
      expect(getBuiltInTitlePresets({ allowAdult: false })).toHaveLength(7);
      expect(getBuiltInTitlePresets({ allowAdult: true })).toHaveLength(8);
      for (const preset of BUILTIN_TITLE_PRESETS) {
        expect(preset.presetId).toBe(preset.presetCardId);
        expect(preset.examples).toEqual(preset.sampleTitles);
        expect(preset.examples).toEqual(preset.defaultSamples);
        expect(preset.examples.length).toBeGreaterThanOrEqual(3);
        expect(FORBIDDEN_MORALIZING_REGEX.test(preset.promptDirective)).toBe(false);
      }
      expect(getBuiltInTitlePresetById('r18_undercurrent', { allowAdult: false })).toBeUndefined();
      expect(getBuiltInTitlePresetById('r18_undercurrent', { allowAdult: true })?.presetId).toBe(
        'r18_undercurrent',
      );
    });
  });

  describe('2. card-schema.ts illegal space bug fix & read compatibility', () => {
    it('fixes state_policy_decree in pack-09 and transparently normalizes legacy spaced IDs', () => {
      const pack09 = BUILTIN_CARD_PRESET_PACKS.find(
        (p) => p.id === 'pack-09-historical-intrigue-era-wealth',
      );
      expect(pack09).toBeDefined();
      const catIds = pack09!.customCategories.map((c) => c.id);
      expect(catIds).toContain('state_policy_decree');
      expect(catIds.some((id) => /\s/.test(id))).toBe(false);

      // Zero whitespace in any built-in card preset pack category ID
      for (const pack of BUILTIN_CARD_PRESET_PACKS) {
        for (const cat of pack.customCategories) {
          expect(/\s/.test(cat.id)).toBe(false);
        }
      }

      // Legacy read compatibility normalizer
      expect(normalizeCardCategoryId('state_policy_ decree')).toBe('state_policy_decree');
      expect(normalizeCardCategoryId('category:state_policy_ decree')).toBe(
        'category:state_policy_decree',
      );

      const legacySpec = cardSchemaSpecSchema.parse({
        appliedPresetIds: ['pack-09-historical-intrigue-era-wealth'],
        customCategories: [{ id: 'state_policy_ decree', label: '国策变法', baseType: 'rule' }],
        customFields: [
          {
            key: 'decreeImpact',
            label: '变法影响',
            appliesTo: ['state_policy_ decree'],
            control: 'text',
          },
        ],
      });
      expect(legacySpec.customCategories[0]!.id).toBe('state_policy_decree');
      expect(legacySpec.customFields[0]!.appliesTo).toEqual(['state_policy_decree']);

      // Legacy card still storing spaced customCategory resolves cleanly
      expect(
        resolveCustomCategoryDef(legacySpec, {
          type: 'rule',
          customCategory: 'state_policy_ decree',
        })?.id,
      ).toBe('state_policy_decree');
      expect(
        doesCustomFieldApplyToCard(legacySpec.customFields[0]!, {
          type: 'rule',
          customCategory: 'state_policy_ decree',
        }),
      ).toBe(true);

      // Update action targeting legacy spaced ID succeeds
      const updated = applyCardSchemaActions(legacySpec, [
        {
          op: 'update_category',
          categoryId: 'state_policy_ decree',
          patch: { label: '国策变法·新' },
        },
      ]);
      expect(updated.customCategories[0]!.label).toBe('国策变法·新');
    });
  });

  describe('3. craft-type-vocab.ts typo fix, gloss refresh & bidirectional doc<->card mapping', () => {
    it('replaces jinzhishao with jinshouzhi, preserves legacy aliases & spatial_ladder, and updates gloss', () => {
      const values = CRAFT_TYPE_VOCAB.map((e) => e.value);
      expect(values).toContain('jinshouzhi');
      expect(values).not.toContain('jinzhishao');

      expect(normalizeCraftDocType('jinzhishao')).toBe('jinshouzhi');
      expect(normalizeCraftDocType('jinshouzhi')).toBe('jinshouzhi');
      expect(normalizeCraftDocType('spatial_ladder')).toBe('pattern');
      expect(normalizeCraftDocType('custom_author_type')).toBe('custom_author_type');

      const playbookGloss = CRAFT_TYPE_VOCAB.find((e) => e.value === 'playbook')!.gloss;
      const patternGloss = CRAFT_TYPE_VOCAB.find((e) => e.value === 'pattern')!.gloss;
      expect(playbookGloss).toContain('20');
      expect(patternGloss).toContain('10');
    });

    it('provides complete bidirectional mapping between 10 doc types and 13 closed card categories', () => {
      const validCardCats = new Set<string>(CRAFT_CARD_CATEGORY_VALUES);
      const validDocTypes = new Set<string>(CRAFT_TYPE_VOCAB.map((e) => e.value));

      for (const entry of CRAFT_TYPE_VOCAB) {
        const mapped = CRAFT_DOC_TO_CARD_CATEGORY_MAP[entry.value];
        expect(mapped.length).toBeGreaterThan(0);
        for (const cat of mapped) {
          expect(validCardCats.has(cat)).toBe(true);
        }
      }

      for (const cat of CRAFT_CARD_CATEGORY_VALUES) {
        const mappedDocs = CRAFT_CARD_TO_DOC_TYPE_MAP[cat];
        expect(mappedDocs.length).toBeGreaterThan(0);
        for (const docType of mappedDocs) {
          expect(validDocTypes.has(docType)).toBe(true);
        }
        expect(getCraftDocTypesForCardCategory(cat)).toEqual(mappedDocs);
      }

      // Legacy alias query works seamlessly
      expect(getCraftCardCategoriesForDocType('jinzhishao')).toEqual(
        CRAFT_DOC_TO_CARD_CATEGORY_MAP.jinshouzhi,
      );
      expect(getCraftCardCategoriesForDocType('spatial_ladder')).toEqual(
        CRAFT_DOC_TO_CARD_CATEGORY_MAP.pattern,
      );
    });
  });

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

  describe('9. Preload zero-Zod channels & Craft-KB / Preset Hub IPC contracts', () => {
    it('keeps contracts/channels.ts 100% import-free (zero Zod) and registers all 10 new channels in desktopIpcSchema', () => {
      const channelsSource = readFileSync(
        resolve(__dirname, '../src/contracts/channels.ts'),
        'utf8',
      );
      expect(channelsSource).not.toMatch(/^\s*import\s+/m);
      expect(channelsSource).not.toMatch(/from\s+['"]zod['"]/);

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
