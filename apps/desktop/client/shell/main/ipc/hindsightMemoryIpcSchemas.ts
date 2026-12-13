import { z } from 'zod';
import {
  hindsightDomainSchema,
  hindsightMemoryStatusSchema,
  hindsightMentalModelKeySchema,
  hindsightRatingScopeSchema,
  hindsightScopeSchema,
} from '@closure/shared-contracts';

export const listInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  chapterId: z.string().trim().min(1).nullable().optional(),
  domain: hindsightDomainSchema.optional(),
  status: z.union([hindsightMemoryStatusSchema, z.literal('all')]).optional(),
  includeGlobal: z.boolean().optional(),
});

export const retainInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  content: z.string().trim().min(1).max(2000),
  positiveReplacement: z.string().trim().min(1).max(500).nullable().optional(),
  domain: hindsightDomainSchema.default('prose_style'),
  scope: hindsightScopeSchema.default('project'),
  ratingScope: hindsightRatingScopeSchema.optional(),
  chapterId: z.string().trim().min(1).nullable().optional(),
  entityRefs: z.array(z.string().trim().min(1)).max(16).optional(),
  canonicalKey: z.string().trim().min(1).max(160).optional(),
  locked: z.boolean().optional(),
  asDirective: z.boolean().optional(),
  allowOverwriteLocked: z.boolean().optional(),
});

export const retractInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  unitId: z.string().trim().min(1).optional(),
  directiveId: z.string().trim().min(1).optional(),
  reason: z.string().trim().max(500).optional(),
  recordAntiRelearnTombstone: z.boolean().optional(),
  restoreSupersededId: z.string().trim().min(1).optional(),
});

export const promoteScopeInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  unitId: z.string().trim().min(1),
  targetScope: hindsightScopeSchema,
  chapterId: z.string().trim().min(1).nullable().optional(),
});

export const toggleLockInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  unitId: z.string().trim().min(1).optional(),
  directiveId: z.string().trim().min(1).optional(),
  locked: z.boolean(),
});

export const restoreSupersededInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  unitId: z.string().trim().min(1),
  allowOverwriteLocked: z.boolean().optional(),
});

export const reflectNowInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  modelKeys: z.array(hindsightMentalModelKeySchema).optional(),
  forceRebuild: z.boolean().optional(),
  includeGlobal: z.boolean().optional(),
});

export const effectiveBlockInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  query: z.string().max(1000).optional(),
  chapterId: z.string().trim().min(1).nullable().optional(),
  presentEntityIds: z.array(z.string().trim().min(1)).max(24).optional(),
  domains: z.array(hindsightDomainSchema).optional(),
  maxChars: z.number().int().min(200).max(20_000).optional(),
  includeGlobal: z.boolean().optional(),
});
