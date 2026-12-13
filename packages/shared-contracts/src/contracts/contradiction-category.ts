import { z } from 'zod';

export const contradictionCategorySchema = z.enum([
  'fact_error',
  'dramatic_tension',
  'subjective_cognition',
  'poetic_ambiguity',
]);
export type ContradictionCategory = z.infer<typeof contradictionCategorySchema>;
