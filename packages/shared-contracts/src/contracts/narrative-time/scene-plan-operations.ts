import { z } from 'zod';
import { migrateTimeDocument, rollbackMigration, timeDocumentSchema } from './migration';
import type { MigrationReceipt } from './migration';
import { calendarRefSchema, fail, idSchema, sameCalendar, withinEnvelope } from './value';
import type { Result } from './value';
import {
  documentCollectionLimits,
  documentEnvelope,
  receiptEnvelope,
  wholeWorkCapacity,
} from './limits';
import {
  authorCalendarSchema,
  fromEngineAnchor,
  fromEngineCalendar,
  sceneNarrativeTimeSchema,
  sceneTimeEngineDocument,
  toEngineCalendar,
} from './scene-plan';
import type { SceneNarrativeTime } from './scene-plan';

export const authorCalendarMigrationSchema = z
  .object({
    migrationId: idSchema,
    baseRevision: idSchema,
    nextRevision: idSchema,
    from: calendarRefSchema,
    to: authorCalendarSchema,
    choices: z
      .array(
        z
          .object({
            anchorId: idSchema,
            nextRevision: idSchema,
            mode: z.enum(['keep-old', 'preserve-coordinate', 'preserve-date']),
          })
          .strict(),
      )
      .max(wholeWorkCapacity.choices),
  })
  .strict();
export type AuthorCalendarMigration = z.infer<typeof authorCalendarMigrationSchema>;
export interface AuthorCalendarMigrationReceipt {
  before: SceneNarrativeTime;
  after: SceneNarrativeTime;
  engine: MigrationReceipt;
}
export const authorCalendarRollbackSchema = z
  .object({
    before: sceneNarrativeTimeSchema,
    after: sceneNarrativeTimeSchema,
    engine: z
      .object({
        migrationId: idSchema,
        before: timeDocumentSchema,
        after: timeDocumentSchema,
        choices: authorCalendarMigrationSchema.shape.choices,
      })
      .strict(),
  })
  .strict();

export function previewAuthorCalendarMigration(
  input: unknown,
  requestInput: unknown,
): Result<AuthorCalendarMigrationReceipt> {
  if (
    !withinEnvelope(
      requestInput,
      documentEnvelope.maxNodes,
      documentEnvelope.maxCharacters,
      documentCollectionLimits,
    )
  ) {
    return fail('range', 'Calendar migration exceeds input envelope');
  }
  const parsed = sceneNarrativeTimeSchema.safeParse(input);
  const request = authorCalendarMigrationSchema.safeParse(requestInput);
  if (!parsed.success || !request.success)
    return fail('invalid-input', 'Invalid author calendar migration');
  const before = parsed.data;
  const migrated = migrateTimeDocument(sceneTimeEngineDocument(before), {
    ...request.data,
    to: toEngineCalendar(request.data.to),
  });
  if (!migrated.ok) return migrated;
  const anchors = migrated.value.after.anchors.map(fromEngineAnchor);
  const anchorById = new Map(anchors.map((anchor) => [anchor.anchorId, anchor]));
  const planRefs = (plan: SceneNarrativeTime['plans'][number]) =>
    plan.kind === 'point'
      ? [plan.at]
      : plan.kind === 'relative'
        ? [plan.relative.relativeTo]
        : [plan.start, plan.end];
  // The accepted engine provably retains every before-anchor; this guard keeps a future engine
  // contract drift from crashing the non-null assertion below into an opaque save failure.
  if (before.plans.some((plan) => planRefs(plan).some((ref) => !anchorById.has(ref.anchorId)))) {
    return fail('incomparable', 'Migrated calendar dropped an anchor still referenced by a plan');
  }
  const nextRef = (ref: { anchorId: string; revision: string }) => ({
    ...ref,
    revision: anchorById.get(ref.anchorId)!.revision,
  });
  const plans = before.plans.map((plan) => {
    const next =
      plan.kind === 'point'
        ? { ...plan, at: nextRef(plan.at) }
        : plan.kind === 'relative'
          ? {
              ...plan,
              relative: { ...plan.relative, relativeTo: nextRef(plan.relative.relativeTo) },
            }
          : { ...plan, start: nextRef(plan.start), end: nextRef(plan.end) };
    return JSON.stringify(next) === JSON.stringify(plan)
      ? plan
      : { ...next, revision: request.data.nextRevision };
  });
  const after = sceneNarrativeTimeSchema.safeParse({
    ...before,
    revision: migrated.value.after.revision,
    calendars: migrated.value.after.calendars.map(fromEngineCalendar),
    anchors,
    plans,
  });
  if (!after.success) return fail('conflict', 'Migrated plan is inconsistent; nothing was changed');
  // A changed plan must receive a distinct revision even if the caller reused its label.
  if (
    plans.some(
      (plan, index) =>
        JSON.stringify(plan) !== JSON.stringify(before.plans[index]) &&
        plan.revision === before.plans[index].revision,
    )
  )
    return fail('conflict', 'Migrated plan requires a new revision');
  return {
    ok: true,
    value: { before: structuredClone(before), after: after.data, engine: migrated.value },
  };
}

export function previewAuthorCalendarRollback(
  receiptInput: unknown,
  currentInput: unknown,
): Result<SceneNarrativeTime> {
  if (
    !withinEnvelope(
      receiptInput,
      receiptEnvelope.maxNodes,
      receiptEnvelope.maxCharacters,
      documentCollectionLimits,
    )
  ) {
    return fail('range', 'Calendar rollback exceeds input envelope');
  }
  const receipt = authorCalendarRollbackSchema.safeParse(receiptInput);
  const current = sceneNarrativeTimeSchema.safeParse(currentInput);
  if (!receipt.success || !current.success)
    return fail('invalid-input', 'Invalid calendar rollback');
  if (JSON.stringify(current.data) !== JSON.stringify(receipt.data.after))
    return fail('conflict', 'Author plan rollback content baseline changed');
  const rolled = rollbackMigration(receipt.data.engine, sceneTimeEngineDocument(current.data));
  if (!rolled.ok) return rolled;
  // Canonicalize both sides through the document schema so the JSON comparison below cannot
  // hinge on the engine's internal object key order.
  const canonical = timeDocumentSchema.safeParse(rolled.value);
  const baseline = timeDocumentSchema.safeParse(sceneTimeEngineDocument(receipt.data.before));
  if (!canonical.success || !baseline.success)
    return fail('incomparable', 'Rolled-back engine document is not canonical');
  if (JSON.stringify(canonical.data) !== JSON.stringify(baseline.data)) {
    return fail('conflict', 'Rollback carrier does not match the retained engine baseline');
  }
  return { ok: true, value: structuredClone(receipt.data.before) };
}

/** Generic edits cannot redefine a historical calendar or silently reuse an anchor/plan revision. */
export function validateAuthorTimeReplacement(
  before: SceneNarrativeTime | undefined,
  after: SceneNarrativeTime,
): Result<SceneNarrativeTime> {
  if (!before) return { ok: true, value: after };
  if (before.workId !== after.workId)
    return fail('incomparable', 'Cannot move author plans to another work');
  if (JSON.stringify(before) === JSON.stringify(after)) return { ok: true, value: before };
  if (before.revision === after.revision)
    return fail('conflict', 'Changed author plans need a new carrier revision');
  for (const calendar of before.calendars) {
    const next = after.calendars.find(
      (item) => item.calendarId === calendar.calendarId && item.revision === calendar.revision,
    );
    if (!next || JSON.stringify(calendar) !== JSON.stringify(next))
      return fail('conflict', 'Retain immutable historical calendar versions');
  }
  // Identity maps keep the per-entry lookups below linear at whole-work scale (8192 anchors/
  // plans); duplicate IDs cannot exist past the carrier schema's uniqueness refinements.
  const beforeAnchors = new Map(before.anchors.map((anchor) => [anchor.anchorId, anchor]));
  const beforePlans = new Map(before.plans.map((plan) => [plan.planId, plan]));
  const afterAnchors = new Map(after.anchors.map((anchor) => [anchor.anchorId, anchor]));
  // An existing calendar-backed anchor must not be reinterpreted under another calendar identity or
  // revision (or none) by generic replacement: that transition belongs to migrate-calendar, which
  // forces an explicit per-anchor choice and emits a receipt. First bindings on previously
  // calendar-less anchors, brand-new anchors and unused calendar versions remain ordinary edits.
  for (const previous of before.anchors) {
    const next = afterAnchors.get(previous.anchorId);
    if (!next || !previous.calendar) continue;
    if (!next.calendar || !sameCalendar(next.calendar, previous.calendar)) {
      return fail(
        'conflict',
        'Rebinding a calendar-backed anchor to different rules requires migrate-calendar',
      );
    }
  }
  for (const anchor of after.anchors) {
    const previous = beforeAnchors.get(anchor.anchorId);
    if (
      previous &&
      previous.revision === anchor.revision &&
      JSON.stringify(previous) !== JSON.stringify(anchor)
    ) {
      return fail('conflict', 'Changed anchor needs a new revision');
    }
  }
  for (const plan of after.plans) {
    const previous = beforePlans.get(plan.planId);
    if (
      previous &&
      previous.revision === plan.revision &&
      JSON.stringify(previous) !== JSON.stringify(plan)
    ) {
      return fail('conflict', 'Changed plan needs a new revision');
    }
  }
  return { ok: true, value: after };
}
