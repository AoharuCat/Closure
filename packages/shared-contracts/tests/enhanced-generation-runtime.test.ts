import { describe, expect, it } from 'vitest';
import {
  enhancedRuntimeContinueInputSchema,
  enhancedRuntimeCancelInputSchema,
  enhancedRuntimeGoalSchema,
  enhancedRuntimeSourceRatingSchema,
  enhancedRuntimeCandidateSummarySchema,
  enhancedRuntimeResolveInputSchema,
  parseEnhancedRuntimeList,
  parseEnhancedRuntimeGoal,
  parseEnhancedRuntimeRatings,
} from '../src/contracts/enhanced-generation-runtime';

const operation = { projectPath: '/work', sessionId: 'native', originalRequestId: 'request' };
const ref = { operation, goalKey: 'host-issued' };
const control = { ref, actionId: 'explicit-author-action', expectedRevision: 2 };
const goal = {
  ref,
  family: 'write',
  running: false,
  completed: false,
  stage: 'resource-paused',
  publication: 'pending',
  revision: 2,
  canContinue: true,
};
const hash = 'a'.repeat(64);
const source = {
  work: { namespace: 'project', workId: 'work', registryId: '00001' },
  domain: 'chapter-file',
  sourceId: 'chapter',
  clock: 'chapter-file-sha',
  revision: hash,
  contentHash: hash,
};
const coverage = {
  scopeId: 'whole',
  unit: 'characters',
  totalUnits: 3,
  ranges: [{ start: 0, end: 3 }],
  modalities: ['text'],
  method: 'whole-source',
  complete: true,
  gaps: [],
};
const rating = {
  observationId: 'observation',
  targetKind: 'source',
  source,
  coverage,
  rubricVersion: 'v1',
  observedAt: '2026-11-13T00:00:00.000Z',
  status: 'current',
  levels: { sex: 'S4', violence: 'V0' },
  complete: true,
  cache: 'hit',
};

describe('activity enhanced runtime resolution', () => {
  it('accepts only one real session or activity locator, never a renderer-supplied goal', () => {
    const activity = { projectPath: '/work', activityId: 'activity-1' };
    const session = { projectPath: '/work', sessionId: 'session-1' };
    expect(enhancedRuntimeResolveInputSchema.parse(activity)).toEqual(activity);
    expect(enhancedRuntimeResolveInputSchema.parse(session)).toEqual(session);
    for (const invalid of [
      { ...activity, sessionId: session.sessionId },
      { projectPath: '/work' },
      { ...activity, activityId: '' },
      { ...activity, goalKey: 'guessed' },
    ])
      expect(enhancedRuntimeResolveInputSchema.safeParse(invalid).success).toBe(false);
    expect(parseEnhancedRuntimeList(activity, { status: 'available', goals: [goal] }).status).toBe(
      'available',
    );
    expect(() =>
      parseEnhancedRuntimeList(
        { ...activity, projectPath: '/other' },
        { status: 'available', goals: [goal] },
      ),
    ).toThrow('scope-mismatch');
  });
});

describe('completed research original workflow continuation', () => {
  it('requires the host pending flag, confirmed publication and an eligible original workflow', () => {
    const pending = {
      ...goal,
      family: 'research',
      completed: true,
      publication: 'confirmed',
      originalWorkflowPending: true,
    };
    expect(enhancedRuntimeGoalSchema.parse(pending).completed).toBe(true);
    for (const change of [
      { originalWorkflowPending: undefined },
      { originalWorkflowPending: false },
      { completed: false },
      { publication: 'pending' },
      { publication: 'unknown' },
      { family: 'chat' },
      { family: 'world-extraction' },
      { stage: 'cancelled' },
    ])
      expect(enhancedRuntimeGoalSchema.safeParse({ ...pending, ...change }).success).toBe(false);
    expect(enhancedRuntimeGoalSchema.parse({ ...pending, canContinue: false }).completed).toBe(
      true,
    );
    expect(
      enhancedRuntimeGoalSchema.parse({
        ...pending,
        originalWorkflowPending: false,
        canContinue: false,
      }).completed,
    ).toBe(true);
  });
});

describe('enhanced generation public runtime contract', () => {
  it('accepts explicit TOTAL additions in independent units and currencies, without inventing missing units', () => {
    expect(
      enhancedRuntimeContinueInputSchema.parse({
        ...control,
        additionalBudget: {
          decisions: 3,
          billableRequests: 1,
          moneyMicros: { USD: 50, CNY: 20 },
        },
      }).additionalBudget,
    ).toEqual({ decisions: 3, billableRequests: 1, moneyMicros: { USD: 50, CNY: 20 } });
    expect(enhancedRuntimeGoalSchema.parse(goal).budget).toBeUndefined();
  });
  it.each([
    {},
    { tokens: 0 },
    { tokens: -1 },
    { tokens: 1.2 },
    { tokens: Infinity },
    { moneyMicros: {} },
    { moneyMicros: { usd: 1 } },
    { decisions: 1, currency: 'USD' },
  ])('rejects invalid additions %j', (additionalBudget) => {
    expect(
      enhancedRuntimeContinueInputSchema.safeParse({ ...control, additionalBudget }).success,
    ).toBe(false);
  });
  it('rejects serialized authority and budget on Cancel at the ingress boundary', () => {
    expect(
      enhancedRuntimeContinueInputSchema.safeParse({
        ...control,
        authorAction: { kind: 'native-enhanced-author-action' },
      }).success,
    ).toBe(false);
    expect(
      enhancedRuntimeCancelInputSchema.safeParse({ ...control, additionalBudget: { tokens: 1 } })
        .success,
    ).toBe(false);
    expect(enhancedRuntimeCancelInputSchema.parse(control)).toEqual(control);
  });
  it('keeps a boolean goal outcome separate from a processing phase and terminal control', () => {
    expect(
      enhancedRuntimeGoalSchema.parse({ ...goal, reasonCode: 'classification-pending' }).completed,
    ).toBe(false);
    expect(enhancedRuntimeGoalSchema.safeParse({ ...goal, completed: 'unknown' }).success).toBe(
      false,
    );
    expect(enhancedRuntimeGoalSchema.safeParse({ ...goal, stage: 'cancelled' }).success).toBe(
      false,
    );
    expect(enhancedRuntimeGoalSchema.safeParse({ ...goal, completed: true }).success).toBe(false);
    expect(
      enhancedRuntimeGoalSchema.safeParse({ ...goal, processingReason: 'private prose' }).success,
    ).toBe(false);
  });
  it('requires exact native ref/operation responses; session resolution may return an authorized child operation', () => {
    expect(
      parseEnhancedRuntimeList(
        { projectPath: '/work', sessionId: 'business-parent' },
        { status: 'available', goals: [goal] },
      ).status,
    ).toBe('available');
    expect(() =>
      parseEnhancedRuntimeList(
        { operation: { ...operation, originalRequestId: 'other' } },
        { status: 'available', goals: [goal] },
      ),
    ).toThrow('scope-mismatch');
    expect(() =>
      parseEnhancedRuntimeGoal(
        { ref: { ...ref, goalKey: 'other' } },
        { status: 'available', goal },
      ),
    ).toThrow('ref-mismatch');
    expect(() =>
      parseEnhancedRuntimeRatings(
        { ref },
        {
          status: 'available',
          ref: { ...ref, goalKey: 'other' },
          sources: [],
          candidateSummaries: [],
        },
      ),
    ).toThrow('ref-mismatch');
  });
  it('projects only source-bound current levels with honest complete coverage; stale never becomes S0', () => {
    expect(enhancedRuntimeSourceRatingSchema.parse(rating).levels).toEqual({
      sex: 'S4',
      violence: 'V0',
    });
    expect(
      enhancedRuntimeSourceRatingSchema.safeParse({ ...rating, status: 'stale' }).success,
    ).toBe(false);
    const { levels: _levels, ...withoutLevels } = rating;
    expect(
      enhancedRuntimeSourceRatingSchema.parse({ ...withoutLevels, status: 'stale' }).levels,
    ).toBeUndefined();
    expect(
      enhancedRuntimeSourceRatingSchema.parse({
        ...withoutLevels,
        status: 'stale',
        complete: false,
      }).complete,
    ).toBe(false);
    expect(
      enhancedRuntimeSourceRatingSchema.safeParse({ ...rating, complete: false }).success,
    ).toBe(false);
    expect(
      enhancedRuntimeSourceRatingSchema.safeParse({
        ...rating,
        source: { ...source, contentHash: undefined },
      }).success,
    ).toBe(false);
  });
  it('private candidates have only processing summaries, never a source badge or claim about their content', () => {
    const summary = { status: 'unknown', complete: false, cache: 'miss' };
    expect(enhancedRuntimeCandidateSummarySchema.parse(summary)).toEqual(summary);
    for (const extra of [
      { levels: { sex: 'S0', violence: 'V0' } },
      { candidateId: 'private' },
      { source },
      { payload: 'secret' },
    ])
      expect(
        enhancedRuntimeCandidateSummarySchema.safeParse({ ...summary, ...extra }).success,
      ).toBe(false);
  });
});
