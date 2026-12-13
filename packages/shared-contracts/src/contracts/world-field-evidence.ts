import { z } from 'zod';
import { sourceRefSchema } from './source-lifecycle';
import {
  worldGenerationBasisSchema,
  reducerWorldIssueSchema,
  worldPatchSchema,
} from './world-state';

/** Existing published generation and versioned source witnesses, never a new authority. */
export const worldFieldGenerationWitnessSchema = z.strictObject({
  episodeId: z.string().min(1).max(200),
  generation: z.number().int().positive(),
  sourceRef: sourceRefSchema.refine(
    (ref) =>
      ref.domain === 'world-generation' &&
      ref.work.namespace === 'project' &&
      ref.revision !== undefined &&
      ref.clock !== undefined,
  ),
  basis: worldGenerationBasisSchema,
});
export type WorldFieldGenerationWitness = z.infer<typeof worldFieldGenerationWitnessSchema>;

export const worldFieldClaimSchema = z
  .strictObject({
    patch: worldPatchSchema
      .omit({ summary: true })
      .extend({ path: worldPatchSchema.shape.path.or(z.literal('')) })
      .strict()
      .refine((patch) => patch.source === 'derived'),
    generationWitness: worldFieldGenerationWitnessSchema,
    outcome: z.enum(['applied', 'removed', 'unresolved']),
    relation: z.enum(['initial', 'temporal-successor', 'same-time-candidate']),
    issues: z.array(reducerWorldIssueSchema.strict()).max(1),
    derivation: z
      .discriminatedUnion('kind', [
        z
          .strictObject({
            kind: z.literal('increment'),
            baseValue: z.number().finite(),
            delta: z.number().finite(),
            resultValue: z.number().finite(),
            basePatchId: worldPatchSchema.shape.id,
          })
          .refine(
            (value) =>
              Number.isFinite(value.baseValue + value.delta) &&
              value.baseValue + value.delta === value.resultValue,
            { message: 'increment derivation must match exact finite arithmetic' },
          ),
        z.strictObject({
          kind: z.literal('absolute-reset'),
          previousPatchId: worldPatchSchema.shape.id.optional(),
          numericValue: z.number().finite().optional(),
        }),
      ])
      .optional(),
    semanticVerification: z.literal('unverified'),
  })
  .superRefine((claim, ctx) => {
    const derivation = claim.derivation;
    if (!derivation) return;
    const invalid = (message: string) =>
      ctx.addIssue({ code: 'custom', path: ['derivation'], message });
    if (claim.outcome !== 'applied' || claim.issues.length)
      invalid('derivation requires an applied effect without reducer issues');
    if (derivation.kind === 'increment') {
      if (
        claim.patch.op !== 'increment' ||
        typeof claim.patch.value !== 'number' ||
        !Number.isFinite(claim.patch.value) ||
        claim.patch.value !== derivation.delta
      )
        invalid('increment derivation must match the numeric increment patch');
      if (derivation.basePatchId === claim.patch.id)
        invalid('increment base cannot reference the current patch');
    } else {
      if (claim.patch.op !== 'replace') invalid('absolute derivation requires a replacement patch');
      if (derivation.previousPatchId === claim.patch.id)
        invalid('absolute prior cannot reference the current patch');
      // A root replacement contains several fields; this claim has no field key with
      // which to compare its scalar projection. Keep the original root payload intact.
      if (
        claim.patch.path !== '' &&
        derivation.numericValue !== undefined &&
        claim.patch.value !== derivation.numericValue
      )
        invalid('absolute numeric value must match the replacement patch');
    }
  });
export type WorldFieldClaim = z.infer<typeof worldFieldClaimSchema>;

export const worldFieldEvidenceSchema = z.strictObject({
  field: z.string().min(1).max(1024),
  status: z.enum(['supported', 'absent', 'unknown']),
  reasons: z.array(z.string().min(1).max(200)).max(16),
  /** Ordered producer claims; differing values are not automatically contradictions. */
  claims: z.array(worldFieldClaimSchema).max(512),
});
export type WorldFieldEvidence = z.infer<typeof worldFieldEvidenceSchema>;

/** Array bounds supplement the consumer's whole-wire budget for existing arbitrary JSON values. */
export const worldFieldEvidenceProjectionSchema = z.strictObject({
  version: z.literal(1),
  fields: z.array(worldFieldEvidenceSchema).max(1024),
  counterevidenceStatus: z.literal('not-evaluated'),
  semanticVerification: z.literal('unverified'),
  truncated: z.boolean(),
});
export type WorldFieldEvidenceProjection = z.infer<typeof worldFieldEvidenceProjectionSchema>;
