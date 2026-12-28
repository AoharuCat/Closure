import { z } from 'zod';
import { modelRefSchema } from './model-ref';
import { sourceQualificationSchema } from './source-lifecycle';
import { workbenchOperationSchema } from './workbench';
import { worldPatchAxisSchema } from './world-state';
import type {
  PiNativeOperationUsage,
  PiNativeOperationUsageAttempt,
  PiNativeUsage,
} from './piDialoguePorts';

const id = z.string().min(1).max(8192);
const counter = z.number().finite().nonnegative();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const usage: z.ZodType<PiNativeUsage> = z.strictObject({
  promptTokens: counter.optional(),
  completionTokens: counter.optional(),
  totalTokens: counter.optional(),
  thinkingTokens: counter.optional(),
  cacheReadTokens: counter.optional(),
  cacheWriteTokens: counter.optional(),
});
// Transport shape only. Native accounting and completion remain exclusively
// qualified by the existing original native ports, never by this DTO codec.
const physicalTarget = z.custom<NonNullable<PiNativeOperationUsageAttempt['physicalTarget']>>(
  (value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const target = value as Record<string, unknown>;
    return (
      typeof target.protocol === 'string' &&
      modelRefSchema.safeParse(target.modelRef).success &&
      Number.isSafeInteger(target.fallbackIndex) &&
      Number(target.fallbackIndex) >= 0
    );
  },
);
const attempt: z.ZodType<PiNativeOperationUsageAttempt> = z.strictObject({
  attemptId: id,
  conversationId: id,
  taskId: id,
  phase: id,
  ordinal: counter.int().optional(),
  modelRef: modelRefSchema,
  providerId: id,
  physicalTarget: physicalTarget.optional(),
  status: id,
  usage: usage.optional(),
  tokens: counter.optional(),
  observedTokens: counter.optional(),
  budgetMode: z.literal('cli-observed').optional(),
  cliObservedRetired: z.literal(true).optional(),
  reservedTokens: counter,
  heldTokens: counter,
  violation: z.record(z.string(), z.unknown()).optional(),
});
const callGroup: z.ZodType<PiNativeOperationUsage['byCallKey'][number]> = z.strictObject({
  callKey: id,
  totalTokens: counter,
  calls: counter.int(),
  heldTokens: counter,
  hasUnknown: z.boolean(),
  hasViolation: z.boolean(),
  attempts: z.array(attempt),
});
const accounting: z.ZodType<PiNativeOperationUsage> = z.strictObject({
  operations: z.array(workbenchOperationSchema),
  complete: z.literal(true),
  totalTokens: counter,
  calls: counter.int(),
  estimated: z.boolean(),
  heldTokens: counter,
  hasUnknown: z.boolean(),
  hasViolation: z.boolean(),
  byCallKey: z.array(callGroup),
});
export const sourceUpdateAxisUsageGapSchema = z.enum([
  'native-read-unavailable',
  'native-usage-unavailable',
  'native-usage-owner-mismatch',
  'native-completed-axis-proof-unavailable',
  'native-completed-axis-proof-rejected',
  'native-completed-axis-proof-mismatch',
  'native-facts-changed',
  'operation-not-completed',
  'operation-cancelled',
  'source-not-current',
  'recipe-not-current',
  'recipe-unavailable',
  'axis-usage-not-recorded',
  'axis-usage-unsettled',
  'unattributed-native-calls',
]);
export type SourceUpdateAxisUsageGap = z.infer<typeof sourceUpdateAxisUsageGapSchema>;
export const sourceUpdateAxisAnswerSchema = z.strictObject({
  stepId: id,
  invocationKey: id,
  conversationId: id,
  nativeEntryId: id.regex(/^[1-9][0-9]*$/),
  inputSha256: hash,
  systemSha256: hash,
  outputSha256: hash,
});
export type SourceUpdateAxisAnswer = z.infer<typeof sourceUpdateAxisAnswerSchema>;
export const sourceUpdateAxisUsageRowSchema = z.strictObject({
  stepId: id,
  chapterId: id,
  episodeId: id,
  axis: worldPatchAxisSchema,
  invocationKey: id,
  qualification: z.enum(['current', 'unverified', 'stale', 'cancelled', 'partial', 'missing']),
  accounting: z.enum(['settled', 'unknown', 'not-recorded', 'unavailable']),
  nativeCalls: z.array(callGroup),
  completedAnswer: sourceUpdateAxisAnswerSchema.optional(),
  gaps: z.array(sourceUpdateAxisUsageGapSchema),
});
export type SourceUpdateAxisUsageRow = z.infer<typeof sourceUpdateAxisUsageRowSchema>;
export const sourceUpdateAxisUsageDiagnosticSchema = z.strictObject({
  projection: z.literal('native-axis-usage'),
  operation: workbenchOperationSchema,
  chapterId: id,
  coverage: z.enum(['qualified', 'incomplete', 'no-axis-steps']),
  packetHash: hash.optional(),
  sourceQualifications: z.array(sourceQualificationSchema),
  rows: z.array(sourceUpdateAxisUsageRowSchema).max(5),
  nativeUsage: accounting.optional(),
  unattributedCallKeys: z.array(id),
  gaps: z.array(sourceUpdateAxisUsageGapSchema),
});
export type SourceUpdateAxisUsageDiagnostic = z.infer<typeof sourceUpdateAxisUsageDiagnosticSchema>;
