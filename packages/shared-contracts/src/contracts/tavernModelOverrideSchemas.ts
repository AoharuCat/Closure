import { z } from 'zod';

const nonEmptyIdSchema = z.string().trim().min(1);

export const TAVERN_PRESET_INHERITANCE_MODES = ['inherit', 'none'] as const;
export const tavernPresetInheritanceSchema = z.enum(TAVERN_PRESET_INHERITANCE_MODES);
export type TavernPresetInheritance = z.infer<typeof tavernPresetInheritanceSchema>;

export const tavernModelPresetRuleSchema = z
  .strictObject({
    id: nonEmptyIdSchema,
    keyId: nonEmptyIdSchema.nullable().optional(),
    modelId: nonEmptyIdSchema.nullable().optional(),
    presetId: nonEmptyIdSchema.nullable(),
    enabled: z.boolean().default(true),
    note: z.string().max(240).optional(),
  })
  .refine((rule) => Boolean(rule.keyId || rule.modelId), {
    message: 'At least one of keyId or modelId must be specified.',
  });
export type TavernModelPresetRule = z.infer<typeof tavernModelPresetRuleSchema>;

export const tavernModelOverridesSchema = z
  .array(tavernModelPresetRuleSchema)
  .max(64)
  .default([])
  .refine(
    (rules) => {
      const seen = new Set<string>();
      for (const rule of rules) {
        const sig = `${rule.keyId ?? '*'}::${rule.modelId ?? '*'}`;
        if (seen.has(sig)) return false;
        seen.add(sig);
      }
      return true;
    },
    { message: 'Duplicate (keyId, modelId) rule within modelOverrides.' },
  );
