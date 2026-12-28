import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type {
  NativeReadContext,
  PiNativeChildInput,
  ResearchBrief,
  VerificationVerdict,
} from '@closure/shared-contracts';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';

const observed = vi.hoisted(() => ({ runtime: undefined as ClosurePiDurableRuntime | undefined }));

vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA || tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'owned',
        name: 'Owned',
        protocol: 'openai-compatible',
        baseUrl: 'http://owned.invalid',
        apiKey: 'offline',
        models: [{ id: 'bounded', name: 'Bounded', enabled: true, capability: 'text' }],
      },
    ],
  }),
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      o: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => ((observed.runtime = await actual.openClosurePiDurableRuntime(o)), observed.runtime),
  };
});

import { setTaskSlotResolver } from '@closure/desktop-agent';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  NativeResearchManifestCapture,
  observeNativeResearchPreparedAmmo,
  readNativeResearchManifest,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';
import { buildAmmoText, fetchAmmoViaTools } from '../../../../agent/src/nodes/research-verifier';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { observeSourceLive, resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { queryArcHandler } from '../../main/ipc/toolHandlers/arcLedgerHandlers';
import { queryCraftHandler } from '../../main/ipc/toolHandlers/closureCraftHandlers';
import { searchClosure } from '../../main/db/closureRetrieval';
import { NarrativeReadScope } from '../../main/db/narrativeReadQualification';
import { GraphWorkBudget } from '../../main/characterGraph/context';
import { readAcceptedPatchTimes } from '../../main/narrativeTime/acceptedPatchTimes';
import { withSettledAbortScope } from '../../main/db/archiveGuardAbortScope';
import { assertMentionSnapshotCurrent } from '../../main/db/mentionSourceQualification';
import { captureVectorSource, qualifyWriterEntries } from '../../main/db/vectorIntegration';

const hosts: ClosureDialogueHost[] = [];
afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
  observed.runtime = undefined;
});

const model = { keyId: 'owned', modelId: 'bounded' };
const brief: ResearchBrief = {
  plan: 'CLI plan',
  entries: [],
  issues: [],
  execution_plan: [],
  deviations: [],
};
const verdict: VerificationVerdict = {
  checklist: {
    entities_checked: true,
    sources_grounded: true,
    gaps_cleared: true,
    contradictions_zero: true,
  },
  pass: true,
  gaps: [],
  suggestions: [],
  archive_issues: [],
};
const hash = (v: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(v)));
const closeChildTurn = (c: AbortController) =>
  c.abort(new DOMException('native outer owner ended', 'AbortError'));
const mkTool = (id: string) => ({ id, description: id, parametersJson: { type: 'object' } });
const tool = mkTool('query_arc');
const parentTools = ['ask_author', 'write_chapter'].map(mkTool);
const choices = [
  {
    episodeId: 'target',
    selection: {
      version: 1 as const,
      hBoundary: 'whole-book-author-plan' as const,
      pov: 'author' as const,
    },
  },
];

async function createCliLifecycleFixture() {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'cli-archive-guard-'));
  allowPath(projectPath);
  const doc = createEmptyProjectDocument('CLI guard', 'novel');
  doc.episode_outlines = [
    { id: 'target', index: 0, title: 'Target' },
  ] as typeof doc.episode_outlines;
  saveProject(projectPath, doc);
  mkdirSync(path.join(projectPath, 'chapters'));
  const { projectId } = ensureProject({
    name: 'CLI guard',
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  setTaskSlotResolver(() => ({ ...model, thinking: 'off' }));
  const op = { projectPath, sessionId: 'original', originalRequestId: 'request-cli' };
  let phase: 'parent' | 'research' | 'verify' = 'parent';
  let pCalls = 0;
  let cCalls = 0;
  let issueTool = false;
  let activeChildAbort: AbortController | undefined;
  let cancelOuterOnFinish = false;
  let outerCancelled = false;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      const ask = phase === 'parent' && pCalls++ === 0;
      const callTool = phase === 'research' && issueTool && cCalls++ === 0;
      if (!ask && !callTool && activeChildAbort) {
        closeChildTurn(activeChildAbort);
        if (cancelOuterOnFinish) outerCancelled = true;
      }
      const text =
        ask || callTool
          ? ''
          : phase === 'research'
            ? `${JSON.stringify(brief)}\n<RESEARCH_BRIEF_READY>`
            : phase === 'verify'
              ? `${JSON.stringify(verdict)}\n<VERIFICATION_VERDICT_READY>`
              : 'Done';
      const toolCalls = ask
        ? [
            {
              id: 'ask',
              name: 'ask_author',
              arguments: JSON.stringify({ question: 'Scope', readContextChoices: choices }),
            },
          ]
        : callTool
          ? [{ id: 'arc-call', name: 'query_arc', arguments: '{}' }]
          : undefined;
      return {
        model: model.modelId,
        text,
        finishReason: toolCalls ? 'tool_use' : 'stop',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        ...(toolCalls ? { toolCalls } : {}),
      };
    },
  });
  gateway.setModelHardLimits(model.keyId, model.modelId, {
    version: 1,
    provenance: 'fixture',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
  });
  hosts.push(host);
  const cap = captureNativeAuthorOperation(
    {
      projectPath,
      permissionMode: 'discussion',
      tools: parentTools,
      roleToolCandidates: { 'writer-selfcheck': [tool] },
    },
    { planId: 'owned' },
    () => ({ ceilingTokens: 100000 }),
  )!;
  captureNativeOrdinarySource(cap, projectPath);
  const turn = await host.ports.runNativeTurn(
    {
      ...op,
      requestId: op.originalRequestId,
      userContent: 'Scope',
      permissionMode: 'discussion',
      modelRef: model,
      tools: parentTools,
      operationCapture: cap,
      runPlan: { planId: 'owned' },
      maxRounds: 3,
      abort: new AbortController().signal,
      onEvent: () => {},
    },
    async (call) => {
      const pub = await host.ports.publishNativeReadContextQuestion!({
        operation: op,
        toolOccurrence: { kind: 'live-tool', ...call },
        params: call.args,
        questionId: 'cli-scope',
        choices,
      });
      const answer = { kind: 'candidate' as const, index: 0, text: pub.candidates[0].headline };
      await host.ports.answerNativeReadContextQuestion!({
        projectPath,
        sessionId: op.sessionId,
        ref: pub.ref,
        answer,
      });
      return { output: 'Selected', metadata: { authorAnswer: answer } };
    },
  );
  expect(turn).toMatchObject({ status: 'completed' });
  const res = await host.ports.readNativeReadContext!({ ...op, source: 'ordinary' });
  if (res.status !== 'qualified') throw new Error(res.reason);
  const { context } = res;
  const original = host.captureOriginalRequestBookend(op);
  const validator = await createNativeChapterSourceValidator({
    projectPath,
    operation: op,
    readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
    readReceipts: host.ports.readNativeOperationSourceReceipts!,
  });
  const readRows = () =>
    withNativeReadonlySnapshot(projectPath, (tx) =>
      [context.binding!.question.entryId, context.binding!.answerEntryId].map(
        (id) =>
          tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', Number(id))
            ?.record,
      ),
    );
  const snap = {
    rows: hash(readRows()),
    work: hash(resolveProjectWorkIdentity(projectPath)),
    ctx: hash(context),
  };
  const assertContextCurrent = (actual: NativeReadContext = context) => {
    if (outerCancelled) throw new DOMException('outer write_chapter cancelled', 'AbortError');
    original.assertCurrent();
    if (
      hash(actual) !== snap.ctx ||
      hash(readRows()) !== snap.rows ||
      hash(resolveProjectWorkIdentity(projectPath)) !== snap.work
    )
      throw new Error('actual-read-context-changed');
  };
  const observer = new NativeResearchManifestCapture(original, context, assertContextCurrent);
  const guards = { assertContextCurrent, captureOriginal: host.captureOriginalRequestBookend };
  let seq = 0;
  let preparedPrefix = '';
  const runChild = async (
    kind: 'research' | 'verify',
    reads: boolean,
    childAbort: AbortController,
  ) => {
    phase = kind;
    issueTool = reads;
    cCalls = 0;
    activeChildAbort = childAbort;
    seq += 1;
    const input: PiNativeChildInput = {
      projectPath,
      parentSessionId: op.sessionId,
      childSessionId: `cli-child-${seq}`,
      requestId: `cli-phase-${seq}`,
      role: 'writer-selfcheck',
      systemPrompt: 'CLI phase',
      taskPrompt: kind === 'research' ? 'Research brief' : `${preparedPrefix}Verify brief`,
      tools: [tool],
      permissionMode: 'discussion',
      maxRounds: 3,
      abort: new AbortController().signal,
      operation: {
        ref: op,
        role: 'writer-selfcheck',
        source: 'chapter-chain',
        invocationKey: `cli-phase-${seq}`,
        attempt: 1,
        validateSource: () => validator.validateSource(),
      },
    };
    const result = await host.ports.runNativeChild(input, (call) =>
      queryArcHandler({
        projectDir: projectPath,
        sessionId: op.sessionId,
        params: call.args as Record<string, unknown>,
        abort: childAbort.signal,
        readContext: context,
        validateReadContext: async () => assertContextCurrent(),
      }),
    );
    expect(result).toMatchObject({ status: 'completed' });
  };
  const tx = observed.runtime!.adapter;
  return {
    projectPath,
    projectId,
    op,
    context,
    observer,
    guards,
    runChild,
    armOuterCancel: () => void (cancelOuterOnFinish = true),
    prepare: async () => {
      const pIn = {
        brief,
        episodeId: 'target',
        chapterBrief: {},
        sceneGraph: { nodes: [], edges: [] },
        episodeOutlines: [],
      };
      const ammo = await observeNativeResearchPreparedAmmo(pIn, () =>
        fetchAmmoViaTools(projectPath, pIn),
      );
      const prefix = [{ content: buildAmmoText(ammo) }];
      observer.bindPreparedPrefix(ammo, prefix);
      preparedPrefix = `${prefix[0].content}\n\n`;
    },
    sealResearch: () => tx.transactionSyncQueued((t) => observer.sealResearchInTx(t, brief)),
    sealVerification: () =>
      tx.transactionSyncQueued((t) => observer.sealVerificationInTx(t, { kind: 'pass', verdict })),
  };
}

describe('CLI post-child archive guards after NativeExternalTurn.closeOnce()', () => {
  it('succeeds through delivery, prepare, sealResearch, and sealVerification after child abort closes', async () => {
    const f = await createCliLifecycleFixture();
    await f.observer.run(async () => {
      const childAbort = new AbortController();
      await f.runChild('research', true, childAbort);
      expect(childAbort.signal.aborted).toBe(true);
      const researchLocator = await f.sealResearch();
      expect(() =>
        readNativeResearchManifest(researchLocator, f.guards).assertCurrent(),
      ).not.toThrow();

      await f.prepare();
      const verifyAbort = new AbortController();
      await f.runChild('verify', false, verifyAbort);
      expect(verifyAbort.signal.aborted).toBe(true);
      const verifiedLocator = await f.sealVerification();
      expect(() =>
        readNativeResearchManifest(verifiedLocator, f.guards).assertCurrent(),
      ).not.toThrow();
    });
  });

  it('preserves live mid-turn abort, post-close source tamper failure, and outer cancellation failure', async () => {
    const f = await createCliLifecycleFixture();
    const childAbort = new AbortController();
    const workBudget = new GraphWorkBudget(200, childAbort.signal);
    const scope = await NarrativeReadScope.open(
      f.projectId,
      {
        projectDir: f.projectPath,
        sessionId: f.op.sessionId,
        params: {},
        abort: childAbort.signal,
        readContext: f.context,
        validateReadContext: async () => {},
      },
      workBudget,
    );
    scope.chapters.set('ch-1', { episodeId: 'target', ordinal: 0, targetPreEdit: false });
    const work = {
      namespace: 'project' as const,
      registryId: f.projectId,
      workId: f.context.workId,
    };
    const obs = observeSourceLive(
      f.projectPath,
      { work, domain: 'project-document', sourceId: 'project.yaml' },
      childAbort.signal,
    );
    if (!obs.ok) throw new Error('obs-failed');
    expect(await scope.qualifyRefs([obs.observation.ref])).toBe(true);
    scope.pinWorldSelection(
      'SELECT project_id FROM projects WHERE project_id = ?',
      [f.projectId],
      [{ project_id: f.projectId }],
    );
    getDb()
      .prepare(
        `INSERT INTO closure_world_generation
         (project_id, episode_id, generation, status, zero_event, axis_outcomes_json, basis_json, recipe_json, withdrawn_slice_count, amendments_preserved, detail, created_at_ms)
         VALUES (?, 'target', 1, 'published', 1, ?, ?, ?, 0, 0, NULL, ?)`,
      )
      .run(
        f.projectId,
        JSON.stringify({ state: 'ok', cognitive: 'ok', relational: 'ok' }),
        JSON.stringify({
          sourceRefs: [obs.observation.ref],
          draftSha256: 'a'.repeat(64),
        }),
        JSON.stringify({
          taskType: 'extraction',
          detail: { purpose: 'source-update' },
        }),
        Date.now(),
      );
    let pubSourcesChecked = 0;
    const actualTime = await readAcceptedPatchTimes({
      scope,
      work: workBudget,
      readAcceptedPublication: async (_sel, orig, finalRead) => {
        finalRead(
          () => {
            orig.signal.throwIfAborted();
            orig.work.charge('sourceReads');
          },
          () => {
            pubSourcesChecked += 1;
            orig.signal.throwIfAborted();
            orig.work.charge('sourceReads');
          },
        );
        return {
          episodeId: 'target',
          generation: 1,
          product: obs.observation.ref,
          publication: { occurrenceKey: 'occ-1' },
          sourceAnnotations: [],
        } as never;
      },
      assertOriginal: async () => {},
    });
    const vs = await captureVectorSource(f.projectId, [], undefined, {
      includeProjectDocument: true,
    });
    getDb()
      .prepare(
        `INSERT OR REPLACE INTO closure_entry
         (entry_id, project_id, source_kind, entry_type, name, body_text, visibility, source_proof_json, updated_at)
         VALUES (?, ?, 'setting_card', 'character', 'GuardTest', 'body', 'public', ?, ?)`,
      )
      .run(
        'entry-cli-guard',
        f.projectId,
        JSON.stringify({
          work: vs.work,
          projectPath: vs.projectPath,
          refs: vs.refs,
          derived: vs.derived,
        }),
        Date.now(),
      );
    const reads: Array<{ id: string; proof: string; assertCurrent: (s?: AbortSignal) => void }> =
      [];
    expect(
      await qualifyWriterEntries('entry', ['entry-cli-guard'], childAbort.signal, (r) =>
        reads.push(r),
      ),
    ).toEqual(['entry-cli-guard']);
    let storyArchiveGuard: (() => void) | undefined;
    await searchClosure(f.projectId, 'GuardTest', {
      eligibleEntryIds: ['entry-cli-guard'],
      signal: childAbort.signal,
      onArchiveSelection: (_b, guard) => void (storyArchiveGuard = guard),
    });
    expect(storyArchiveGuard).toBeTypeOf('function');
    const craftCtx: Parameters<typeof queryCraftHandler>[0] = {
      projectDir: f.projectPath,
      sessionId: f.op.sessionId,
      params: { query: 'craft-cli-guard' },
      abort: childAbort.signal,
      readContext: f.context,
      validateReadContext: async () => {},
    };
    const craftRes = await queryCraftHandler(craftCtx);
    expect(craftRes.metadata?.researchArchiveRead).toBeTruthy();
    expect(craftCtx.assertSourceOccurrenceDelivery).toBeTypeOf('function');
    const settled = await withSettledAbortScope(childAbort.signal, async (s) => s);
    closeChildTurn(childAbort);

    const beforeReads = workBudget.work.sourceReads;
    expect(() => scope.assertArchiveSourcesCurrent()).not.toThrow();
    expect(() => actualTime.assertSourcesCurrent()).not.toThrow();
    expect(pubSourcesChecked).toBe(1);
    expect(workBudget.work.sourceReads).toBeGreaterThan(beforeReads);
    expect(() => reads[0]!.assertCurrent()).not.toThrow();
    expect(() => storyArchiveGuard!()).not.toThrow();
    expect(() => craftCtx.assertSourceOccurrenceDelivery!()).not.toThrow();
    expect(settled.aborted).toBe(false);

    expect(() => scope.assertSourcesCurrent()).toThrow(/native outer owner ended/);
    expect(() => actualTime.assertCurrent()).toThrow(/native outer owner ended/);
    expect(() => scope.assertArchiveSourcesCurrent(childAbort.signal)).toThrow(
      /native outer owner ended/,
    );
    expect(() => reads[0]!.assertCurrent(childAbort.signal)).toThrow(/native outer owner ended/);
    await expect(queryCraftHandler(craftCtx)).rejects.toThrow(/native outer owner ended/);
    expect(() =>
      assertMentionSnapshotCurrent(f.projectId, f.projectPath, 'target', '{}', childAbort.signal),
    ).toThrow();
    expect(() =>
      assertMentionSnapshotCurrent(f.projectId, f.projectPath, 'target', '{}', undefined),
    ).not.toThrow(/native outer owner ended/);

    const yamlPath = path.join(f.projectPath, 'project.yaml');
    writeFileSync(yamlPath, `${readFileSync(yamlPath, 'utf8')}\n# tampered\n`, 'utf8');
    expect(() => scope.assertArchiveSourcesCurrent()).toThrow(/read-source-changed/);
    expect(() => actualTime.assertSourcesCurrent()).toThrow(
      /read-ordinal-registration-source-changed|read-source-changed/,
    );
    expect(() => reads[0]!.assertCurrent()).toThrow(/archive-entry-source-changed/);
    expect(() => storyArchiveGuard!()).toThrow(/archive-entry-source-changed/);

    const f2 = await createCliLifecycleFixture();
    f2.armOuterCancel();
    await f2.observer.run(async () => {
      await expect(f2.runChild('research', true, new AbortController())).rejects.toThrow(
        /outer write_chapter cancelled/,
      );
      await expect(f2.sealResearch()).rejects.toThrow(/outer write_chapter cancelled/);
    });
  });
});
