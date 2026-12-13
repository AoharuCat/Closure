import { z } from 'zod';
import { nativeGlobalMaterialScopeSchema } from './nativeGlobalMaterialOwner';

/** An exact local file intent. It grants neither model access nor remote parsing. */
export const nativeCueArtifactIntentSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('native-global-cue-artifact'),
  requestId: z.string().min(1),
  scope: nativeGlobalMaterialScopeSchema,
  sourcePath: z.string().min(1),
  sourceByteHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  materialId: z.string().regex(/^mat-[0-9a-f]{12}$/),
  relativePath: z.string().min(1),
  content: z.string().max(16 * 1024 * 1024),
  contentHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  beforeHash: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .nullable(),
  budget: z.null(),
});
export type NativeCueArtifactIntent = z.infer<typeof nativeCueArtifactIntentSchema>;
export interface NativeCueArtifactReceipt {
  kind: 'global-material-cue-artifact-intent' | 'global-material-cue-artifact-complete';
  requestId: string;
  conversationId: string;
  submissionId: string;
  entryId: string;
}
