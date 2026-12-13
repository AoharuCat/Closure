import { z } from 'zod';

export const DEFAULT_DEEP_INQUIRY_MAX_DEPTH = 5;
export const MIN_DEEP_INQUIRY_MAX_DEPTH = 1;
export const MAX_DEEP_INQUIRY_MAX_DEPTH = 12;

export const DEFAULT_DEEP_INQUIRY_MAX_NODES = 60;
export const MIN_DEEP_INQUIRY_MAX_NODES = 1;
export const MAX_DEEP_INQUIRY_MAX_NODES = 500;

export const DEFAULT_DEEP_INQUIRY_CARDS_PER_NODE = 4;
export const MIN_DEEP_INQUIRY_CARDS_PER_NODE = 1;
export const MAX_DEEP_INQUIRY_CARDS_PER_NODE = 12;

export const DEFAULT_DEEP_INQUIRY_MAX_FOLLOWUPS = 3;
export const MIN_DEEP_INQUIRY_MAX_FOLLOWUPS = 0;
export const MAX_DEEP_INQUIRY_MAX_FOLLOWUPS = 8;

export const DEFAULT_DEEP_INQUIRY_MAX_REVISIONS = 3;
export const MIN_DEEP_INQUIRY_MAX_REVISIONS = 0;
export const MAX_DEEP_INQUIRY_MAX_REVISIONS = 8;

export const DEFAULT_DEEP_INQUIRY_PARALLEL_NODES = 2;
export const MIN_DEEP_INQUIRY_PARALLEL_NODES = 1;
export const MAX_DEEP_INQUIRY_PARALLEL_NODES = 6;

export const DEFAULT_DEEP_INQUIRY_SISTER_PARALLEL = 3;
export const MIN_DEEP_INQUIRY_SISTER_PARALLEL = 1;
export const MAX_DEEP_INQUIRY_SISTER_PARALLEL = 8;

export const deepInquiryExecutionModeSchema = z.enum([
  'autonomous',
  'guided_per_level',
  'step_approval',
]);
export type DeepInquiryExecutionMode = z.infer<typeof deepInquiryExecutionModeSchema>;

export const deepInquiryRuntimeLimitsSchema = z.object({
  maxDepth: z.number().int().min(MIN_DEEP_INQUIRY_MAX_DEPTH).max(MAX_DEEP_INQUIRY_MAX_DEPTH),
  maxNodes: z.number().int().min(MIN_DEEP_INQUIRY_MAX_NODES).max(MAX_DEEP_INQUIRY_MAX_NODES),
  cardsPerNode: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_CARDS_PER_NODE)
    .max(MAX_DEEP_INQUIRY_CARDS_PER_NODE),
  maxFollowups: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_FOLLOWUPS)
    .max(MAX_DEEP_INQUIRY_MAX_FOLLOWUPS),
  maxRevisions: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_REVISIONS)
    .max(MAX_DEEP_INQUIRY_MAX_REVISIONS),
  parallelNodes: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_PARALLEL_NODES)
    .max(MAX_DEEP_INQUIRY_PARALLEL_NODES),
  sisterParallel: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_SISTER_PARALLEL)
    .max(MAX_DEEP_INQUIRY_SISTER_PARALLEL),
  executionMode: deepInquiryExecutionModeSchema,
});
export type DeepInquiryRuntimeLimits = z.infer<typeof deepInquiryRuntimeLimitsSchema>;

export const runtimeLimitsPatchSchema = z.object({
  maxDepth: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_DEPTH)
    .max(MAX_DEEP_INQUIRY_MAX_DEPTH)
    .optional(),
  maxNodes: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_NODES)
    .max(MAX_DEEP_INQUIRY_MAX_NODES)
    .optional(),
  cardsPerNode: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_CARDS_PER_NODE)
    .max(MAX_DEEP_INQUIRY_CARDS_PER_NODE)
    .optional(),
  maxFollowups: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_FOLLOWUPS)
    .max(MAX_DEEP_INQUIRY_MAX_FOLLOWUPS)
    .optional(),
  maxRevisions: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_REVISIONS)
    .max(MAX_DEEP_INQUIRY_MAX_REVISIONS)
    .optional(),
  parallelNodes: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_PARALLEL_NODES)
    .max(MAX_DEEP_INQUIRY_PARALLEL_NODES)
    .optional(),
  sisterParallel: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_SISTER_PARALLEL)
    .max(MAX_DEEP_INQUIRY_SISTER_PARALLEL)
    .optional(),
  executionMode: deepInquiryExecutionModeSchema.optional(),
});
export type RuntimeLimitsPatch = z.infer<typeof runtimeLimitsPatchSchema>;

function clampIntLimit(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function resolveDeepInquiryRuntimeLimits(
  input?: Partial<DeepInquiryRuntimeLimits> & { readonly depth?: number },
  base?: DeepInquiryRuntimeLimits,
): DeepInquiryRuntimeLimits {
  const b = base ?? {
    maxDepth: DEFAULT_DEEP_INQUIRY_MAX_DEPTH,
    maxNodes: DEFAULT_DEEP_INQUIRY_MAX_NODES,
    cardsPerNode: DEFAULT_DEEP_INQUIRY_CARDS_PER_NODE,
    maxFollowups: DEFAULT_DEEP_INQUIRY_MAX_FOLLOWUPS,
    maxRevisions: DEFAULT_DEEP_INQUIRY_MAX_REVISIONS,
    parallelNodes: DEFAULT_DEEP_INQUIRY_PARALLEL_NODES,
    sisterParallel: DEFAULT_DEEP_INQUIRY_SISTER_PARALLEL,
    executionMode: 'guided_per_level' as DeepInquiryExecutionMode,
  };
  const requestedDepth = input?.maxDepth ?? input?.depth;
  return {
    maxDepth: clampIntLimit(
      requestedDepth,
      b.maxDepth,
      MIN_DEEP_INQUIRY_MAX_DEPTH,
      MAX_DEEP_INQUIRY_MAX_DEPTH,
    ),
    maxNodes: clampIntLimit(
      input?.maxNodes,
      b.maxNodes,
      MIN_DEEP_INQUIRY_MAX_NODES,
      MAX_DEEP_INQUIRY_MAX_NODES,
    ),
    cardsPerNode: clampIntLimit(
      input?.cardsPerNode,
      b.cardsPerNode,
      MIN_DEEP_INQUIRY_CARDS_PER_NODE,
      MAX_DEEP_INQUIRY_CARDS_PER_NODE,
    ),
    maxFollowups: clampIntLimit(
      input?.maxFollowups,
      b.maxFollowups,
      MIN_DEEP_INQUIRY_MAX_FOLLOWUPS,
      MAX_DEEP_INQUIRY_MAX_FOLLOWUPS,
    ),
    maxRevisions: clampIntLimit(
      input?.maxRevisions,
      b.maxRevisions,
      MIN_DEEP_INQUIRY_MAX_REVISIONS,
      MAX_DEEP_INQUIRY_MAX_REVISIONS,
    ),
    parallelNodes: clampIntLimit(
      input?.parallelNodes,
      b.parallelNodes,
      MIN_DEEP_INQUIRY_PARALLEL_NODES,
      MAX_DEEP_INQUIRY_PARALLEL_NODES,
    ),
    sisterParallel: clampIntLimit(
      input?.sisterParallel,
      b.sisterParallel,
      MIN_DEEP_INQUIRY_SISTER_PARALLEL,
      MAX_DEEP_INQUIRY_SISTER_PARALLEL,
    ),
    executionMode: input?.executionMode ?? b.executionMode,
  };
}

export const deepInquiryShadowSlotUsageSchema = z.object({
  activeCount: z.number().int().min(0),
  maxConcurrent: z.number().int().min(1),
  activeRunIds: z.array(z.string()),
});
export type DeepInquiryShadowSlotUsage = z.infer<typeof deepInquiryShadowSlotUsageSchema>;
