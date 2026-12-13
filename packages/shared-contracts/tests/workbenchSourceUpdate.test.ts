import { expect, it } from 'vitest';
import {
  workbenchSourceUpdatePrepareInputSchema,
  workbenchSourceUpdatePacketSchema,
  workbenchSourceUpdateActionInputSchema,
  workbenchSourceUpdateReadInputSchema,
  workbenchSourceUpdateViewSchema,
  workbenchSourceUpdateLastResultSchema,
  workbenchSourceUpdateFindResultSchema,
  workbenchSourceUpdateFactSchema,
} from '../src/contracts/workbench-source-update';
const hash = 'a'.repeat(64),
  work = { namespace: 'project' as const, workId: 'actual-work', registryId: '00001' };
const prepare = {
  projectPath: 'C:/work',
  actionId: 'author-action',
  chapterIds: ['chapter-25'],
  stages: ['index'],
};
const packet = () => ({
  version: 1,
  purpose: 'source-update',
  actionId: 'author-action',
  projectPath: 'C:/work',
  work,
  selections: [
    {
      chapterId: 'chapter-25',
      episodeId: 'episode-25',
      episodeIndex: 24,
      rawChapterSha256: hash,
      draftSha256: hash,
      sourceRefs: [
        {
          work,
          domain: 'chapter-file',
          sourceId: 'chapter-25',
          clock: 'chapter-file-sha',
          revision: hash,
        },
      ],
    },
  ],
  stages: ['index'],
  recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: hash },
  steps: [],
  models: [],
  budget: null,
  sourceBasisSha256: hash,
  capturedAtMs: 1,
  unavailableStages: [],
});
it.each(['permissionMode', 'grant', 'afterState', 'modelRef'])(
  'author intake refuses caller-controlled %s',
  (key) => {
    expect(
      workbenchSourceUpdatePrepareInputSchema.safeParse({ ...prepare, [key]: 'forged' }).success,
    ).toBe(false);
  },
);
it('no-model packet has no dummy model or finite usage domain', () => {
  expect(workbenchSourceUpdatePacketSchema.safeParse(packet()).success).toBe(true);
  expect(
    workbenchSourceUpdatePacketSchema.safeParse({
      ...packet(),
      budget: { planId: 'fake', ceilingTokens: 1 },
    }).success,
  ).toBe(false);
  expect(
    workbenchSourceUpdatePacketSchema.safeParse({
      ...packet(),
      models: [
        {
          role: 'fake',
          modelRef: { keyId: 'key', modelId: 'model' },
          fallbacks: [],
          selectionSha256: hash,
        },
      ],
    }).success,
  ).toBe(false);
});
it('foreign, unversioned and wrong-file references cannot describe a qualified action', () => {
  const value = packet();
  const original = value.selections[0].sourceRefs[0];
  for (const source of [
    { ...original, work: { ...work, workId: 'foreign' } },
    { ...original, revision: undefined },
    { ...original, sourceId: 'chapter-1' },
  ]) {
    expect(
      workbenchSourceUpdatePacketSchema.safeParse({
        ...value,
        selections: [{ ...value.selections[0], sourceRefs: [source] }],
      }).success,
    ).toBe(false);
  }
});
it('world publication requires exactly five axes of the requested chapter and frozen finite model', () => {
  const value = packet();
  const axes = ['physical', 'cognitive', 'emotional', 'relational', 'factional'];
  const model = {
    role: 'source-update-world',
    modelRef: { keyId: 'key', modelId: 'model' },
    fallbacks: [],
    selectionSha256: hash,
  };
  const steps = axes.map((axis) => ({
    id: axis,
    chapterId: 'chapter-25',
    episodeId: 'episode-25',
    stage: 'world',
    axis,
    role: model.role,
    invocationKey: axis,
    attempt: 1,
    systemSha256: hash,
    inputSha256: hash,
  }));
  const world = {
    ...value,
    stages: ['world'],
    steps,
    models: [model],
    budget: { planId: 'actual', ceilingTokens: 1000 },
  };
  expect(workbenchSourceUpdatePacketSchema.safeParse(world).success).toBe(true);
  for (const broken of [
    { ...world, steps: steps.slice(1) },
    { ...world, steps: [...steps.slice(1), { ...steps[0], axis: 'cognitive' }] },
    { ...world, stages: ['index'] },
    { ...world, budget: null },
    { ...world, steps: steps.map((step) => ({ ...step, chapterId: 'foreign' })) },
  ])
    expect(workbenchSourceUpdatePacketSchema.safeParse(broken).success).toBe(false);
});
it('actions require the exact immutable packet hash and bounded read request', () => {
  const operation = {
    projectPath: 'C:/work',
    sessionId: 'actual-native-map',
    originalRequestId: 'actual-native-input',
  };
  expect(
    workbenchSourceUpdateActionInputSchema.safeParse({ operation, expectedPacketHash: hash })
      .success,
  ).toBe(true);
  expect(
    workbenchSourceUpdateActionInputSchema.safeParse({
      operation,
      expectedPacketHash: hash,
      approved: true,
    }).success,
  ).toBe(false);
  expect(workbenchSourceUpdateReadInputSchema.safeParse({ operation, limit: 101 }).success).toBe(
    false,
  );
  expect(workbenchSourceUpdateReadInputSchema.safeParse({ operation, limit: 100 }).success).toBe(
    true,
  );
});
it('native composite fact keys retain their exact bounded identity without widening operation IDs', () => {
  const fact = {
    kind: 'effect',
    key: 'native-operation-tool:'.padEnd(8192, 'A'),
    conversationId: '1',
    raw: { status: 'confirmed' },
  };
  expect(workbenchSourceUpdateFactSchema.parse(fact).key).toBe(fact.key);
  expect(workbenchSourceUpdateFactSchema.safeParse({ ...fact, key: fact.key + 'x' }).success).toBe(
    false,
  );
  expect(workbenchSourceUpdateFactSchema.safeParse({ ...fact, key: '' }).success).toBe(false);
  expect(
    workbenchSourceUpdateFactSchema.safeParse({ ...fact, conversationId: 'x'.repeat(257) }).success,
  ).toBe(false);
  expect(
    workbenchSourceUpdatePrepareInputSchema.safeParse({ ...prepare, actionId: 'x'.repeat(257) })
      .success,
  ).toBe(false);
  expect(
    workbenchSourceUpdateViewSchema.parse({ ...resultView(), facts: [fact] }).facts[0].key,
  ).toBe(fact.key);
});
it('readonly resume projection separates an exact unfinished claim from a durable terminal result', () => {
  const value = {
    operation: {
      projectPath: 'C:/work',
      sessionId: 'actual-native-map',
      originalRequestId: 'actual-native-input',
    },
    conversationId: '1',
    submissionId: '1',
    inputEntryId: '1',
    packetHash: hash,
    packet: packet(),
    state: 'recovery',
    facts: [],
  };
  expect(workbenchSourceUpdateViewSchema.parse(value).latestResume).toBeUndefined();
  for (const state of ['unfinished', 'completed', 'stopped', 'recovery', 'blocked'])
    expect(
      workbenchSourceUpdateViewSchema.parse({
        ...value,
        latestResume: { actionId: 'exact-resume', state },
      }).latestResume,
    ).toEqual({ actionId: 'exact-resume', state });
  for (const latestResume of [
    { actionId: '', state: 'unfinished' },
    { actionId: 'x'.repeat(257), state: 'blocked' },
    { actionId: 'exact-resume', state: 'running' },
    { actionId: 'exact-resume', state: 'blocked', approved: true },
  ])
    expect(workbenchSourceUpdateViewSchema.safeParse({ ...value, latestResume }).success).toBe(
      false,
    );
});
const resultView = () => ({
  operation: {
    projectPath: 'C:/work',
    sessionId: 'actual-native-map',
    originalRequestId: 'actual-native-input',
  },
  conversationId: '1',
  submissionId: '1',
  inputEntryId: '1',
  packetHash: hash,
  packet: packet(),
  state: 'blocked',
  facts: [],
  lastResult: {
    actionId: 'author-action',
    entryId: '3',
    kind: 'initial',
    state: 'blocked',
    stages: [
      {
        chapterId: 'chapter-25',
        stage: 'index',
        outcome: 'rebuilt',
        qualification: { status: 'partial', reason: 'pending-embed' },
      },
    ],
  },
});
it('historical receipts preserve producer outcome separately from qualification and enforce frozen packet membership', () => {
  const view = resultView();
  expect(workbenchSourceUpdateViewSchema.parse(view).lastResult!.stages[0]).toEqual(
    view.lastResult.stages[0],
  );
  expect(
    workbenchSourceUpdateFindResultSchema.parse({
      items: [Object.fromEntries(Object.entries(view).filter(([key]) => key !== 'facts'))],
    }).items[0].lastResult,
  ).toEqual(view.lastResult);
  for (const lastResult of [
    { ...view.lastResult, actionId: 'foreign-original' },
    { ...view.lastResult, entryId: '0' },
    { ...view.lastResult, stages: [{ ...view.lastResult.stages[0], chapterId: 'unselected' }] },
    { ...view.lastResult, stages: [{ ...view.lastResult.stages[0], stage: 'world' }] },
    { ...view.lastResult, stages: [view.lastResult.stages[0], view.lastResult.stages[0]] },
    { ...view.lastResult, stages: [{ ...view.lastResult.stages[0], outcome: 'completed' }] },
  ])
    expect(workbenchSourceUpdateViewSchema.safeParse({ ...view, lastResult }).success).toBe(false);
});
it('an unfinished resume may retain an older closed receipt but cannot label its own unclosed action terminal', () => {
  const view = resultView();
  expect(
    workbenchSourceUpdateViewSchema.parse({
      ...view,
      latestResume: { actionId: 'new-resume', state: 'unfinished' },
    }).lastResult,
  ).toEqual(view.lastResult);
  const prior = { ...view.lastResult, actionId: 'prior-resume', kind: 'resume' };
  expect(
    workbenchSourceUpdateViewSchema.parse({
      ...view,
      lastResult: prior,
      latestResume: { actionId: 'new-resume', state: 'unfinished' },
    }).lastResult!.actionId,
  ).toBe('prior-resume');
  expect(
    workbenchSourceUpdateViewSchema.safeParse({
      ...view,
      lastResult: prior,
      latestResume: { actionId: 'prior-resume', state: 'unfinished' },
    }).success,
  ).toBe(false);
  expect(
    workbenchSourceUpdateViewSchema.safeParse({
      ...view,
      latestResume: { actionId: 'new-resume', state: 'blocked' },
    }).success,
  ).toBe(false);
  expect(
    workbenchSourceUpdateViewSchema.parse({
      ...view,
      lastResult: prior,
      latestResume: { actionId: 'prior-resume', state: 'blocked' },
    }).lastResult,
  ).toEqual(prior);
});
it('historical stage receipts admit at most the exact 128 chapter by three stage scope', () => {
  const stages = Array.from({ length: 128 }, (_, index) =>
    ['world', 'summary', 'index'].map((stage) => ({
      chapterId: `chapter-${index}`,
      stage,
      outcome: 'failed',
    })),
  ).flat();
  const lastResult = {
    actionId: 'author-action',
    entryId: '3',
    kind: 'initial',
    state: 'recovery',
    stages,
  };
  expect(workbenchSourceUpdateLastResultSchema.parse(lastResult).stages).toHaveLength(384);
  expect(
    workbenchSourceUpdateLastResultSchema.safeParse({
      ...lastResult,
      stages: [...stages, { chapterId: 'chapter-129', stage: 'index', outcome: 'failed' }],
    }).success,
  ).toBe(false);
  const initial = packet(),
    selections = Array.from({ length: 128 }, (_, index) => ({
      ...initial.selections[0],
      chapterId: `chapter-${index}`,
      episodeId: `episode-${index}`,
      episodeIndex: index,
      sourceRefs: [{ ...initial.selections[0].sourceRefs[0], sourceId: `chapter-${index}` }],
    }));
  const full = {
    ...initial,
    selections,
    stages: ['world', 'summary', 'index'],
    unavailableStages: [{ stage: 'world', reason: 'model-unavailable' }],
  };
  expect(
    workbenchSourceUpdateViewSchema.parse({
      ...resultView(),
      packet: full,
      state: 'recovery',
      lastResult,
    }).lastResult!.stages,
  ).toHaveLength(384);
});
