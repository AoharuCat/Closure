import { z } from 'zod';
import { sourceProjectIdentitySchema } from './source-lifecycle';

const path = z.string().min(1).max(4096);
const id = z.string().min(1).max(256);
const oid = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative().safe();

/** Existing genuine main-frame author endpoint. No renderer grant, backup,
 * source after-state, native owner or generated action id is accepted. */
export const gitRestoreInputSchema = z.strictObject({
  projectPath: path,
  targetOid: oid,
  actionId: z.string().trim().min(1).max(128),
  message: z.string().max(2000).optional(),
});
export type GitRestoreInput = z.infer<typeof gitRestoreInputSchema>;
export const gitRestorePhaseSchema = z.enum([
  'request',
  'admission',
  'drain',
  'native-original',
  'protective-git',
  'sqlite-backup',
  'raw-backup',
  'prepared',
  'checkout',
  'commit',
  'invalidation',
  'reconcile',
  'complete',
]);
export type GitRestorePhase = z.infer<typeof gitRestorePhaseSchema>;
export const gitRestoreErrorCodeSchema = z.enum([
  'invalid-request',
  'authorization',
  'assembly-unavailable',
  'restore-busy',
  'identity-changed',
  'source-changed',
  'unsupported-footprint',
  'unquiesced',
  'native-original-failed',
  'protective-git-failed',
  'sqlite-backup-failed',
  'raw-backup-failed',
  'protection-unverified',
  'checkout-failed',
  'commit-failed',
  'invalidation-failed',
  'reconcile-failed',
  'checkpoint-failed',
  'pending-restore',
  'action-conflict',
  'unexpected',
]);
export type GitRestoreErrorCode = z.infer<typeof gitRestoreErrorCodeSchema>;
export const gitRestoreNativeLocatorSchema = z.strictObject({
  projectPath: path,
  conversationId: id,
  requestId: id,
  entryId: id,
  bindingSha256: hash,
});
export type GitRestoreNativeLocator = z.infer<typeof gitRestoreNativeLocatorSchema>;
export const gitRestoreProtectionRefSchema = z.strictObject({
  manifestPath: path,
  manifestSha256: hash,
  preOid: oid,
});
export type GitRestoreProtectionRef = z.infer<typeof gitRestoreProtectionRefSchema>;
const aftermath = z.strictObject({
  state: z.enum(['not-started', 'completed', 'failed']),
  errorCode: gitRestoreErrorCodeSchema.optional(),
});
/** effect describes the actual working-tree restore, not an assertion that
 * cancellation, a protective Git node or native evidence caused no other I/O.
 * A lost/partial result never authorizes replaying checkout. */
export const gitRestoreResultSchema = z
  .strictObject({
    version: z.literal(1),
    state: z.enum([
      'refused-before-checkout',
      'protection-failed',
      'restored',
      'partial-or-unknown',
    ]),
    phase: gitRestorePhaseSchema,
    effect: z.enum(['none', 'confirmed', 'possible']),
    projectPath: path.nullable(),
    actionId: z.string().min(1).max(128).nullable(),
    selectedOid: oid.nullable(),
    work: sourceProjectIdentitySchema.nullable(),
    preOid: oid.optional(),
    resultOid: oid.optional(),
    native: gitRestoreNativeLocatorSchema.optional(),
    protection: gitRestoreProtectionRefSchema.optional(),
    invalidation: aftermath.extend({ owners: count.optional(), drafts: count.optional() }),
    reconcile: aftermath.extend({
      totalFailures: count.optional(),
      failures: z.array(z.string().max(256)).max(64).optional(),
    }),
    derivedReconcileWarning: z.string().max(512).optional(),
    error: z
      .strictObject({ code: gitRestoreErrorCodeSchema, detail: z.string().max(512) })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.state === 'restored' &&
      (value.phase !== 'complete' ||
        value.effect !== 'confirmed' ||
        !value.work ||
        !value.native ||
        !value.protection ||
        !value.preOid ||
        !value.resultOid ||
        value.invalidation.state !== 'completed' ||
        value.reconcile.state !== 'completed' ||
        value.error)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'restored requires actual protection, native origin and complete aftermath',
      });
    }
    if (
      (value.state === 'refused-before-checkout' || value.state === 'protection-failed') &&
      value.effect !== 'none'
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'pre-checkout refusal cannot claim restored file effects',
      });
    }
    if (value.state === 'partial-or-unknown' && value.effect === 'none')
      ctx.addIssue({
        code: 'custom',
        message: 'possible checkout cannot become a zero-effect refusal',
      });
    if (value.protection && value.protection.preOid !== value.preOid)
      ctx.addIssue({ code: 'custom', message: 'protective OID correlation mismatch' });
    if (value.native && value.native.projectPath !== value.projectPath)
      ctx.addIssue({ code: 'custom', message: 'native project mismatch' });
    if ((value.reconcile.totalFailures ?? 0) < (value.reconcile.failures?.length ?? 0))
      ctx.addIssue({ code: 'custom', message: 'failure count cannot hide listed failures' });
  });
export type GitRestoreResult = z.infer<typeof gitRestoreResultSchema>;
