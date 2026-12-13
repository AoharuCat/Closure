import { describe, expect, it } from 'vitest';
import {
  BUILTIN_CARD_PRESET_PACKS,
  CARD_SCHEMA_RELATIVE_PATH,
  CUSTOM_FIELD_CONTROLS,
  CUSTOM_FIELD_PROMPT_TIERS,
  applyCardSchemaActions,
  cardSchemaActionSchema,
  cardSchemaSpecSchema,
  createEmptyCardSchemaSpec,
  customFieldDefSchema,
  formatCustomFieldValue,
  getBuiltinCardPresetPack,
  listBuiltinCardPresetPacks,
  resolveApplicableCustomFields,
  resolveCustomCategoryDef,
  validateDetailsAgainstCardSchema,
} from '../src/contracts/card-schema';

describe('Wave 7 M4 — card-schema (.closure/setting/card-schema.yaml)', () => {
  it('defines canonical relative path, 8 controls, and 3 prompt tiers', () => {
    expect(CARD_SCHEMA_RELATIVE_PATH).toBe('.closure/setting/card-schema.yaml');
    expect(CUSTOM_FIELD_CONTROLS).toEqual([
      'text',
      'multiline',
      'number',
      'select',
      'chips',
      'boolean',
      'gauge',
      'card_ref',
    ]);
    expect(CUSTOM_FIELD_PROMPT_TIERS).toEqual(['core', 'scene_brief', 'tool_only']);
  });

  it('validates customFieldDefSchema constraints (min <= max, select requires options)', () => {
    expect(() =>
      customFieldDefSchema.parse({
        key: 'bad_range',
        label: '坏区间',
        appliesTo: ['character'],
        control: 'gauge',
        min: 100,
        max: 10,
      }),
    ).toThrow(/max/);

    expect(() =>
      customFieldDefSchema.parse({
        key: 'bad_select',
        label: '无选项下拉',
        appliesTo: ['character'],
        control: 'select',
        options: [],
      }),
    ).toThrow(/options/);
  });

  it('ships all 12 genre preset packs and strictly gates pack #12 when not adult-unlocked', () => {
    expect(BUILTIN_CARD_PRESET_PACKS).toHaveLength(12);
    expect(BUILTIN_CARD_PRESET_PACKS.map((p) => p.index)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);

    for (const pack of BUILTIN_CARD_PRESET_PACKS) {
      expect(pack.customCategories.length).toBeGreaterThanOrEqual(1);
      expect(pack.customFields.length).toBeGreaterThanOrEqual(4);
      const parsedSpec = cardSchemaSpecSchema.parse({
        appliedPresetIds: [pack.id],
        customCategories: pack.customCategories,
        customFields: pack.customFields,
      });
      expect(parsedSpec.customFields.length).toBe(pack.customFields.length);
    }

    const r18Pack = BUILTIN_CARD_PRESET_PACKS[11];
    expect(r18Pack.adultOnly).toBe(true);
    expect(listBuiltinCardPresetPacks()).toHaveLength(11);
    expect(listBuiltinCardPresetPacks({ allowAdult: false })).toHaveLength(11);
    expect(listBuiltinCardPresetPacks({ allowAdult: true })).toHaveLength(12);
    expect(getBuiltinCardPresetPack(r18Pack.id)).toBeUndefined();
    expect(getBuiltinCardPresetPack(r18Pack.id, { allowAdult: true })?.id).toBe(r18Pack.id);
  });
  it('projects bounded cardSchemaActionSchema actions cleanly and enforces adult gate', () => {
    const empty = createEmptyCardSchemaSpec();
    const xianxiaId = BUILTIN_CARD_PRESET_PACKS[0].id;
    const r18Id = BUILTIN_CARD_PRESET_PACKS[11].id;

    expect(() =>
      applyCardSchemaActions(empty, [{ op: 'apply_preset', presetId: r18Id }], {
        allowAdult: false,
      }),
    ).toThrow(/CARD_PRESET_ADULT_LOCKED/);

    const afterPreset = applyCardSchemaActions(
      empty,
      [
        { op: 'apply_preset', presetId: xianxiaId },
        cardSchemaActionSchema.parse({
          op: 'add_category',
          category: {
            id: 'ancient_ruin',
            label: '古修士秘境',
            baseType: 'location',
            defaultTier: 'micro',
          },
        }),
        cardSchemaActionSchema.parse({
          op: 'add_field',
          field: {
            key: 'danger_rank',
            label: '凶险评级',
            appliesTo: ['ancient_ruin'],
            control: 'select',
            options: ['低危', '中危', '十死无生'],
            promptTier: 'core',
            lockPolicy: 'core_identity',
            secretScope: 'public',
          },
        }),
      ],
      { now: '2026-11-19T10:00:00Z' },
    );

    expect(afterPreset.appliedPresetIds).toContain(xianxiaId);
    expect(resolveCustomCategoryDef(afterPreset, { customCategory: 'ancient_ruin' })?.label).toBe(
      '古修士秘境',
    );
    expect(
      resolveApplicableCustomFields(afterPreset, {
        type: 'location',
        customCategory: 'ancient_ruin',
      }).some((f) => f.key === 'danger_rank'),
    ).toBe(true);

    const afterUpdateAndRemove = applyCardSchemaActions(afterPreset, [
      { op: 'update_field', key: 'danger_rank', patch: { label: '秘境凶险等级', unit: null } },
      { op: 'remove_category', categoryId: 'ancient_ruin' },
    ]);
    expect(afterUpdateAndRemove.customFields.find((f) => f.key === 'danger_rank')?.label).toBe(
      '秘境凶险等级',
    );
    expect(afterUpdateAndRemove.customCategories.some((c) => c.id === 'ancient_ruin')).toBe(false);
  });

  it('validates card.details against custom controls, ranges, options, and card_ref targets', () => {
    const schema = applyCardSchemaActions(createEmptyCardSchemaSpec(), [
      cardSchemaActionSchema.parse({
        op: 'add_field',
        field: {
          key: 'sanity',
          label: '理智值',
          appliesTo: ['character'],
          control: 'gauge',
          min: 0,
          max: 100,
          unit: '%',
        },
      }),
      cardSchemaActionSchema.parse({
        op: 'add_field',
        field: {
          key: 'bonded_artifact',
          label: '本命法宝',
          appliesTo: ['character'],
          control: 'card_ref',
          targetCardTypes: ['prop'],
        },
      }),
    ]);

    const existingCards = [
      { id: 'c_hero', type: 'character' as const },
      { id: 'p_sword', type: 'prop' as const },
      { id: 'loc_city', type: 'location' as const },
    ];

    const okRes = validateDetailsAgainstCardSchema(
      schema,
      { id: 'c_hero', type: 'character', details: { sanity: 82, bonded_artifact: 'p_sword' } },
      existingCards,
    );
    expect(okRes.valid).toBe(true);

    const badRes = validateDetailsAgainstCardSchema(
      schema,
      { id: 'c_hero', type: 'character', details: { sanity: 150, bonded_artifact: 'loc_city' } },
      existingCards,
    );
    expect(badRes.valid).toBe(false);
    expect(badRes.issues.map((i) => i.code)).toEqual(['OUT_OF_RANGE', 'CARD_REF_TYPE_MISMATCH']);

    const nameMap = new Map([['p_sword', '青竹蜂云剑']]);
    expect(formatCustomFieldValue(schema.customFields[0], 82)).toBe('82/100 %');
    expect(formatCustomFieldValue(schema.customFields[1], 'p_sword', nameMap)).toBe(
      '青竹蜂云剑(p_sword)',
    );
  });
});
