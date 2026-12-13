import { z } from 'zod';
import {
  canonicalSourceRefJson,
  derivedQualificationSchema,
  sameSourceIdentity,
  sameWorkIdentity,
  sourceProjectIdentitySchema,
  sourceQualificationSchema,
  sourceRecoveryInventorySchema,
  sourceRefSchema,
} from './source-lifecycle';

/** Read-only A/B detail transport. These observations never grant an update. */
const boundedRefSchema = sourceRefSchema.refine(
  (ref) => canonicalSourceRefJson(ref).length <= 4096,
  'Source reference exceeds the detail transport limit',
);

export const sourceDetailsInputSchema = z
  .strictObject({
    projectPath: z.string().min(1).max(32768),
    refs: z.array(boundedRefSchema).min(1).max(32),
  })
  .superRefine((input, ctx) => {
    input.refs.forEach((ref, index) => {
      if (ref.work.namespace !== 'project') {
        ctx.addIssue({
          code: 'custom',
          path: ['refs', index, 'work'],
          message: 'Project details require a project source',
        });
      }
    });
  });
export type SourceDetailsInput = z.infer<typeof sourceDetailsInputSchema>;

export const sourceDetailsItemSchema = z
  .strictObject({
    expected: sourceRefSchema,
    qualification: sourceQualificationSchema,
    derived: derivedQualificationSchema.optional(),
  })
  .superRefine((item, ctx) => {
    if (
      !item.qualification.expected ||
      canonicalSourceRefJson(item.expected) !== canonicalSourceRefJson(item.qualification.expected)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['qualification', 'expected'],
        message: 'Qualification must describe the exact requested reference',
      });
    }
    if (
      item.qualification.observed &&
      !sameSourceIdentity(item.expected, item.qualification.observed)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['qualification', 'observed'],
        message: 'Observed source identity differs',
      });
    }
    if (item.derived && !sameSourceIdentity(item.expected, item.derived.product)) {
      ctx.addIssue({
        code: 'custom',
        path: ['derived', 'product'],
        message: 'Derived projection belongs to another source',
      });
    }
  });

export const sourceDetailsResultSchema = z
  .strictObject({
    projectPath: z.string().min(1),
    work: sourceProjectIdentitySchema,
    checkedAtMs: z.number().int().nonnegative(),
    items: z.array(sourceDetailsItemSchema).min(1).max(32),
  })
  .superRefine((result, ctx) => {
    result.items.forEach((item, index) => {
      if (!sameWorkIdentity(result.work, item.expected.work)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'expected', 'work'],
          message: 'Source belongs to another work',
        });
      }
    });
  });
export type SourceDetailsResult = z.infer<typeof sourceDetailsResultSchema>;

export const sourceRecoveryInputSchema = z.strictObject({
  projectPath: z.string().min(1).max(32768),
});
export const sourceRecoveryResultSchema = sourceRecoveryInventorySchema.refine(
  (value) => value.work.namespace === 'project',
  'Project recovery inventory requires a project identity',
);

export interface SourceLifecycleDesktopApi {
  readDetails(input: SourceDetailsInput): Promise<SourceDetailsResult>;
  readRecovery(
    input: z.infer<typeof sourceRecoveryInputSchema>,
  ): Promise<z.infer<typeof sourceRecoveryResultSchema>>;
}
