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

describe('Preset Modernization — Style Suites, Title Presets & Card Vocab', () => {
  describe('1. Unified BUILT_IN_STYLE_SUITES (12×5=60 cards) & BUILTIN_TITLE_PRESETS (9) + Legacy Aliases', () => {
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

    it('unifies 9 BUILTIN_TITLE_PRESETS (minimal_punch first) with synced examples/sampleTitles/defaultSamples and R18 gate', () => {
      expect(BUILTIN_TITLE_PRESETS).toHaveLength(9);
      expect(BUILTIN_TITLE_PRESETS[0]?.presetId).toBe('minimal_punch');
      expect(getBuiltInTitlePresets({ allowAdult: false })).toHaveLength(8);
      expect(getBuiltInTitlePresets({ allowAdult: true })).toHaveLength(9);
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
});
