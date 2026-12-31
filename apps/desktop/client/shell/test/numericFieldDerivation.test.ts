import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  estimateTextTokens,
  TOKEN_ESTIMATE_CHARS_PER_TOKEN,
  applyPatches,
  compareWorldPatchOrder,
  type ModelRef,
  type NativeDialoguePorts,
  type WorldPatchInput,
} from '@closure/shared-contracts';
import {
  worldFieldClaimSchema,
  worldFieldEvidenceProjectionSchema,
  type WorldFieldClaim,
} from '@closure/shared-contracts/contracts/world-field-evidence';

const state = vi.hoisted(() => ({ home: '', calls: 0, ports: {} as NativeDialoguePorts }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => state.home || process.env.HOME || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.home || process.env.APPDATA || tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  captureResearchToolParentForProject: vi.fn(),
  captureNativeOperationForAuthor: vi.fn(),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => state.ports[key as keyof NativeDialoguePorts] },
  ),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({}),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveDefaultNativeModelRef: () => null,
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('Real provider forbidden');
  },
  handleGenerateTextStream: () => {
    throw new Error('Real provider forbidden');
  },
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  publishWorldGeneration,
  listWorldSubjects,
  insertWorldSlice,
  listWorldPatches,
} from '../main/db/worldStateRepository';
import { observeSourceLive, qualifySource } from '../main/fs/sourceObserver';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { DEFAULT_WORLD_READ_MAX_PATCHES } from '../main/db/qualifiedWorldRead';
import { queryWorldStateHandler } from '../main/ipc/toolHandlers/worldStateHandlers';

const roots: string[] = [];
let host: ClosureDialogueHost | undefined;
let scopeCounter = 0;
let observations: string;
function evidence(name: string, facts: unknown) {
  writeFileSync(path.join(observations, name + '.json'), JSON.stringify(facts, null, 2) + '\n');
}
function home() {
  state.home = mkdtempSync(path.join(tmpdir(), 'numeric-derivation-'));
  state.calls = 0;
  observations = process.env.NUMERIC_EVIDENCE || path.join(state.home, 'numeric-evidence');
  mkdirSync(observations, { recursive: true });
}
function project(name: string) {
  const root = path.join(state.home, name);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  allowPath(root);
  roots.push(root);
  const doc = createEmptyProjectDocument(name, 'novel');
  doc.novel = {
    chapters: Array.from({ length: 6 }, (_, index) => ({
      id: `chapter-${index + 1}`,
      title: `Chapter ${index + 1}`,
      sort_order: index,
      sections: [
        {
          id: `section-${index + 1}`,
          sort_order: 0,
          content_file: `chapters/chapter-${index + 1}.md`,
        },
      ],
    })),
    story_decisions: [],
  };
  Object.assign(doc, {
    episode_outlines: Array.from({ length: 6 }, (_, index) => ({
      id: `episode-${index + 1}`,
      index,
      title: `Episode ${index + 1}`,
    })),
  });
  for (let n = 1; n <= 6; n++)
    writeFileSync(
      path.join(root, `chapters/chapter-${n}.md`),
      `---\norder: ${n}\n---\n# Chapter ${n}\nSaved owned original chapter ${n}.`,
    );
  saveProject(root, doc);
  ensureProject({
    name,
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
  const id = getProject(path.resolve(root))!.projectId;
  return { root, doc, id };
}
type Project = ReturnType<typeof project>;
const outcomes = {
  physical: { outcome: 'succeeded' },
  cognitive: { outcome: 'succeeded' },
  emotional: { outcome: 'succeeded' },
  relational: { outcome: 'succeeded' },
  factional: { outcome: 'succeeded' },
} as const;
function patch(
  pointer: string,
  value: unknown,
  op: WorldPatchInput['op'] = 'replace',
): WorldPatchInput {
  return { subjectId: 'hero', path: pointer, op, value, axis: 'physical' };
}
function publish(work: Project, chapter: number, patches: WorldPatchInput[], time = chapter) {
  const observed = observeSourceLive(work.root, {
    work: { namespace: 'project', workId: work.doc.meta.id, registryId: work.id },
    domain: 'chapter-file',
    sourceId: `chapter-${chapter}`,
  });
  if (!observed.ok) throw new Error(observed.message);
  const result = publishWorldGeneration(
    work.id,
    `episode-${chapter}`,
    [
      {
        slice: {
          id: `episode-${chapter}:${time}`,
          episodeId: `episode-${chapter}`,
          storyTime: time,
          title: 'Actual numeric fixture episode',
        },
        patches,
        subjects: [{ id: 'hero', type: 'character', name: 'Hero', firstSeenStoryTime: time }],
      },
    ],
    outcomes,
    { basis: { sourceRefs: [observed.observation.ref] } },
  );
  expect(result.generation).toBeGreaterThan(0);
  return { result, source: observed.observation.ref };
}
function data(work: Project) {
  return Object.fromEntries(
    ['closure_world_generation', 'closure_world_slice', 'closure_world_patch'].map((table) => [
      table,
      getDb().prepare(`SELECT * FROM ${table} WHERE project_id=? ORDER BY rowid`).all(work.id),
    ]),
  );
}
function files(work: Project) {
  return Object.fromEntries(
    ['project.yaml', ...Array.from({ length: 6 }, (_, i) => `chapters/chapter-${i + 1}.md`)].map(
      (rel) => [
        rel,
        createHash('sha256')
          .update(readFileSync(path.join(work.root, rel)))
          .digest('hex'),
      ],
    ),
  );
}
async function nativeScope(work: Project, label: string) {
  const subject = listWorldSubjects(work.id).find((row) => row.name === 'Hero');
  expect(subject).toBeDefined();
  const subjectId = subject!.id;
  const operation = {
    projectPath: work.root,
    sessionId: `numeric-${label}-${++scopeCounter}`,
    originalRequestId: `numeric-original-${scopeCounter}`,
  };
  const choices = [
    {
      episodeId: 'episode-6',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'reader' as const,
        storyTime: 10,
      },
    },
  ];
  const tools = [
    { id: 'ask_author', description: 'Select exact scope', parametersJson: { type: 'object' } },
    {
      id: 'query_world_state',
      description: 'Read qualified fields',
      parametersJson: { type: 'object' },
    },
  ];
  let calls = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      state.calls++;
      return {
        model: 'bounded',
        text: 'Deterministic TEST scope carrier, no semantic judgement.',
        finishReason: calls < 3 ? 'tool_use' : 'stop',
        usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
        ...(calls < 3
          ? {
              toolCalls: [
                {
                  id: `numeric-scope-${calls}`,
                  name: calls === 1 ? 'ask_author' : 'query_world_state',
                  arguments: JSON.stringify(
                    calls === 1
                      ? { question: 'Choose scope', readContextChoices: choices }
                      : { subjectId, attrs: ['health'], at: 2 },
                  ),
                },
              ],
            }
          : {}),
      };
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'numeric-derivation-test-port',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const active = await openClosureDialogueHost({
    projectPath: work.root,
    gateway,
    resolveWorkIdentity: () => ({
      namespace: 'project',
      workId: work.doc.meta.id,
      registryId: work.id,
    }),
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
  });
  host = active;
  state.ports = active.ports;
  const capture = captureNativeAuthorOperation(
    { projectPath: work.root, permissionMode: 'discussion', tools, roleToolCandidates: {} },
    { planId: 'numeric-fields' },
    () => ({ ceilingTokens: 100000 }),
  );
  if (!capture) throw new Error('native-capture-missing');
  captureNativeOrdinarySource(capture, work.root);
  const read = () => active.ports.readNativeReadContext!({ ...operation, source: 'ordinary' });
  const resolve = async () => {
    const result = await read();
    if (result.status !== 'qualified') throw new Error(result.reason);
    expect(result.context).toMatchObject({
      workId: work.doc.meta.id,
      h: { kind: 'chapter-bounded', targetOrdinal: 5, includeTargetPreEdit: false },
      t: { kind: 'ordinal-bound', ceiling: 10 },
      pov: { kind: 'reader' },
    });
    return result.context;
  };
  const query = async (attrs: string[] | undefined, at: number) =>
    queryWorldStateHandler({
      projectDir: work.root,
      sessionId: operation.sessionId,
      params: { subjectId, ...(attrs ? { attrs } : {}), at },
      abort: new AbortController().signal,
      readContext: await resolve(),
      validateReadContext: async () => {
        await resolve();
      },
    });
  const run = await active.ports.runNativeTurn(
    {
      projectPath: work.root,
      sessionId: operation.sessionId,
      requestId: operation.originalRequestId,
      userContent: 'Read this bounded field history.',
      permissionMode: 'discussion',
      modelRef: { keyId: 'owned', modelId: 'bounded' },
      tools,
      operationCapture: capture,
      runPlan: { planId: 'numeric-fields' },
      maxRounds: 4,
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    async (call) => {
      if (call.toolName === 'ask_author') {
        const question = await active.ports.publishNativeReadContextQuestion!({
          operation,
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId,
            callIndex: call.callIndex,
            callId: call.callId,
            toolName: call.toolName,
          },
          params: call.args,
          questionId: 'read-context:numeric-fields',
          choices,
        });
        const answer = {
          kind: 'candidate' as const,
          index: 0,
          text: question.candidates[0].headline,
        };
        await active.ports.answerNativeReadContextQuestion!({
          projectPath: work.root,
          sessionId: operation.sessionId,
          ref: question.ref,
          answer,
        });
        return { output: 'Genuine native scope selected', metadata: { authorAnswer: answer } };
      }
      return query(['health'], 2);
    },
  );
  evidence(`native-${label}`, {
    operation,
    run,
    testModelPortCalls: calls,
    realProviderCalls: 0,
    providerBoundary:
      'Injected TEST gatewayDispatch; zero real-provider calls is a fixture declaration, not a measured attempted-call count',
  });
  expect(run.status, JSON.stringify(run)).toBe('completed');
  expect(calls).toBe(3);
  return {
    active,
    query,
    read,
    close: async () => {
      await active.close();
      if (host === active) host = undefined;
    },
  };
}
function projection(
  response: Awaited<ReturnType<Awaited<ReturnType<typeof nativeScope>>['query']>>,
) {
  expect(response.metadata?.ok).toBe(true);
  const value = worldFieldEvidenceProjectionSchema.parse(response.metadata?.fieldEvidence);
  expect(value.semanticVerification).toBe('unverified');
  expect(value.counterevidenceStatus).toBe('not-evaluated');
  return value;
}
function assertTraceLinks(claims: WorldFieldClaim[]) {
  for (const [i, claim] of claims.entries()) {
    const derivation = (claim as WorldFieldClaim & { derivation?: Record<string, unknown> })
      .derivation;
    if (!derivation) continue;
    const id = derivation.basePatchId ?? derivation.previousPatchId;
    if (id !== undefined)
      expect(
        claims.slice(0, i).some((prior) => prior.patch.id === id && prior.outcome === 'applied'),
      ).toBe(true);
    expect(Object.keys(derivation).some((key) => /ancestors|history|state|payload/.test(key))).toBe(
      false,
    );
  }
}
afterEach(async () => {
  if (host) await host.close();
  host = undefined;
  state.ports = {} as NativeDialoguePorts;
  closeDb();
  for (const root of roots.splice(0)) revokePath(root);
});

it('CR47 CR49 native consecutive increments link the exact immediate writer and retain owned evidence', async () => {
  home();
  const work = project('consecutive');
  publish(work, 1, [patch('/health', 10)]);
  publish(work, 2, [patch('/health', -3, 'increment')]);
  publish(work, 3, [patch('/health', 2, 'increment')]);
  const scoped = await nativeScope(work, 'consecutive');
  const original = data(work),
    originalFiles = files(work);
  const first = await scoped.query(['health'], 2),
    second = await scoped.query(['health'], 3);
  const a = projection(first).fields[0],
    b = projection(second).fields[0];
  expect(first.metadata?.state).toEqual({ health: 7 });
  expect(second.metadata?.state).toEqual({ health: 9 });
  expect(b.claims).toHaveLength(3);
  expect(b.claims.slice(0, 2)).toEqual(a.claims);
  expect(b.claims[1].derivation).toEqual({
    kind: 'increment',
    baseValue: 10,
    delta: -3,
    resultValue: 7,
    basePatchId: b.claims[0].patch.id,
  });
  expect(b.claims[2].derivation).toEqual({
    kind: 'increment',
    baseValue: 7,
    delta: 2,
    resultValue: 9,
    basePatchId: b.claims[1].patch.id,
  });
  expect(b.claims[2].derivation).not.toHaveProperty('basePatchId', b.claims[0].patch.id);
  assertTraceLinks(b.claims);
  expect(data(work)).toEqual(original);
  expect(files(work)).toEqual(originalFiles);
  evidence('consecutive-immediate-writer', {
    first,
    second,
    original,
    originalFiles,
    evidenceDirectory: process.env.NUMERIC_EVIDENCE || path.join(state.home, 'numeric-evidence'),
  });
});

it('CR49 native adverse same time amendment input preserves canonical derived order and honest unverified exclusion', async () => {
  home();
  const work = project('same-time-amendment');
  publish(work, 1, [patch('/health', 10)], 0);
  publish(work, 2, [patch('/health', -3, 'increment'), patch('/health', 2, 'increment')], 1);
  const controlScope = await nativeScope(work, 'same-time-derived-control');
  const controlBefore = data(work),
    controlFiles = files(work);
  const control = await controlScope.query(['health'], 1),
    supported = projection(control).fields[0];
  expect(control.metadata?.state).toEqual({ health: 9 });
  expect(supported.status).toBe('supported');
  expect(supported.claims).toHaveLength(3);
  expect(supported.claims.map((value) => value.relation)).toEqual([
    'initial',
    'temporal-successor',
    'same-time-candidate',
  ]);
  expect(supported.claims[1].derivation).toEqual({
    kind: 'increment',
    baseValue: 10,
    delta: -3,
    resultValue: 7,
    basePatchId: supported.claims[0].patch.id,
  });
  expect(supported.claims[2].derivation).toEqual({
    kind: 'increment',
    baseValue: 7,
    delta: 2,
    resultValue: 9,
    basePatchId: supported.claims[1].patch.id,
  });
  expect(data(work)).toEqual(controlBefore);
  expect(files(work)).toEqual(controlFiles);
  await controlScope.close();
  const subjectId = listWorldSubjects(work.id)[0].id;
  // Insert the amendment first. The real publication preserves it and inserts derived rows later.
  insertWorldSlice(
    work.id,
    {
      id: 'episode-2:1',
      episodeId: 'episode-2',
      storyTime: 1,
      title: 'Actual same-time amendment',
    },
    [{ ...patch('/health', 30), subjectId }],
    [],
    'amendment',
  );
  publish(work, 2, [patch('/health', -3, 'increment'), patch('/health', 2, 'increment')], 1);
  const scoped = await nativeScope(work, 'same-time-amendment');
  const original = data(work),
    originalFiles = files(work);
  const rows = getDb()
    .prepare('SELECT id, source FROM closure_world_patch WHERE project_id=? ORDER BY rowid')
    .all(work.id) as { id: string; source: string }[];
  expect(rows.map((row) => row.source)).toEqual(['derived', 'amendment', 'derived', 'derived']);
  const input = listWorldPatches(work.id, subjectId, 1);
  const canonical = input.slice().sort(compareWorldPatchOrder);
  expect(canonical.map((value) => value.source)).toEqual([
    'derived',
    'derived',
    'derived',
    'amendment',
  ]);
  expect(applyPatches({}, input).state).toEqual({ health: 30 });
  const response = await scoped.query(['health'], 1),
    field = projection(response).fields[0];
  const derived = canonical.filter((value) => value.source === 'derived');
  expect(field.claims.map((value) => value.patch.id)).toEqual(derived.map((value) => value.id));
  expect(field.claims.map((value) => value.relation)).toEqual([
    'initial',
    'temporal-successor',
    'same-time-candidate',
  ]);
  expect(response.metadata?.state).toEqual(applyPatches({}, derived).state);
  expect(response.metadata?.state).toEqual({ health: 9 });
  expect(response.metadata?.qualification).toMatchObject({
    exclusions: { 'amendment-disclosure-unverified': 1 },
  });
  expect(response.metadata?.completeness).toBe('partial-unverified');
  expect(field).toMatchObject({ status: 'unknown', reasons: ['source-qualification-incomplete'] });
  expect(field.claims.every((value) => value.derivation === undefined)).toBe(true);
  expect(JSON.stringify(response)).not.toContain(rows[1].id);
  expect(data(work)).toEqual(original);
  expect(files(work)).toEqual(originalFiles);
  evidence('same-time-amendment', {
    control,
    controlBefore,
    controlFiles,
    response,
    rows,
    input,
    canonical,
    original,
    originalFiles,
    boundary:
      'amendment is excluded by existing qualified read; it cannot become a numeric proof or prior writer',
  });
});

it('CR50 native numeric derivations in both wire channels cross the unchanged 3584 token admission boundary', async () => {
  home();
  const work = project('near-wire-boundary');
  publish(work, 1, [patch('/health', 10)]);
  publish(work, 2, [patch('/health', -3, 'increment')]);
  const scoped = await nativeScope(work, 'near-boundary');
  const initial = await scoped.query(['health'], 2);
  const initialBase = structuredClone(initial);
  if (initialBase.metadata && 'researchArchiveRead' in initialBase.metadata)
    delete initialBase.metadata.researchArchiveRead;
  const initialWire = JSON.stringify(initialBase),
    cap = 3584;
  const occurrences = initialWire.split('health').length - 1;
  expect(occurrences).toBeGreaterThan(0);
  const padding = Math.floor(
    (cap * TOKEN_ESTIMATE_CHARS_PER_TOKEN - initialWire.length) / occurrences,
  );
  const admittedField = 'health' + 'p'.repeat(padding);
  expect(admittedField.length).toBeLessThanOrEqual(1024);
  const traces = projection(initial).fields[0].claims.map((value) => value.derivation!);
  const outputBytes = traces.reduce(
    (sum, value) => sum + JSON.stringify(' ' + JSON.stringify(value)).length - 2,
    0,
  );
  const metadataBytes = traces.reduce(
    (sum, value) => sum + ',"derivation":'.length + JSON.stringify(value).length,
    0,
  );
  const extra = Math.max(1, Math.floor(Math.min(outputBytes, metadataBytes) / (2 * occurrences)));
  const omittedField = admittedField + 'q'.repeat(extra);
  expect(omittedField.length).toBeLessThanOrEqual(1024);
  const names = ['health', admittedField, omittedField];
  await scoped.close();
  publish(
    work,
    1,
    names.map((name) => patch('/' + name, 10)),
  );
  publish(
    work,
    2,
    names.map((name) => patch('/' + name, -3, 'increment')),
  );
  const paddedScope = await nativeScope(work, 'near-boundary-padded');
  const original = data(work),
    originalFiles = files(work);
  const admitted = await paddedScope.query([admittedField], 2),
    field = projection(admitted).fields[0];
  expect(field.status).toBe('supported');
  expect(field.claims).toHaveLength(2);
  expect(field.claims[1].derivation).toMatchObject({
    kind: 'increment',
    baseValue: 10,
    delta: -3,
    resultValue: 7,
    basePatchId: field.claims[0].patch.id,
  });
  for (const value of field.claims)
    expect(admitted.output).toContain(JSON.stringify(value.derivation));
  const admittedWire = JSON.stringify(admitted);
  expect(estimateTextTokens(admittedWire)).toBeLessThanOrEqual(cap);
  expect(estimateTextTokens(admittedWire)).toBeGreaterThan(
    cap - Math.ceil(occurrences / TOKEN_ESTIMATE_CHARS_PER_TOKEN),
  );
  // Byte accounting from the actual admitted response, not a second response renderer.
  // All IDs are fixed-width UUIDs; only the requested field spelling changes here.
  const expandedWire = admittedWire.replaceAll(admittedField, omittedField);
  const withoutOutput = structuredClone(admitted);
  for (const value of field.claims)
    withoutOutput.output = withoutOutput.output.replace(' ' + JSON.stringify(value.derivation), '');
  const withoutMetadata = structuredClone(admitted),
    noTrace = projection(withoutMetadata);
  for (const value of noTrace.fields[0].claims) delete value.derivation;
  withoutMetadata.metadata!.fieldEvidence = noTrace;
  const noOutputWire = JSON.stringify(withoutOutput).replaceAll(admittedField, omittedField);
  const noMetadataWire = JSON.stringify(withoutMetadata).replaceAll(admittedField, omittedField);
  expect(estimateTextTokens(expandedWire)).toBeGreaterThan(cap);
  expect(estimateTextTokens(noOutputWire)).toBeLessThanOrEqual(cap);
  expect(estimateTextTokens(noMetadataWire)).toBeLessThanOrEqual(cap);
  const omitted = await paddedScope.query([omittedField], 2),
    omittedProjection = projection(omitted);
  expect(omittedProjection).toMatchObject({
    truncated: true,
    fields: [
      { field: omittedField, status: 'unknown', claims: [], reasons: ['delivery-history-budget'] },
    ],
  });
  expect(omitted.metadata?.state).toEqual({});
  expect(omitted.metadata?.support).toEqual([]);
  expect(omitted.metadata?.completeness).toBe('partial-unverified');
  expect(omitted.metadata?.delivery).toMatchObject({ omittedHistories: 1 });
  expect(JSON.stringify(omitted)).not.toContain('derivation');
  expect(estimateTextTokens(JSON.stringify(omitted))).toBeLessThanOrEqual(cap);
  expect(data(work)).toEqual(original);
  expect(files(work)).toEqual(originalFiles);
  evidence('numeric-wire-boundary', {
    initial,
    admitted,
    omitted,
    originalFiles,
    original,
    accountingOnly: {
      occurrences,
      padding,
      extra,
      admittedTokens: estimateTextTokens(admittedWire),
      hypotheticalFullTokens: estimateTextTokens(expandedWire),
      withoutOutputTraceTokens: estimateTextTokens(noOutputWire),
      withoutMetadataTraceTokens: estimateTextTokens(noMetadataWire),
      cap,
    },
  });
});

it('NUMERIC RED real native 10 minus 3 and changed base 20 explain 7 and 17 while absolute 30 cuts the chain', async () => {
  home();
  const work = project('arithmetic');
  publish(work, 1, [patch('/health', 10)]);
  publish(work, 2, [patch('/health', -3, 'increment')]);
  publish(work, 3, [patch('/health', 30)]);
  const first = await nativeScope(work, 'initial');
  const original = data(work),
    originalFiles = files(work);
  const relative = await first.query(['health'], 2),
    absolute = await first.query(['health'], 3);
  const rel = projection(relative).fields[0],
    abs = projection(absolute).fields[0];
  evidence('arithmetic-before', { relative, absolute, original, originalFiles });
  expect(relative.metadata?.state).toEqual({ health: 7 });
  expect(absolute.metadata?.state).toEqual({ health: 30 });
  expect(rel.status).toBe('supported');
  expect(rel.claims).toHaveLength(2);
  expect(rel.claims[1]).toMatchObject({
    derivation: {
      kind: 'increment',
      baseValue: 10,
      delta: -3,
      resultValue: 7,
      basePatchId: rel.claims[0].patch.id,
    },
  });
  expect(abs.claims[2]).toMatchObject({
    derivation: {
      kind: 'absolute-reset',
      numericValue: 30,
      previousPatchId: abs.claims[1].patch.id,
    },
  });
  expect(relative.output).toContain('"baseValue":10');
  expect(relative.output).toContain('"resultValue":7');
  assertTraceLinks(rel.claims);
  assertTraceLinks(abs.claims);
  const legacy = { ...rel.claims[1] } as Record<string, unknown>;
  delete legacy.derivation;
  expect(worldFieldClaimSchema.safeParse(legacy).success).toBe(true);
  expect(data(work)).toEqual(original);
  expect(files(work)).toEqual(originalFiles);
  const source1 = path.join(work.root, 'chapters', `chapter-${1}.md`);
  const originalSource = readFileSync(source1);
  writeFileSync(path.join(work.root, 'chapter-1.retained-before'), originalSource);
  writeFileSync(source1, '---\norder: 1\n---\n# Chapter 1\nBaseline health is now twenty.');
  const changed = publish(work, 1, [patch('/health', 20)], 1);
  expect(await first.read()).toMatchObject({
    status: 'unavailable',
    reason: 'producer-unavailable',
  });
  await first.close();
  const second = await nativeScope(work, 'changed-base');
  const changedRelative = await second.query(['health'], 2),
    changedAbsolute = await second.query(['health'], 3);
  const next = projection(changedRelative).fields[0],
    reset = projection(changedAbsolute).fields[0];
  evidence('arithmetic-after', {
    changedRelative,
    changedAbsolute,
    changed,
    originalSource: originalSource.toString('utf8'),
    stored: data(work),
    modelCalls: state.calls,
  });
  expect(changedRelative.metadata?.state).toEqual({ health: 17 });
  expect(changedAbsolute.metadata?.state).toEqual({ health: 30 });
  expect(next.claims[1]).toMatchObject({
    derivation: {
      kind: 'increment',
      baseValue: 20,
      delta: -3,
      resultValue: 17,
      basePatchId: next.claims[0].patch.id,
    },
  });
  expect(next.claims[0].generationWitness.generation).toBe(changed.result.generation);
  expect(next.claims[1].patch).toEqual(rel.claims[1].patch);
  expect(reset.claims[2].patch).toEqual(abs.claims[2].patch);
  expect(reset.claims[2]).toMatchObject({
    derivation: {
      kind: 'absolute-reset',
      numericValue: 30,
      previousPatchId: next.claims[1].patch.id,
    },
  });
  assertTraceLinks(next.claims);
  assertTraceLinks(reset.claims);
  for (const [name, hash] of Object.entries(originalFiles))
    if (name !== path.posix.join('chapters', `chapter-${1}.md`))
      expect(files(work)[name]).toBe(hash);
  expect(state.calls).toBe(6);
});

it('native root and escaped same-time numeric fields reference original qualified writers without root payload copies', async () => {
  home();
  const work = project('root-and-escaped');
  // Existing repository compatibility path; no new public producer route for root patches.
  const rootValue = { health: 10, 'hp/alt~key': 20 };
  publish(work, 1, [patch('', rootValue)], 1);
  publish(work, 2, [patch('/health', -3, 'increment'), patch('/hp~1alt~0key', 2, 'increment')], 1);
  const scoped = await nativeScope(work, 'escaped');
  const original = data(work);
  const response = await scoped.query(undefined, 1);
  const fields = projection(response).fields;
  evidence('root-and-escaped', { response, stored: original });
  expect(response.metadata?.state).toEqual({ health: 7, 'hp/alt~key': 22 });
  for (const field of fields) {
    expect(field.status).toBe('supported');
    expect(field.claims[0].patch.value).toEqual(rootValue);
    expect(field.claims[1].relation).toBe('same-time-candidate');
    expect(field.claims[0]).toMatchObject({
      derivation: {
        kind: 'absolute-reset',
        numericValue: rootValue[field.field as keyof typeof rootValue],
      },
    });
    expect(field.claims[1]).toMatchObject({
      derivation: {
        kind: 'increment',
        baseValue: rootValue[field.field as keyof typeof rootValue],
        resultValue: field.field === 'health' ? 7 : 22,
        basePatchId: field.claims[0].patch.id,
      },
    });
    assertTraceLinks(field.claims);
  }
  expect(data(work)).toEqual(original);
  expect(state.calls).toBe(3);
});

it('native unknown stale missing and nonnumeric histories retain existing reasons and never gain successful numeric traces', async () => {
  home();
  const work = project('unknown-and-nonnumeric');
  publish(work, 1, [
    patch('/health', 10),
    patch('/nested', { score: 4 }),
    patch('/text', 'initial'),
    patch('/invalid', 3),
    patch('/removed', 10),
  ]);
  publish(work, 2, [
    patch('/health', -3, 'increment'),
    patch('/orphan', -2, 'increment'),
    patch('/nested/score', 2, 'increment'),
    patch('/text', 'next'),
    patch('/invalid', 'bad', 'increment'),
    patch('/removed', -3, 'increment'),
  ]);
  const stale = publish(work, 3, [patch('/staleNumber', 10)]);
  publish(work, 4, [
    patch('/staleNumber', -1, 'increment'),
    patch('/removed', undefined, 'remove'),
  ]);
  const source3 = path.join(work.root, 'chapters/chapter-3.md');
  writeFileSync(path.join(work.root, 'chapter-3.retained-before'), readFileSync(source3));
  writeFileSync(source3, '---\norder: 3\n---\n# Chapter 3\nChanged basis before the read scope.');
  const scoped = await nativeScope(work, 'unknown');
  const original = data(work);
  const broken = await scoped.query(['orphan'], 4),
    invalid = await scoped.query(['invalid'], 4);
  const staleResponse = await scoped.query(['staleNumber'], 4),
    absent = await scoped.query(['never-recorded'], 4);
  const nonnumeric = await scoped.query(['nested', 'text'], 2);
  const removedResponse = await scoped.query(['removed'], 4);
  const removed = projection(removedResponse).fields[0];
  expect(removed.status).toBe('absent');
  expect(removed.claims[2].outcome).toBe('removed');
  expect(removed.claims[1]).toMatchObject({
    derivation: {
      kind: 'increment',
      baseValue: 10,
      delta: -3,
      resultValue: 7,
      basePatchId: removed.claims[0].patch.id,
    },
  });
  expect(removed.claims[2]).not.toHaveProperty('derivation');
  assertTraceLinks(removed.claims);
  evidence('unknown-fields', {
    broken,
    invalid,
    staleResponse,
    absent,
    nonnumeric,
    removedResponse,
  });
  expect(projection(broken).fields[0]).toMatchObject({
    status: 'unknown',
    reasons: expect.arrayContaining(['reducer-unresolved']),
  });
  expect(JSON.stringify(broken.metadata?.issues)).toContain('broken-relative');
  expect(JSON.stringify(invalid.metadata?.issues)).toContain('invalid-op');
  expect(projection(staleResponse).fields[0]).toMatchObject({
    status: 'unknown',
    reasons: expect.arrayContaining(['source-qualification-incomplete', 'reducer-unresolved']),
  });
  expect(staleResponse.metadata?.completeness).toBe('partial-unverified');
  expect(projection(absent).fields[0]).toMatchObject({
    status: 'unknown',
    reasons: ['no-qualified-claim'],
    claims: [],
  });
  expect(nonnumeric.metadata?.state).toEqual({ nested: { score: 6 }, text: 'next' });
  for (const response of [broken, invalid, staleResponse, absent, nonnumeric])
    expect(
      projection(response)
        .fields.flatMap((field) => field.claims)
        .every((claim) => !('derivation' in claim)),
    ).toBe(true);
  expect(data(work)).toEqual(original);
  const retained = path.join(work.root, 'retained-original');
  mkdirSync(retained);
  renameSync(source3, path.join(retained, 'chapter-3.md'));
  const missing = await qualifySource({ projectPath: work.root, ref: stale.source });
  const refused = await scoped.read();
  evidence('source-absence', { missing, refused });
  expect(missing).toMatchObject({ status: 'unavailable', reason: 'source-deleted' });
  expect(refused).toMatchObject({ status: 'unavailable', reason: 'producer-unavailable' });
  expect(state.calls).toBe(3);
});

it('native full wire budget work limit and root outside attrs omit all numeric trace proof without leaking values', async () => {
  home();
  const work = project('bounded-fields');
  const oversized = 'OVERSIZED PROOF ' + 'x'.repeat(20000);
  publish(work, 1, [patch('/health', 10), patch('/huge', oversized)]);
  publish(work, 2, [patch('/health', -3, 'increment')]);
  publish(
    work,
    3,
    Array.from({ length: DEFAULT_WORLD_READ_MAX_PATCHES + 1 }, (_, i) => patch('/many', i)),
  );
  const scoped = await nativeScope(work, 'budget');
  const original = data(work);
  const big = await scoped.query(['huge'], 3),
    many = await scoped.query(['many'], 3);
  for (const response of [big, many]) {
    const field = projection(response).fields[0];
    expect(field).toMatchObject({
      status: 'unknown',
      claims: [],
      reasons: expect.arrayContaining(['delivery-history-budget']),
    });
    expect(response.metadata?.state).toEqual({});
    expect(estimateTextTokens(JSON.stringify(response))).toBeLessThanOrEqual(3584);
    expect(JSON.stringify(response)).not.toContain('OVERSIZED PROOF');
    expect(JSON.stringify(response)).not.toContain('derivation');
  }
  expect(projection(many).fields[0].reasons).toContain('history-work-limit');
  expect(data(work)).toEqual(original);
  await scoped.close();
  const secretWork = project('outside-root');
  const secret = 'UNREQUESTED ROOT SECRET';
  publish(secretWork, 1, [patch('', { health: 10, secret })]);
  publish(secretWork, 2, [patch('/health', -3, 'increment')]);
  const secretScope = await nativeScope(secretWork, 'root-outside');
  const root = await secretScope.query(['health'], 2);
  expect(projection(root).fields[0]).toMatchObject({
    status: 'unknown',
    claims: [],
    reasons: ['original-root-proof-outside-requested-fields'],
  });
  expect(root.metadata?.state).toEqual({});
  expect(JSON.stringify(root)).not.toContain(secret);
  expect(JSON.stringify(root)).not.toContain('derivation');
  expect(estimateTextTokens(JSON.stringify(root))).toBeLessThanOrEqual(3584);
  evidence('budgets', { big, many, root, modelCalls: state.calls });
  expect(state.calls).toBe(6);
});
