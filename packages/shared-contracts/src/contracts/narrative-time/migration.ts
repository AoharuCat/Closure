import { z } from 'zod';
import { calendarDefinitionSchema } from './calendar-definition';
import type { CalendarDefinition } from './calendar-definition';
import { compileCalendar } from './calendar';
import type { Calendar } from './calendar';
import {
  calendarRefSchema,
  cloneValue,
  domainSchema,
  fail,
  idSchema,
  sameCalendar,
  sameDomain,
  temporalAnchorSchema,
  withinEnvelope,
} from './value';
import type { AnchorValue, Result, TemporalAnchor } from './value';
import {
  documentCollectionLimits,
  documentEnvelope,
  receiptEnvelope,
  wholeWorkCapacity,
} from './limits';

export const legacyOrdinalSchema = z
  .object({
    sceneId: idSchema,
    storyTime: z.number().int().nonnegative().safe(),
    storyTimeLabel: z.string().max(16000).optional(),
    references: z.array(idSchema).max(256),
  })
  .strict();
export const timeDocumentSchema = z
  .object({
    documentId: idSchema,
    projectId: idSchema,
    revision: idSchema,
    calendars: z.array(calendarDefinitionSchema).max(wholeWorkCapacity.calendars),
    anchors: z.array(temporalAnchorSchema).max(wholeWorkCapacity.anchors),
    legacy: z.array(legacyOrdinalSchema).max(wholeWorkCapacity.legacy),
  })
  .strict();
export type TimeDocument = z.infer<typeof timeDocumentSchema>;
const migrationRequestSchema = z
  .object({
    migrationId: idSchema,
    baseRevision: idSchema,
    nextRevision: idSchema,
    from: calendarRefSchema,
    to: calendarDefinitionSchema,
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
export type MigrationRequest = z.infer<typeof migrationRequestSchema>;
export interface MigrationReceipt {
  migrationId: string;
  before: TimeDocument;
  after: TimeDocument;
  choices: MigrationRequest['choices'];
}

/** Compatibility does not interpret the ordinal or label as a calendar date. */
export function retainLegacyOrdinal(
  input: unknown,
  identity: unknown,
): Result<{ legacy: z.infer<typeof legacyOrdinalSchema>; anchor: TemporalAnchor }> {
  if (!withinEnvelope(input) || !withinEnvelope(identity))
    return fail('range', 'Legacy value exceeds input envelope');
  const legacy = legacyOrdinalSchema.safeParse(input);
  const owner = z
    .object({ anchorId: idSchema, revision: idSchema, domain: domainSchema })
    .strict()
    .safeParse(identity);
  if (!legacy.success || !owner.success)
    return fail('invalid-input', 'Malformed legacy ordinal/identity');
  return {
    ok: true,
    value: {
      legacy: legacy.data,
      anchor: {
        ...owner.data,
        original: {
          text: legacy.data.storyTimeLabel ?? String(legacy.data.storyTime),
          unit: 'story-ordinal',
          precision: 'ordinal',
        },
        value: { kind: 'unknown', reason: 'Legacy story order has no elapsed-time interpretation' },
      },
    },
  };
}

function validDocument(document: TimeDocument): Result<TimeDocument> {
  const calendarKeys = new Set<string>();
  const compiledCalendars = new Map<string, Calendar>();
  const anchorKeys = new Set<string>();
  const key = (ref: { calendarId: string; revision: string }) =>
    JSON.stringify([ref.calendarId, ref.revision]);
  for (const definition of document.calendars) {
    if (definition.domain.projectId !== document.projectId)
      return fail('invalid-input', 'Calendar belongs to another project');
    if (calendarKeys.has(key(definition)))
      return fail('invalid-input', 'Duplicate calendar revision');
    calendarKeys.add(key(definition));
    const compiled = compileCalendar(definition);
    if (!compiled.ok) return compiled;
    compiledCalendars.set(key(definition), compiled.value);
  }
  for (const anchor of document.anchors) {
    if (anchor.domain.projectId !== document.projectId)
      return fail('invalid-input', 'Anchor belongs to another project');
    if (anchorKeys.has(anchor.anchorId)) return fail('invalid-input', 'Duplicate anchor ID');
    anchorKeys.add(anchor.anchorId);
    if (anchor.calendar) {
      const definition = document.calendars.find((item) => sameCalendar(item, anchor.calendar!));
      if (!definition || !sameDomain(definition.domain, anchor.domain))
        return fail('invalid-input', 'Anchor calendar revision/domain missing');
      const calendar = compiledCalendars.get(key(definition))!;
      const ticks =
        anchor.value.kind === 'exact'
          ? [anchor.value.tick]
          : anchor.value.kind === 'approximate'
            ? [anchor.value.lower, anchor.value.upper].filter(
                (tick): tick is string => tick !== undefined,
              )
            : [];
      for (const tick of ticks) {
        const date = calendar.fromTick(tick);
        if (!date.ok) return date;
      }
    }
  }
  return { ok: true, value: document };
}

/** A whole-domain identity proof; labels, weeks and eras do not affect date coordinates. */
function dateRules(definition: CalendarDefinition): string {
  return JSON.stringify({
    cycleYears: definition.cycleYears,
    ticksPerDay: definition.ticksPerDay,
    segments: definition.segments.map((segment) => ({
      segmentId: segment.segmentId,
      days: segment.days,
      occurs: segment.occurs,
      leapDays: segment.leapDays,
    })),
  });
}

export function migrateTimeDocument(
  input: unknown,
  requestInput: unknown,
): Result<MigrationReceipt> {
  if (
    !withinEnvelope(
      input,
      documentEnvelope.maxNodes,
      documentEnvelope.maxCharacters,
      documentCollectionLimits,
    ) ||
    !withinEnvelope(
      requestInput,
      documentEnvelope.maxNodes,
      documentEnvelope.maxCharacters,
      documentCollectionLimits,
    )
  ) {
    return fail('range', 'Migration exceeds aggregate input envelope');
  }
  const parsed = timeDocumentSchema.safeParse(input);
  const request = migrationRequestSchema.safeParse(requestInput);
  if (!parsed.success || !request.success)
    return fail('invalid-input', 'Malformed time document or migration');
  const checked = validDocument(parsed.data);
  if (!checked.ok) return checked;
  const before = checked.value;
  const plan = request.data;
  if (plan.to.domain.projectId !== before.projectId)
    return fail('incomparable', 'Migration cannot move a calendar into another project');
  if (plan.baseRevision !== before.revision || plan.nextRevision === before.revision)
    return fail('conflict', 'Migration requires current baseline and a new document revision');
  const source = before.calendars.find((item) => sameCalendar(item, plan.from));
  if (!source || sameCalendar(source, plan.to))
    return fail(
      'invalid-input',
      'Migration requires retained old rules and a distinct target revision',
    );
  const existingTarget = before.calendars.find((item) => sameCalendar(item, plan.to));
  if (existingTarget && JSON.stringify(existingTarget) !== JSON.stringify(plan.to))
    return fail('conflict', 'Target revision already names different rules');
  const oldCalendar = compileCalendar(source);
  const newCalendar = compileCalendar(plan.to);
  if (!oldCalendar.ok) return oldCalendar;
  if (!newCalendar.ok) return newCalendar;
  const datesUnchanged = dateRules(source) === dateRules(plan.to);
  const affected = before.anchors.filter(
    (anchor) => anchor.calendar && sameCalendar(anchor.calendar, source),
  );
  const choices = new Map(plan.choices.map((choice) => [choice.anchorId, choice]));
  if (
    choices.size !== plan.choices.length ||
    choices.size !== affected.length ||
    affected.some((anchor) => !choices.has(anchor.anchorId))
  )
    return fail('invalid-input', 'Every affected anchor needs exactly one explicit choice');
  const anchors: TemporalAnchor[] = [];
  for (const anchor of before.anchors) {
    const choice = choices.get(anchor.anchorId);
    if (!choice || choice.mode === 'keep-old') {
      if (choice && choice.nextRevision !== anchor.revision)
        return fail('invalid-input', 'Keep-old must retain the original anchor revision');
      anchors.push(cloneValue(anchor));
      continue;
    }
    if (choice.nextRevision === anchor.revision)
      return fail('conflict', 'Migrated anchor requires a new revision');
    if (choice.mode === 'preserve-coordinate' && !sameDomain(anchor.domain, plan.to.domain)) {
      return fail(
        'incomparable',
        'Preserve-coordinate requires identical domain revision; map explicitly otherwise',
      );
    }
    // Validate the migration choice even when an anchor has no known endpoints.
    if (choice.mode === 'preserve-date' && source.ticksPerDay !== plan.to.ticksPerDay) {
      return fail(
        'unsupported',
        'Preserve-date with changed subday units requires an explicit precision migration',
      );
    }
    if (
      choice.mode === 'preserve-date' &&
      !datesUnchanged &&
      anchor.value.kind === 'approximate' &&
      (anchor.value.lower === undefined ||
        anchor.value.upper === undefined ||
        anchor.value.lower !== anchor.value.upper)
    ) {
      return fail(
        'ambiguous',
        'Date-preserving uncertain ranges require a complete interior mapping proof',
      );
    }
    const convert = (tick: string): Result<string> => {
      if (choice.mode === 'preserve-coordinate') {
        const date = newCalendar.value.fromTick(tick);
        return date.ok ? { ok: true, value: tick } : date;
      }
      const date = oldCalendar.value.fromTick(tick);
      if (!date.ok) return date;
      return newCalendar.value.toTick(date.value);
    };
    let value: AnchorValue;
    if (anchor.value.kind === 'unknown') value = cloneValue(anchor.value);
    else if (anchor.value.kind === 'exact') {
      const tick = convert(anchor.value.tick);
      if (!tick.ok) return tick;
      value = { ...anchor.value, tick: tick.value };
    } else {
      const lower = anchor.value.lower === undefined ? undefined : convert(anchor.value.lower);
      const upper = anchor.value.upper === undefined ? undefined : convert(anchor.value.upper);
      if (lower && !lower.ok) return lower;
      if (upper && !upper.ok) return upper;
      value = {
        ...anchor.value,
        ...(lower?.ok ? { lower: lower.value } : {}),
        ...(upper?.ok ? { upper: upper.value } : {}),
      };
    }
    anchors.push({
      ...anchor,
      revision: choice.nextRevision,
      calendar: { calendarId: plan.to.calendarId, revision: plan.to.revision },
      domain: cloneValue(plan.to.domain),
      value,
    });
  }
  const after: TimeDocument = {
    ...before,
    revision: plan.nextRevision,
    anchors,
    calendars: existingTarget
      ? cloneValue(before.calendars)
      : [...cloneValue(before.calendars), cloneValue(plan.to)],
  };
  if (
    !withinEnvelope(
      after,
      documentEnvelope.maxNodes,
      documentEnvelope.maxCharacters,
      documentCollectionLimits,
    )
  ) {
    return fail('range', 'Migrated document exceeds aggregate input envelope');
  }
  const valid = timeDocumentSchema.safeParse(after);
  if (!valid.success) return fail('range', 'Migrated document exceeds bounded document shape');
  const final = validDocument(valid.data);
  return final.ok
    ? {
        ok: true,
        value: {
          migrationId: plan.migrationId,
          before: cloneValue(before),
          after: final.value,
          choices: cloneValue(plan.choices),
        },
      }
    : final;
}

/** Rollback requires the actual current document; an unscoped revision string is insufficient. */
export function rollbackMigration(
  receipt: MigrationReceipt,
  currentInput: unknown,
): Result<TimeDocument> {
  if (
    !withinEnvelope(
      receipt,
      receiptEnvelope.maxNodes,
      receiptEnvelope.maxCharacters,
      documentCollectionLimits,
    )
  ) {
    return fail('range', 'Rollback receipt exceeds aggregate input envelope');
  }
  if (
    !withinEnvelope(
      currentInput,
      documentEnvelope.maxNodes,
      documentEnvelope.maxCharacters,
      documentCollectionLimits,
    )
  ) {
    return fail('range', 'Current rollback document exceeds aggregate input envelope');
  }
  const snapshot = z
    .object({
      migrationId: idSchema,
      before: timeDocumentSchema,
      after: timeDocumentSchema,
      choices: migrationRequestSchema.shape.choices,
    })
    .strict()
    .safeParse(receipt);
  const current = timeDocumentSchema.safeParse(currentInput);
  if (!snapshot.success || !current.success)
    return fail(
      'invalid-input',
      'Rollback requires a retained receipt and an actual current document',
    );
  const { before, after } = snapshot.data;
  if (
    before.projectId !== after.projectId ||
    before.documentId !== after.documentId ||
    before.revision === after.revision
  ) {
    return fail(
      'invalid-input',
      'Incoherent migration receipt document/project/revision identities',
    );
  }
  if (
    !withinEnvelope(
      before,
      documentEnvelope.maxNodes,
      documentEnvelope.maxCharacters,
      documentCollectionLimits,
    ) ||
    !withinEnvelope(
      after,
      documentEnvelope.maxNodes,
      documentEnvelope.maxCharacters,
      documentCollectionLimits,
    )
  ) {
    return fail('range', 'Retained document exceeds aggregate input envelope');
  }
  for (const document of [before, after, current.data]) {
    const valid = validDocument(document);
    if (!valid.ok) return valid;
  }
  if (
    current.data.projectId !== after.projectId ||
    current.data.documentId !== after.documentId ||
    current.data.revision !== after.revision ||
    JSON.stringify(current.data) !== JSON.stringify(after)
  ) {
    return fail('conflict', 'Rollback document identity, revision or content baseline has changed');
  }
  return { ok: true, value: cloneValue(before) };
}

export function calendarVersions(document: TimeDocument, calendarId: string): CalendarDefinition[] {
  return document.calendars
    .filter((calendar) => calendar.calendarId === calendarId)
    .map(cloneValue);
}
