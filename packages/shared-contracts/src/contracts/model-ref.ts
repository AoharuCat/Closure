import { z } from 'zod';

/** `{ keyId, modelId }` pointer to a configured key + model. */
export const modelRefSchema = z.object({
  keyId: z.string().min(1),
  modelId: z.string().min(1),
});

export const imageInputSchema = z.object({
  b64Json: z.string().min(1),
  mimeType: z.string().min(1),
});

export const generationPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().min(1) }),
  z.object({ type: z.literal('image'), image: imageInputSchema }),
]);

export const thinkingLevelSchema = z.enum([
  'auto',
  'off',
  'low',
  'medium',
  'high',
  'max',
  'custom',
]);

export const thinkingControlSchema = z
  .object({
    level: thinkingLevelSchema,
    custom: z.string().min(1).optional(),
  })
  .superRefine((control, ctx) => {
    if (control.level === 'custom' && !control.custom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['custom'],
        message: "thinking.custom is required when thinking.level is 'custom'",
      });
    }
  });

export const generateFallbackEntrySchema = z.object({
  ref: modelRefSchema,
  thinking: thinkingControlSchema.optional(),
});
