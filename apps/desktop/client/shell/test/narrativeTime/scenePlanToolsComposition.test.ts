import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  installGatewayServices,
  registerBuiltinTools,
  setTaskSlotResolver,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  // Module-identity discipline (mirror the sceneGraphStructureIpc.test.ts successor fix,
  // dc67e394): a relative cross-package source path resolves to a second module instance
  // under junctioned workspace shadows, and the runtime under test is created from
  // '@orison/desktop-agent' - an executor seeded on that other instance is never seen
  // ("executeTool not initialized", the recorded CR-81 evidence shape).
  setExecuteToolFn,
  __clearGatewayServicesForTest,
} from '@closure/desktop-agent';
import type {
  ModelRef,
  NativeDialoguePorts,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import { episodeOutlinesSchema } from '@closure/shared-contracts';
import type { PendingQuestionState } from '../../../../agent/src/types';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';

// Composition harness mirrors nativeRemainingFormalAdapters.test.ts / workbenchOrdinaryExecution.test.ts
// with one deliberate difference: nativeOperationTool and nativeChapterSourceReceipt stay REAL — the
// effect accounting below must flow through the actual ambient-occurrence machinery, not a mock.
// Route (root message227): scene_graph_read {authorPlans|planPreview} and scene_graph_update
// {planChange} ride the REAL handleToolExecute wrapper — read-context acquisition/revalidation on
// the read tool, native write authority on the update tool — with the genuine ask_author /
// workbench_request_execution question flows, not a hand-bound scope.
const route = vi.hoisted(() => ({ ports: {} as NativeDialoguePorts, home: '' }));
vi.mock('node:os', async (original) => {
  const module = await original<typeof import('node:os')>();
  const homedir = () => route.home || process.env.HOME!;
  return { ...module, homedir, default: { ...module, homedir } };
});
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  captureResearchToolParentForProject: vi.fn(),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => route.ports[key as keyof NativeDialoguePorts] },
  ),
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('no provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('no provider');
  },
}));
vi.mock('../../main/db/settingMdIndexer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/db/settingMdIndexer')>()),
  reindexSettingMd: async () => true,
  reindexAllSettingMd: async () => ({}),
}));
vi.mock('../../main/ipc/gitIpc', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async () => ({ oid: '1'.repeat(40) }),
}));
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { readScenePlans } from '../../main/narrativeTime/scenePlanService';
import {
  authorCarrier,
  authorGraph,
} from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';

const hosts: ClosureDialogueHost[] = [],
  roots: string[] = [],
  aborts: AbortController[] = [];
afterEach(async () => {
  for (const abort of aborts.splice(0)) abort.abort();
  while (hosts.length) await hosts.pop()!.close();
  for (const root of roots.splice(0)) revokePath(root);
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  __clearGatewayServicesForTest();
  closeDb();
});

it('author-plan tools through the real wrapper, host policy and effect accounting', async () => {
  // Wrapper-level probe: no native turn reference means no qualified author scope — the read must
  // fail closed before any plan data, proving caller params alone cannot mint the author scope.
  const probeRoot = mkdtempSync(path.join(tmpdir(), 'author-plan-compose-probe-'));
  roots.push(probeRoot);
  allowPath(probeRoot);
  const probe = await handleToolExecute({
    toolId: 'scene_graph_read',
    params: { authorPlans: true },
    projectDir: probeRoot,
    sessionId: 'probe',
    abort: new AbortController().signal,
  });
  expect(probe.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
  expect(probe.output).not.toContain('sourceBasis');

  route.home = mkdtempSync(path.join(tmpdir(), 'author-plan-compose-home-'));
  const root = path.join(route.home, 'work');
  mkdirSync(root);
  roots.push(root);
  allowPath(root);
  const doc = createEmptyProjectDocument('Author plan composition');
  doc.episode_outlines = episodeOutlinesSchema.parse([
    { id: 'ep-a', index: 0, title: 'Before', chapterId: 'first' },
    { id: 'ep-b', index: 1, title: 'Target', chapterId: 'target' },
  ]);
  doc.novel = {
    chapters: [
      { id: 'first', title: 'Before', sort_order: 0, sections: [] },
      { id: 'target', title: 'Target', sort_order: 1, sections: [] },
    ],
  };
  doc.scene_graph = authorGraph(doc.meta.id);
  delete doc.scene_graph.narrativeTime; // The plan commit below must be a real change.
  for (const node of doc.scene_graph.nodes) delete node.timePlanRef;
  saveProject(root, doc);
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
  mkdirSync(path.join(root, 'settings'));
  writeFileSync(path.join(root, 'settings/rules.md'), '---\nid: rules\n---\n# Rules\n\nOriginal\n');
  const profilePath = path.join(route.home, '.closure/author_profile.md');
  mkdirSync(path.dirname(profilePath), { recursive: true });
  writeFileSync(profilePath, 'Author preface\n');
  _setAuthorProfilePathForTest(profilePath);
  const before = readFileSync(path.join(root, 'project.yaml'));
  // Pre-serialized drift bytes: the drifted document is serialized ONCE at setup into a scratch
  // root, so the in-turn drift round below applies the drift as a pure byte write — no project
  // save path runs mid-turn. The later byte restore only keeps on-disk state consistent for the
  // post-turn checks; the turn's monotonic source clock never accepts a restore (asserted below).
  const scratch = mkdtempSync(path.join(tmpdir(), 'author-plan-compose-drift-'));
  roots.push(scratch);
  allowPath(scratch);
  const driftedDoc = loadProject(root)!;
  driftedDoc.novel!.chapters.push({
    id: 'drift-probe',
    title: 'Drift probe',
    sort_order: 9,
    sections: [],
  });
  saveProject(scratch, driftedDoc);
  const driftBytes = readFileSync(path.join(scratch, 'project.yaml'));
  const identity = resolveProjectWorkIdentity(root);
  if (!identity.ok) throw new Error(identity.errorKind);
  const basis = await readScenePlans(root);
  if (!basis.ok) throw new Error(basis.message);
  const request = {
    expectedSource: basis.source,
    operation: {
      kind: 'replace' as const,
      next: authorCarrier(doc.meta.id),
      bindings: [{ sceneId: 'scene', planId: 'point' }],
    },
  };
  const readChoices = [
    {
      episodeId: 'ep-a',
      selection: {
        version: 1 as const,
        hBoundary: 'whole-book-author-plan' as const,
        pov: 'author' as const,
      },
    },
  ];

  const ref = { keyId: 'owned', modelId: 'bounded' };
  setTaskSlotResolver(() => ref);
  registerBuiltinTools();
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  let calls = 0,
    published = false,
    done = false,
    failure: unknown;
  let driftPending = false;
  let original: PiNativeOperationRef | undefined;
  // Positives gate: captured inside the final (drift) round's intercept BEFORE the drift is
  // applied. Receipt-chain reads (receipts, cold validator, plan service) after a drift has been
  // observed are honestly poisoned — monotonic source lineage never reauthorizes the pre-drift
  // basis, not even after a byte restore — so the committed-state assertions must run pre-drift.
  let gateReceiptCount = -1,
    gateColdPassed = false;
  let gateService: Awaited<ReturnType<typeof readScenePlans>> | undefined;
  let gateBytes: Buffer | undefined;
  let gateDefaultReadStripped = false;
  // Structural plan boundary gates (CR-27/CR-50, root 2026-10-23), wrapper-level: through the
  // REAL handleToolExecute the turn's workbench grant covers scene_graph_update and the wrapper
  // forces autoApply for mutating calls — a raw structural binding attempt must come back
  // refused (no write, no plan values) and an empty structural call must stay an honest no-op.
  let gateStructuralRefusalClean = false;
  let gateStructuralNoopHonest = false;
  const writes: Awaited<ReturnType<typeof handleToolExecute>>[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      if (!original) {
        // Lazy capture of this turn's operation ref; retried on later dispatches.
        try {
          const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
            readonly: true,
          });
          try {
            const row = db
              .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid DESC LIMIT 1')
              .get() as { binding_json: string };
            const revisions = JSON.parse(row.binding_json).authority.revisions;
            const snapshot = JSON.parse(revisions['closure.operation']);
            original = {
              projectPath: root,
              sessionId: snapshot.sessionId,
              originalRequestId: snapshot.originalRequestId,
            };
          } finally {
            db.close();
          }
        } catch {
          /* binding row not yet visible; the next dispatch retries */
        }
      }
      const response = {
        model: 'bounded',
        text: 'Done.',
        finishReason: 'stop' as const,
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      };
      if (calls === 1)
        return {
          ...response,
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'q',
              name: 'ask_author',
              arguments: JSON.stringify({
                question: '本次查询和写作按哪个阅读范围准备依据？',
                readContextChoices: readChoices,
              }),
            },
          ],
        };
      if (calls === 2)
        return {
          ...response,
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'formal',
              name: 'workbench_request_execution',
              arguments: JSON.stringify({
                id: 'formal-scope',
                text: 'Apply the author time-plan change?',
                expectedRevision: 0,
                scope: {
                  taskId: 'placeholder',
                  goal: 'Author plan update',
                  targets: [{ domain: 'field', id: 'scene_graph' }],
                  toolIds: ['inspect_plot', 'scene_graph_read', 'scene_graph_update'],
                  termination: { kind: 'task', taskId: 'placeholder' },
                },
              }),
            },
          ],
        };
      if (calls === 3)
        return {
          ...response,
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'discover',
              name: 'discover_tools',
              arguments: JSON.stringify({ toolIds: ['scene_graph_update'] }),
            },
          ],
        };
      if (calls === 4)
        return {
          ...response,
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'read',
              name: 'inspect_plot',
              arguments: JSON.stringify({ mode: 'scene_graph', authorPlans: true }),
            },
          ],
        };
      if (calls === 5)
        return {
          ...response,
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'preview',
              name: 'inspect_plot',
              arguments: JSON.stringify({ mode: 'scene_graph', planPreview: request }),
            },
          ],
        };
      if (calls === 6)
        return {
          ...response,
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'commit',
              name: 'scene_graph_update',
              arguments: JSON.stringify({ planChange: request }),
            },
          ],
        };
      if (calls === 7) {
        // Final in-turn round: re-check the plan preview while an external edit of a covered fact
        // (novel.chapters) is live. The identical call qualified as writes[1]; the drift round must
        // refuse closed, and the host then fail-closes the turn at the next model admission — an
        // unreceipted external edit observed mid-turn permanently invalidates the turn's source
        // basis (the monotonic source clock does not accept a restore), so continuation is refused.
        driftPending = true;
        return {
          ...response,
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'preview-drifted',
              name: 'inspect_plot',
              arguments: JSON.stringify({ mode: 'scene_graph', planPreview: request }),
            },
          ],
        };
      }
      return response;
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'author-plan-compose-owned',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => identity.identity,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  hosts.push(host);
  route.ports = host.ports;
  const runtime = createWorkflowRuntime({
    nativeDialogue: {
      ...host.ports,
      captureNativeAuthorOperation: (input) => {
        const token = captureNativeAuthorOperation(input, { planId: 'owned' }, () => ({
          ceilingTokens: 1000000,
        }));
        if (token) captureNativeOrdinarySource(token, root);
        return token;
      },
    },
    generate: async () => {
      throw new Error('no second model runner');
    },
  });
  const session = runtime.createSession({
    agentName: 'formal-author',
    projectPath: root,
    mode: 'discussion',
  });
  const abort = new AbortController();
  aborts.push(abort);
  setExecuteToolFn(async (id, args, ctx) => {
    if (id === 'workbench_request_execution') {
      // Real host publish (non-blocking, workbenchOrdinaryExecution pattern): returns the pending
      // question state; the turn parks on it until the author answers below.
      const actual = await host.ports.requestNativeWorkbenchExecution!({
        ...(args as object),
        projectPath: ctx.projectDir,
        sessionId: ctx.sessionId,
      } as Parameters<NonNullable<typeof host.ports.requestNativeWorkbenchExecution>>[0]);
      // No-authority probe: the author read scope is already bound (real ask_author above) but the
      // workbench grant is only PUBLISHED, not answered — the commit must fail at the native write
      // authority gate, before the handler, touching neither bytes nor the plan layer. A published
      // but unanswered grant surfaces as the admission-authority refusal (policy-denied:
      // workbench-discussion via qualifyWorkbenchEffect); a fully absent grant state surfaces the
      // plain workbench-effect-* family — both are the same gate, so the probe pins the gate.
      await expect(
        handleToolExecute({
          toolId: 'scene_graph_update',
          params: { planChange: request },
          ...ctx,
        }),
      ).rejects.toThrow(/workbench-discussion|workbench-effect/);
      expect(readFileSync(path.join(root, 'project.yaml'))).toEqual(before);
      published = true;
      return { title: id, output: JSON.stringify(actual) };
    }
    if (id === 'scene_graph_read' || id === 'scene_graph_update') {
      if (driftPending) {
        // Final round. First capture the committed-state positives (see the gate declarations):
        // the commit settled in the previous round, so receipts, the cold source validator and
        // the plan service all validate the real committed state here, before any drift.
        if (!original)
          throw new Error('fixture failure: operation ref not captured before the drift gate');
        gateReceiptCount = (
          await host.ports.readNativeOperationSourceReceipts!({ operation: original })
        ).length;
        const cold = await createNativeChapterSourceValidator({
          projectPath: root,
          operation: original,
          readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
          readReceipts: host.ports.readNativeOperationSourceReceipts!,
        });
        await cold.validateSource(); // Own-effect commit stays source-current.
        gateColdPassed = true;
        gateService = await readScenePlans(root);
        gateBytes = readFileSync(path.join(root, 'project.yaml'));
        // Root-confirmed leak repair (2026-10-23), wrapper-level negative: the committed graph
        // persists the author-plan carrier (sanity-asserted post-turn against gateBytes), but
        // the DEFAULT structural read through the real wrapper must return structure only —
        // no narrativeTime / timePlanRef / authorTimePlan, whatever context is transported.
        const gateDefaultRead = await handleToolExecute({
          toolId: 'scene_graph_read',
          params: {},
          projectDir: root,
          sessionId: session.id,
          abort: ctx.abort,
        });
        gateDefaultReadStripped =
          !gateDefaultRead.output.includes('narrativeTime') &&
          !gateDefaultRead.output.includes('timePlanRef') &&
          !gateDefaultRead.output.includes('authorTimePlan');
        // Structural plan boundary (CR-27/CR-50), wrapper-level negatives — both are zero-byte
        // by design (refusal / honest no-op), so the committed bytes the drift window compares
        // against stay exactly what gateBytes captured.
        const gateBytesAtStructural = readFileSync(path.join(root, 'project.yaml'));
        const gateStructuralRefusal = await handleToolExecute({
          toolId: 'scene_graph_update',
          params: {
            actions: [
              { op: 'add_scene', scene: { id: 'binding-sneak', timePlanRef: { planId: 'point' } } },
            ],
          },
          ...ctx,
        });
        gateStructuralRefusalClean =
          gateStructuralRefusal.output.includes('planChange') &&
          !gateStructuralRefusal.output.includes('narrativeTime') &&
          gateStructuralRefusal.metadata?.applied !== true;
        const gateStructuralNoop = await handleToolExecute({
          toolId: 'scene_graph_update',
          params: { actions: [] },
          ...ctx,
        });
        gateStructuralNoopHonest =
          gateStructuralNoop.metadata?.applied === false &&
          gateStructuralNoop.metadata?.reason === 'no_change';
        if (!readFileSync(path.join(root, 'project.yaml')).equals(gateBytesAtStructural)) {
          throw new Error('fixture failure: structural boundary probes wrote bytes');
        }
        // Live drift window: apply the pre-serialized drifted bytes as a pure write, run the
        // acquisition against the drifted state (must refuse closed), then restore the exact
        // bytes the committed file had when the window opened. The restore keeps the on-disk
        // state consistent for the post-turn checks, but by design it does NOT revive the turn —
        // see the dispatch-6 comment above.
        driftPending = false;
        const committed = readFileSync(path.join(root, 'project.yaml'));
        writeFileSync(path.join(root, 'project.yaml'), driftBytes);
        try {
          const result = await handleToolExecute({
            toolId: id,
            params: args as Record<string, unknown>,
            ...ctx,
          });
          writes.push(result);
          return result;
        } finally {
          writeFileSync(path.join(root, 'project.yaml'), committed);
        }
      }
      const result = await handleToolExecute({
        toolId: id,
        params: args as Record<string, unknown>,
        ...ctx,
      });
      writes.push(result);
      return result;
    }
    return handleToolExecute({ toolId: id, params: args as Record<string, unknown>, ...ctx });
  });
  const run = runtime.streamMessage({
    sessionId: session.id,
    content:
      'Ask for the author read scope, get the workbench grant, preview, commit the prepared author time-plan change, then re-check the preview after an external edit.',
    runPlan: { planId: 'owned' },
    abortSignal: abort.signal,
    sendEvent: () => undefined,
  });
  void run.then(
    () => {
      done = true;
    },
    (error) => {
      failure = error;
      done = true;
    },
  );

  // Dispatch 1 parks on the REAL ask_author read-context question (the local tool publishes it
  // natively and blocks). Answer through the real native answer port first — it writes the answer
  // entry the resolve-time producer check reads — then unblock the runtime question channel.
  const scopeQuestion: PendingQuestionState | undefined = await vi.waitFor(
    () => {
      if (failure) throw new Error(JSON.stringify({ failure: String(failure), calls }));
      const found = runtime
        .listPendingQuestions(session.id)
        .find((question) => question.readContextQuestion !== undefined);
      if (!found) throw new Error('read-context question not pending yet');
      return found;
    },
    { timeout: 5000 },
  );
  // Narrow through the wait result directly — the question must carry its native ref and a
  // candidate list to answer; anything less is a fixture failure, not a castable state.
  if (
    !scopeQuestion.readContextQuestion ||
    !scopeQuestion.candidates ||
    scopeQuestion.candidates.length === 0
  ) {
    throw new Error(`read-context question incomplete: ${JSON.stringify(scopeQuestion)}`);
  }
  const scopeAnswer = {
    kind: 'candidate' as const,
    index: 0,
    text: scopeQuestion.candidates[0].headline,
  };
  await host.ports.answerNativeReadContextQuestion!({
    projectPath: root,
    sessionId: session.id,
    ref: scopeQuestion.readContextQuestion,
    answer: scopeAnswer,
  });
  runtime.resolveQuestion(session.id, scopeQuestion.questionId, scopeAnswer);

  // Dispatch 2 parks on the formal workbench grant; answer it through the real author ports.
  await vi.waitFor(
    () => {
      if (done && !published) throw new Error(String(failure));
      expect(published).toBe(true);
    },
    { timeout: 5000 },
  );
  const authority = await host.ports.readNativeWorkbench!({
    projectPath: root,
    sessionId: session.id,
  });
  await host.ports.answerNativeWorkbenchExecution!({
    projectPath: root,
    sessionId: session.id,
    id: 'actual-author-answer',
    questionId: 'formal-scope',
    allow: true,
    text: 'Yes, exactly the specified target.',
    scope: authority!.question!.proposedScope,
    expectedRevision: authority!.revision,
  });
  await runtime.refreshWorkbenchAuthority(session.id);
  runtime.resolveQuestion(session.id, 'workbench-execution:formal-scope', {
    kind: 'write',
    text: 'Yes, exactly the specified target.',
  });
  await run.catch((error) => {
    failure = error;
  });

  // The turn ends fail-closed: the drift round refused, and the next model admission is denied —
  // an unreceipted external edit observed mid-turn permanently invalidates the turn's source basis
  // (the restore does not revive it), so the host refuses continuation by design.
  expect(String(failure), JSON.stringify({ calls, writes })).toContain(
    'native-source-project-document-drift',
  );
  expect(writes, JSON.stringify({ failure: String(failure), calls, writes })).toHaveLength(4);
  expect(writes[0].metadata).toMatchObject({
    type: 'author_time_plan_read',
    ok: true,
    hasNarrativeTime: false,
  });
  expect(JSON.parse(writes[0].output).scenes).toEqual(
    expect.arrayContaining([expect.objectContaining({ sceneId: 'scene', timeStatus: 'unknown' })]),
  );
  expect(writes[1].metadata).toMatchObject({
    type: 'author_time_plan_preview',
    ok: true,
    status: 'preview',
  });
  expect(writes[1].effectEvidence).toBeUndefined();
  expect(writes[1].output).toContain('scene_graph_update');
  expect(
    writes[2].metadata,
    JSON.stringify({ failure: String(failure), calls, commit: writes[2]?.metadata }),
  ).toMatchObject({ type: 'author_time_plan_commit', ok: true, status: 'committed' });
  expect(writes[2].metadata).toHaveProperty('nativeChapterSourceMutation');
  expect(writes[2].effectEvidence).toMatchObject({
    applied: true,
    verifiedBy: 'scene_graph_update:plan-commit',
  });
  // Drift refusal: the identical preview call that qualified as writes[1] re-runs while the
  // external edit is live. The armed turn-source validation inside the real acquisition path
  // refuses closed (fail-closed drift family, no plan-data leak); the read-context facts-hash
  // check stands behind it as defense-in-depth.
  expect(writes[3].metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
  expect(String(writes[3].metadata?.reason), JSON.stringify(writes[3])).toMatch(
    /drift|producer-unavailable|source-changed/,
  );
  expect(writes[3].output).not.toContain('sourceBasis');
  // Committed-state positives (captured pre-drift inside the final round): the commit is
  // receipted, source-current under the cold validator, and the real plan service (the same read
  // the read handler uses) sees the committed plan layer. The bytes check proves the commit
  // reached disk, and the final byte equality proves the drift restore left the committed state
  // intact — the restore is on-disk hygiene only; it never reauthorizes the turn's source basis.
  expect(
    gateReceiptCount,
    JSON.stringify({ failure: String(failure), calls, writes }),
  ).toBeGreaterThanOrEqual(1);
  expect(gateColdPassed, JSON.stringify({ failure: String(failure), calls, writes })).toBe(true);
  // Carrier really persisted before the negative is meaningful: the default read ran against a
  // graph that DOES carry the plan layer, and still returned structure only.
  expect(gateBytes!.toString()).toContain('narrativeTime');
  expect(gateDefaultReadStripped, 'default structural read leaked the author-plan carrier').toBe(
    true,
  );
  expect(
    gateStructuralRefusalClean,
    JSON.stringify({
      failure: String(failure),
      calls,
      refusal: 'wrapper-level structural binding attempt must refuse without plan values',
    }),
  ).toBe(true);
  expect(
    gateStructuralNoopHonest,
    JSON.stringify({
      failure: String(failure),
      calls,
      noop: 'wrapper-level empty structural call must stay an honest no-op',
    }),
  ).toBe(true);
  if (!gateService || !gateBytes) throw new Error('fixture failure: drift gate did not run');
  if (!gateService.ok) throw new Error(gateService.message);
  expect(gateService.narrativeTime).toEqual(request.operation.next);
  expect(gateBytes.equals(before)).toBe(false);
  expect(readFileSync(path.join(root, 'project.yaml')).equals(gateBytes)).toBe(true);
  expect(loadProject(root)!.scene_graph!.narrativeTime).toEqual(request.operation.next);

  // Post-turn control (chain-free path): the turn source validator is deleted when the turn
  // ends, so a stale turn reference can never re-mint a qualified author read — the wrapper must
  // fail closed with no plan-data leak. Receipt-chain reads are deliberately NOT repeated here:
  // after the observed drift they honestly refuse (monotonic source lineage), which is the
  // fail-closed behavior proven live by the drift round above.
  const control = await handleToolExecute({
    toolId: 'scene_graph_read',
    params: { authorPlans: true },
    projectDir: root,
    sessionId: session.id,
    nativeTurnReference: original,
    abort: new AbortController().signal,
  });
  expect(control.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });
  expect(String(control.metadata?.reason)).toContain('producer-unavailable');
  expect(control.output).not.toContain('sourceBasis');

  expect(calls, JSON.stringify({ failure: String(failure), writes })).toBe(7); // Drift round dispatched; the faulted generation never ran.
  expect(existsSync(path.join(root, '.closure/runtime/pi-durable.sqlite'))).toBe(true);
}, 60000);
