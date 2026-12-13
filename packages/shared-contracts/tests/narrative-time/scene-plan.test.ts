import { describe, expect, it } from 'vitest';
import { sceneGraphSchema } from '../../src/contracts/creative-fields';
import {
  applySceneGraphActions,
  canonDiff,
  expandForkBranch,
  selectScenesForEpisode,
  scenesByAssetRef,
  scenesByLine,
} from '../../src/contracts/scene-graph-analytics';
import {
  sceneNarrativeTimeSchema,
  sceneTimeEngineDocument,
} from '../../src/contracts/narrative-time/scene-plan';
import {
  previewAuthorCalendarMigration,
  previewAuthorCalendarRollback,
  validateAuthorTimeReplacement,
} from '../../src/contracts/narrative-time/scene-plan-operations';
import { scenePlanChangeRequestSchema } from '../../src/contracts/narrative-time/scene-plan-contract';
import { wholeWorkCapacity } from '../../src/contracts/narrative-time/limits';
import { ok } from './fixtures';
import { authorCarrier, authorGraph, scaledCarrier } from './author-fixtures';

describe('author time scene graph carrier', () => {
  it('keeps old fields absent and rejects dangling plan IDs without interpreting labels', () => {
    const graph = authorGraph();
    delete graph.narrativeTime;
    delete graph.nodes[1].timePlanRef;
    const parsed = sceneGraphSchema.parse(graph);
    expect(parsed).not.toHaveProperty('narrativeTime');
    expect(parsed.nodes[1]).not.toHaveProperty('timePlanRef');
    expect(parsed.nodes[1].storyTime).toBe(9);
    graph.nodes[1].timePlanRef = { planId: 'missing' };
    expect(sceneGraphSchema.safeParse(graph).success).toBe(false);
  });
  it('preserves plan identity through cross-chapter reorder and fork without mutable aliases', () => {
    const graph = authorGraph();
    const actions = expandForkBranch(graph, {
      op: 'fork_branch',
      fork_from_scene_id: 'fork',
      branch_line_id: 'alternative',
    });
    const branch = applySceneGraphActions(graph, actions);
    const copied = branch.nodes.find((node) => node.origin_ref === 'scene')!;
    expect(copied.timePlanRef).toEqual({ planId: 'point' });
    expect(copied.timePlanRef).not.toBe(graph.nodes[1].timePlanRef);
    const moved = applySceneGraphActions(branch, [
      { op: 'update_scene', scene: { id: copied.id, presentationOrder: { chapter: 1, pos: 0 } } },
    ]);
    expect(moved.nodes.find((node) => node.id === copied.id)).toMatchObject({
      storyTime: 9,
      timePlanRef: { planId: 'point' },
    });
    moved.narrativeTime!.plans[0].original.text = '改写计划';
    expect(branch.narrativeTime!.plans[0].original.text).toBe('第三天夜晚');
    copied.timePlanRef!.planId = 'interval';
    expect(graph.nodes[1].timePlanRef!.planId).toBe('point');
    expect(canonDiff(branch, 'alternative').changed).toHaveLength(1);
  });
  it('keeps all three digest selectors structure-only by default; plans only on trusted-library opt-in', () => {
    const graph = authorGraph();
    // Default read (no options): structure-only — root 2026-10-23 plan gate. Every current
    // model-visible caller JSON-stringifies this output straight into prompt context with no
    // host author-plan qualification, so the carrier fields must not appear at all.
    const defaults = [
      selectScenesForEpisode(graph, 'episode'),
      scenesByAssetRef(graph, 'hero'),
      scenesByLine(graph, 'main').filter((node) => node.id === 'scene'),
    ];
    for (const digests of defaults) {
      expect(digests[0]).not.toHaveProperty('timePlanRef');
      expect(digests[0]).not.toHaveProperty('authorTimePlan');
      expect(JSON.stringify(digests)).not.toContain('timePlanRef');
      expect(JSON.stringify(digests)).not.toContain('authorTimePlan');
    }
    // Legacy structural fields stay, and the persisted carrier is untouched by the reads.
    expect(defaults[0][0]).toMatchObject({
      id: 'scene',
      storyTime: 9,
      storyTimeLabel: '第三天夜晚',
    });
    expect(graph.nodes[1].timePlanRef).toEqual({ planId: 'point' });
    expect(graph.narrativeTime!.plans[0].original.text).toBe('第三天夜晚');
    // Trusted-library opt-in (default false; not a model tool flag, confers no authority —
    // the caller must already hold the host author-plan qualification): the same selectors
    // expose the resolved plan, detached from the persisted carrier.
    const optedIn = [
      selectScenesForEpisode(graph, 'episode', { includeAuthorTimePlan: true }),
      scenesByAssetRef(graph, 'hero', { includeAuthorTimePlan: true }),
      scenesByLine(graph, 'main', { includeAuthorTimePlan: true }).filter(
        (node) => node.id === 'scene',
      ),
    ];
    for (const digests of optedIn) {
      expect(digests[0].timePlanRef).toEqual({ planId: 'point' });
      expect(digests[0].authorTimePlan?.plan.original.text).toBe('第三天夜晚');
      // CR-51: mutate BOTH projected plan fields — the detached copies must never
      // corrupt the persisted carrier (authorTimePlan via structuredClone, timePlanRef
      // via one-level spread of the schema-flat {planId} ref).
      digests[0].authorTimePlan!.plan.original.text = 'detached';
      digests[0].timePlanRef!.planId = 'detached';
      expect(graph.nodes[1].timePlanRef).toEqual({ planId: 'point' });
      expect(graph.narrativeTime!.plans[0].original.text).toBe('第三天夜晚');
    }
  });
  it('adapts portable work identities and rolls back from the actual carrier content', () => {
    const before = authorCarrier();
    const target = structuredClone(before.calendars[0]);
    target.revision = '2';
    const migration = {
      migrationId: 'migration',
      baseRevision: before.revision,
      nextRevision: 'plans-2',
      from: { calendarId: target.calendarId, revision: '1' },
      to: target,
      choices: before.anchors.map((item) => ({
        anchorId: item.anchorId,
        nextRevision: '2',
        mode: 'preserve-coordinate' as const,
      })),
    };
    const receipt = ok(previewAuthorCalendarMigration(before, migration));
    expect(receipt.after.calendars).toHaveLength(2);
    expect(receipt.after.plans[0]).toMatchObject({ at: { revision: '2' } });
    expect(ok(previewAuthorCalendarRollback(receipt, receipt.after))).toEqual(before);
    const drifted = structuredClone(receipt.after);
    drifted.plans[0].original.text = 'same revision, different wording';
    expect(previewAuthorCalendarRollback(receipt, drifted)).toMatchObject({
      ok: false,
      code: 'conflict',
    });
    expect(JSON.stringify(receipt.after)).not.toContain('projectId');
  });
  it('rejects foreign owners, contradictory intervals, stale refs, and malformed rules', () => {
    for (const mutate of [
      (value: ReturnType<typeof authorCarrier>) => {
        value.calendars[0].domain.workId = 'other';
      },
      (value: ReturnType<typeof authorCarrier>) => {
        value.anchors[0].domain.workId = 'other';
      },
      (value: ReturnType<typeof authorCarrier>) => {
        value.calendars[0].ticksPerDay = '0';
      },
      (value: ReturnType<typeof authorCarrier>) => {
        value.plans[0].revision = '';
      },
      (value: ReturnType<typeof authorCarrier>) => {
        if (value.plans[1].kind === 'interval')
          value.plans[1].duration = { amount: '9000', unit: 'tick' };
      },
    ]) {
      const value = authorCarrier();
      mutate(value);
      expect(sceneNarrativeTimeSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe('author plan carrier guards and generic replacement', () => {
  it('enforces immutable historical calendars and fresh revisions on generic replacement', () => {
    const before = authorCarrier();
    expect(validateAuthorTimeReplacement(undefined, before)).toEqual({ ok: true, value: before });
    expect(validateAuthorTimeReplacement(before, structuredClone(before))).toEqual({
      ok: true,
      value: before,
    });
    const bump = (value: ReturnType<typeof authorCarrier>) => {
      value.revision = 'plans-2';
      return value;
    };
    const otherWork = bump(structuredClone(before));
    otherWork.workId = 'novel-b';
    expect(validateAuthorTimeReplacement(before, otherWork)).toMatchObject({
      ok: false,
      code: 'incomparable',
    });
    const sameCarrierRevision = structuredClone(before);
    sameCarrierRevision.anchors[0].original.text = '改';
    expect(validateAuthorTimeReplacement(before, sameCarrierRevision)).toMatchObject({
      ok: false,
      code: 'conflict',
    });
    const redefined = bump(structuredClone(before));
    redefined.calendars[0].ticksPerDay = '999';
    expect(validateAuthorTimeReplacement(before, redefined)).toMatchObject({
      ok: false,
      code: 'conflict',
    });
    const anchorEdit = bump(structuredClone(before));
    anchorEdit.anchors[0].original.text = '改';
    expect(validateAuthorTimeReplacement(before, anchorEdit)).toMatchObject({
      ok: false,
      code: 'conflict',
    });
    const planEdit = bump(structuredClone(before));
    planEdit.plans[0].original.text = '改';
    expect(validateAuthorTimeReplacement(before, planEdit)).toMatchObject({
      ok: false,
      code: 'conflict',
    });
    const renewed = bump(structuredClone(before));
    renewed.anchors[0].revision = '2';
    renewed.anchors[0].original.text = '改';
    // Repointing the plan at the renewed anchor changes plan content, so the plan revision moves too.
    if (renewed.plans[0].kind === 'point') {
      renewed.plans[0].at.revision = '2';
      renewed.plans[0].revision = '2';
    }
    expect(validateAuthorTimeReplacement(before, renewed)).toMatchObject({ ok: true });
  });
  it('rejects duplicate identities, dangling derivations, stale plan anchors, and oversized carriers', () => {
    const duplicateAnchor = authorCarrier();
    duplicateAnchor.anchors.push(structuredClone(duplicateAnchor.anchors[0]));
    expect(sceneNarrativeTimeSchema.safeParse(duplicateAnchor).success).toBe(false);
    const duplicateCalendar = authorCarrier();
    duplicateCalendar.calendars.push(structuredClone(duplicateCalendar.calendars[0]));
    expect(sceneNarrativeTimeSchema.safeParse(duplicateCalendar).success).toBe(false);
    const stalePlanAnchor = authorCarrier();
    if (stalePlanAnchor.plans[0].kind === 'point') stalePlanAnchor.plans[0].at.revision = 'missing';
    expect(sceneNarrativeTimeSchema.safeParse(stalePlanAnchor).success).toBe(false);
    const danglingDerivation = authorCarrier();
    danglingDerivation.plans[0].provenance.derivedFromPlanId = 'missing';
    expect(sceneNarrativeTimeSchema.safeParse(danglingDerivation).success).toBe(false);
    const forwardDerivation = authorCarrier();
    forwardDerivation.plans[2].provenance.derivedFromPlanId = 'point';
    expect(sceneNarrativeTimeSchema.safeParse(forwardDerivation).success).toBe(true);
    const oversized = authorCarrier();
    oversized.anchors[0].original.text = '长'.repeat(70000);
    expect(sceneNarrativeTimeSchema.safeParse(oversized).success).toBe(false);
  });
});

describe('whole-work capacity (CR-1) and calendar-binding transitions (CR-2)', () => {
  it('admits an ordinary >256-anchor whole-work plan set and round-trips migration and rollback at scale', () => {
    const before = scaledCarrier();
    expect(before.anchors.length).toBeGreaterThan(256);
    expect(before.plans).toHaveLength(600);
    const target = structuredClone(before.calendars[0]);
    target.revision = '2';
    const migration = {
      migrationId: 'whole-work',
      baseRevision: before.revision,
      nextRevision: 'plans-2',
      from: { calendarId: target.calendarId, revision: '1' },
      to: target,
      choices: before.anchors.map((item) => ({
        anchorId: item.anchorId,
        nextRevision: '2',
        mode: 'preserve-coordinate' as const,
      })),
    };
    const receipt = ok(previewAuthorCalendarMigration(before, migration));
    expect(receipt.after.calendars.map((calendar) => calendar.revision)).toEqual(['1', '2']);
    expect(receipt.after.anchors).toHaveLength(600);
    expect(receipt.after.anchors.every((anchor) => anchor.revision === '2')).toBe(true);
    expect(receipt.after.plans.every((plan) => plan.revision === 'plans-2')).toBe(true);
    expect(ok(previewAuthorCalendarRollback(receipt, receipt.after))).toEqual(before);
  });
  it('keeps admission bounded: collection maxima and the aggregate character envelope still reject', () => {
    const capacity = scaledCarrier();
    const anchorOverflow = structuredClone(capacity);
    anchorOverflow.anchors = Array.from({ length: wholeWorkCapacity.anchors + 1 }, (_, index) => {
      const item = structuredClone(capacity.anchors[0]);
      item.anchorId = `scene-${String(index).padStart(4, '0')}:overflow`;
      return item;
    });
    expect(sceneNarrativeTimeSchema.safeParse(anchorOverflow).success).toBe(false);
    const calendarOverflow = structuredClone(capacity);
    calendarOverflow.calendars = Array.from(
      { length: wholeWorkCapacity.calendars + 1 },
      (_, index) => {
        const calendar = structuredClone(capacity.calendars[0]);
        calendar.calendarId = index === 0 ? calendar.calendarId : `calendar-${index}`;
        return calendar;
      },
    );
    expect(sceneNarrativeTimeSchema.safeParse(calendarOverflow).success).toBe(false);
    const choiceOverflow = {
      migrationId: 'overflow',
      baseRevision: capacity.revision,
      nextRevision: 'plans-2',
      from: {
        calendarId: capacity.calendars[0].calendarId,
        revision: capacity.calendars[0].revision,
      },
      to: { ...structuredClone(capacity.calendars[0]), revision: '2' },
      choices: Array.from({ length: wholeWorkCapacity.choices + 1 }, (_, index) => ({
        anchorId: `a${index}`,
        nextRevision: '2',
        mode: 'preserve-coordinate' as const,
      })),
    };
    // The walker's 8192-choice preflight fires as 'range' before the schema's secondary .max.
    expect(previewAuthorCalendarMigration(capacity, choiceOverflow)).toMatchObject({
      ok: false,
      code: 'range',
    });
    // 132 maximal expressions stay under the per-string limit but exceed the aggregate character
    // budget; plans are sliced with their anchors so dangling references cannot mask the reason.
    const verbose = structuredClone(capacity);
    verbose.anchors = verbose.anchors
      .slice(0, 132)
      .map((anchor) => ({ ...anchor, original: { ...anchor.original, text: '长'.repeat(16000) } }));
    verbose.plans = verbose.plans.slice(0, 132);
    expect(sceneNarrativeTimeSchema.safeParse(verbose).success).toBe(false);
    // A whole-work plan set itself stays bounded: one plan per anchor with a unique planId and a
    // resolvable anchor reference, so only the plans collection maximum can reject this carrier.
    const planOverflow = structuredClone(capacity);
    planOverflow.plans = Array.from({ length: wholeWorkCapacity.plans + 1 }, (_, index) => ({
      planId: `plan-${String(index).padStart(4, '0')}`,
      revision: '1',
      kind: 'point' as const,
      at: { anchorId: capacity.anchors[0].anchorId, revision: capacity.anchors[0].revision },
      original: { ...capacity.plans[0].original },
      provenance: { kind: 'author-plan' as const },
    }));
    expect(sceneNarrativeTimeSchema.safeParse(planOverflow).success).toBe(false);
  });
  it('lets a change request wrap the whole receipts its rollback schema admits', () => {
    const carrier = scaledCarrier('novel-a', wholeWorkCapacity.anchors);
    const engine = sceneTimeEngineDocument(carrier);
    const request = {
      expectedSource: {
        work: { namespace: 'project', workId: 'novel-a', registryId: '00001' },
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: 'v1',
        contentHash: 'a'.repeat(64),
      },
      operation: {
        kind: 'rollback-calendar',
        receipt: {
          before: carrier,
          after: structuredClone(carrier),
          engine: {
            migrationId: 'migration',
            before: engine,
            after: structuredClone(engine),
            choices: [],
          },
        },
      },
    };
    // Two document-scale carriers plus two engine projections exceed the document envelope on both
    // axes but stay inside the receipt envelope — exactly what the wrapper must still carry.
    expect(scenePlanChangeRequestSchema.safeParse(request).success).toBe(true);
  });
  it('refuses rebinding an existing calendar-backed anchor under replace, whatever revisions it bumps', () => {
    const before = authorCarrier();
    const bump = (value: ReturnType<typeof authorCarrier>) => {
      value.revision = 'plans-2';
      return value;
    };
    const rebind = (calendarId: string, revision: string, drop = false) => {
      const next = bump(structuredClone(before));
      next.anchors[0].revision = '2';
      if (drop) delete next.anchors[0].calendar;
      else next.anchors[0].calendar = { calendarId, revision };
      if (next.plans[0].kind === 'point') {
        next.plans[0].at.revision = '2';
        next.plans[0].revision = '2';
      }
      return next;
    };
    const switched = rebind('twin-moons', '1');
    switched.calendars.push({ ...structuredClone(before.calendars[0]), calendarId: 'twin-moons' });
    expect(validateAuthorTimeReplacement(before, switched)).toMatchObject({
      ok: false,
      code: 'conflict',
    });
    const reRevisioned = rebind('four-suns', '2');
    reRevisioned.calendars.push({ ...structuredClone(before.calendars[0]), revision: '2' });
    expect(validateAuthorTimeReplacement(before, reRevisioned)).toMatchObject({
      ok: false,
      code: 'conflict',
    });
    expect(validateAuthorTimeReplacement(before, rebind('four-suns', '1', true))).toMatchObject({
      ok: false,
      code: 'conflict',
    });
  });
  it('still allows first bindings, brand-new anchors and unused calendar versions under replace', () => {
    const before = authorCarrier();
    // A previously calendar-less unknown anchor gains its first dated interpretation.
    const base = structuredClone(before);
    const unknownIndex = base.anchors.findIndex((anchor) => anchor.value.kind === 'unknown');
    delete base.anchors[unknownIndex].calendar;
    expect(sceneNarrativeTimeSchema.safeParse(base).success).toBe(true);
    const refined = structuredClone(base);
    refined.revision = 'plans-2';
    const refinedUnknown = refined.anchors[unknownIndex];
    refinedUnknown.revision = '2';
    refinedUnknown.value = { kind: 'exact', tick: '1000', quantum: '1' };
    refinedUnknown.calendar = { calendarId: 'four-suns', revision: '1' };
    const relative = refined.plans.find((plan) => plan.kind === 'relative')!;
    if (relative.kind === 'relative') {
      relative.relative.relativeTo.revision = '2';
      relative.revision = '2';
    }
    expect(sceneNarrativeTimeSchema.safeParse(refined).success).toBe(true);
    expect(validateAuthorTimeReplacement(base, refined)).toMatchObject({ ok: true });
    // A new revision of an existing calendar that no anchor binds yet is equally ordinary.
    const unusedRevision = structuredClone(before);
    unusedRevision.revision = 'plans-2';
    unusedRevision.calendars.push({ ...structuredClone(before.calendars[0]), revision: '2' });
    expect(sceneNarrativeTimeSchema.safeParse(unusedRevision).success).toBe(true);
    expect(validateAuthorTimeReplacement(before, unusedRevision)).toMatchObject({ ok: true });
    // A brand-new calendar-backed anchor plus its still-unused calendar version.
    const extended = structuredClone(before);
    extended.revision = 'plans-2';
    const freshCalendar = structuredClone(extended.calendars[0]);
    freshCalendar.calendarId = 'twin-moons';
    const fresh = structuredClone(extended.anchors[0]);
    fresh.anchorId = 'scene-z:time';
    fresh.calendar = { calendarId: 'twin-moons', revision: '1' };
    extended.calendars.push(freshCalendar);
    extended.anchors.push(fresh);
    expect(sceneNarrativeTimeSchema.safeParse(extended).success).toBe(true);
    expect(validateAuthorTimeReplacement(before, extended)).toMatchObject({ ok: true });
  });
});
