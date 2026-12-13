import { z } from 'zod';
import {
  nativeReadContextSchema,
  readContextHSchema,
  readContextTSchema,
  readContextPovSchema,
} from './read-context';

/** Public outcome of a completed read, never a grant or a source-navigation ref.
 * Counts describe delivered qualified evidence, not settings or model prose. */
export const narrativeReadUsageSchema = z
  .object({
    version: z.literal(1),
    kind: z.enum(['story', 'world', 'cognition', 'promise', 'relations']),
    status: z.enum(['available', 'partial', 'unavailable']),
    scope: z
      .object({
        workId: nativeReadContextSchema.shape.workId,
        contextSha256: nativeReadContextSchema.shape.contextSha256,
        h: readContextHSchema,
        t: readContextTSchema,
        pov: readContextPovSchema,
      })
      .strict()
      .optional(),
    /** Selection alone does not establish actual-time qualification. Legacy or
     * unknown T is always unverified, including successful author-plan reads. */
    actualTime: z.enum(['qualified', 'partial', 'unverified']),
    sdk: z
      .discriminatedUnion('state', [
        z
          .object({
            state: z.literal('ready'),
            candidates: z
              .object({
                multipath: z.number().int().nonnegative(),
                neighbors: z.number().int().nonnegative(),
              })
              .strict(),
            /** Distinct delivered hits also present in qualified SDK candidates.
             * Zero means no SDK evidence was delivered, even when state is ready. */
            deliveredHitCount: z.number().int().nonnegative(),
          })
          .strict(),
        z.object({ state: z.literal('disabled') }).strict(),
        z
          .object({ state: z.enum(['index-required', 'unavailable']), reason: z.string().min(1) })
          .strict(),
      ])
      .optional(),
    sourceCount: z.number().int().nonnegative().optional(),
    assertionCount: z.number().int().nonnegative().optional(),
    gaps: z.array(z.string().min(1)),
  })
  .strict();
export type NarrativeReadUsage = z.infer<typeof narrativeReadUsageSchema>;

/** Additive field on the existing public tool-result metadata. */
export interface NarrativeReadUsageMetadata {
  narrativeReadUsage: NarrativeReadUsage;
}
