import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  type ModelRef,
  type NativeReadContext,
  type PiNativeChildInput,
  type ResearchBrief,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
const observed = vi.hoisted(() => ({ runtime: undefined as ClosurePiDurableRuntime | undefined }));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'text',
    }),
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await actual.openClosurePiDurableRuntime(options);
      observed.runtime = runtime;
      return runtime;
    },
  };
});
// Test instrumentation of the actual qualified producer boundary, pending the
// Task4-owned hook. It preserves the real response and real synchronous guard;
// it supplies no canned descriptor, receipt, native row or successful result.
vi.mock('../../main/ipc/toolHandlers/researchArchiveRead', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../main/ipc/toolHandlers/researchArchiveRead')>();
  const native = await import('@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest');
  return {
    ...actual,
    researchArchiveRead: (...args: Parameters<typeof actual.researchArchiveRead>) => {
      const result = actual.researchArchiveRead(...args);
      native.bindNativeResearchQueryResult(args[1], args[0].params, result, args[5]);
      return result;
    },
  };
});
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { registry } from '../../../../agent/src/tool/registry';
import { buildAmmoText, fetchAmmoViaTools } from '../../../../agent/src/nodes/research-verifier';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { queryArcHandler } from '../../main/ipc/toolHandlers/arcLedgerHandlers';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import {
  NativeResearchManifestCapture,
  observeNativeResearchDelivery,
  observeNativeResearchPreparedAmmo,
  observeNativeResearchQuery,
  readNativeResearchManifest,
  type NativeResearchManifestLocator,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';

const hosts: ClosureDialogueHost[] = [];
afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
  observed.runtime = undefined;
});
const brief: ResearchBrief = {
  plan: 'Actual native research',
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
const model = { keyId: 'owned', modelId: 'bounded' };
const hash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));

async function fixture() {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'native-manifest-'));
  allowPath(projectPath);
  const doc = createEmptyProjectDocument('Manifest native fixture', 'novel');
  doc.episode_outlines = [
    { id: 'target', index: 0, title: 'Target' },
  ] as typeof doc.episode_outlines;
  saveProject(projectPath, doc);
  mkdirSync(path.join(projectPath, 'chapters'));
  ensureProject({
    name: 'Manifest native fixture',
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  setTaskSlotResolver(() => ({ ...model, thinking: 'off' }));
  const operation = { projectPath, sessionId: 'original', originalRequestId: 'request-A' };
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
  const question = { question: 'Choose exact research scope', readContextChoices: choices };
  const tool = {
    id: 'query_arc',
    description: 'Read actual arc registry',
    parametersJson: { type: 'object' },
  };
  const tools = ['ask_author', 'write_chapter'].map((id) => ({
    id,
    description: id,
    parametersJson: { type: 'object' },
  }));
  let phase: 'parent' | 'research' | 'verify' | 'later' = 'parent',
    parentCalls = 0,
    childCalls = 0,
    query = false;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      const parentQuestion = phase === 'parent' && parentCalls++ === 0;
      const researchQuery = phase === 'research' && query && childCalls++ === 0;
      return {
        model: model.modelId,
        text:
          parentQuestion || researchQuery
            ? ''
            : phase === 'research'
              ? JSON.stringify(brief) + '\n<RESEARCH_BRIEF_READY>'
              : phase === 'verify'
                ? JSON.stringify(verdict) + '\n<VERIFICATION_VERDICT_READY>'
                : 'Completed native original',
        finishReason: parentQuestion || researchQuery ? 'tool_use' : 'stop',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        ...(parentQuestion
          ? { toolCalls: [{ id: 'ask', name: 'ask_author', arguments: JSON.stringify(question) }] }
          : researchQuery
            ? { toolCalls: [{ id: 'actual-query', name: 'query_arc', arguments: '{}' }] }
            : {}),
      };
    },
  });
  gateway.setModelHardLimits(model.keyId, model.modelId, {
    version: 1,
    provenance: 'manifest-owned-native-fixture',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
  });
  hosts.push(host);
  const capture = captureNativeAuthorOperation(
    {
      projectPath,
      permissionMode: 'discussion',
      tools,
      roleToolCandidates: { 'writer-selfcheck': [tool] },
    },
    { planId: 'owned' },
    () => ({ ceilingTokens: 100000 }),
  );
  if (!capture) throw new Error('genuine original capture required');
  captureNativeOrdinarySource(capture, projectPath);
  const first = await host.ports.runNativeTurn(
    {
      ...operation,
      requestId: operation.originalRequestId,
      userContent: 'Prepare actual research scope',
      permissionMode: 'discussion',
      modelRef: model,
      tools,
      operationCapture: capture,
      runPlan: { planId: 'owned' },
      maxRounds: 3,
      abort: new AbortController().signal,
      onEvent: () => {},
    },
    async (call) => {
      const published = await host.ports.publishNativeReadContextQuestion!({
        operation,
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: call.sourceMessageId,
          callIndex: call.callIndex,
          callId: call.callId,
          toolName: call.toolName,
        },
        params: call.args,
        questionId: 'manifest-scope',
        choices,
      });
      const answer = {
        kind: 'candidate' as const,
        index: 0,
        text: published.candidates[0].headline,
      };
      await host.ports.answerNativeReadContextQuestion!({
        projectPath,
        sessionId: operation.sessionId,
        ref: published.ref,
        answer,
      });
      return { output: 'Selected scope', metadata: { authorAnswer: answer } };
    },
  );
  expect(first).toMatchObject({ status: 'completed' });
  const resolution = await host.ports.readNativeReadContext!({ ...operation, source: 'ordinary' });
  if (resolution.status !== 'qualified') throw new Error(resolution.reason);
  const context = resolution.context,
    original = host.captureOriginalRequestBookend(operation);
  const sourceValidator = await createNativeChapterSourceValidator({
    projectPath,
    operation,
    readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
    readReceipts: host.ports.readNativeOperationSourceReceipts!,
  });
  const scopeRows = () =>
    withNativeReadonlySnapshot(projectPath, (tx) =>
      [context.binding!.question.entryId, context.binding!.answerEntryId].map(
        (id) =>
          tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', Number(id))
            ?.record,
      ),
    );
  const scopeSnapshot = scopeRows(),
    work = resolveProjectWorkIdentity(projectPath),
    contextSnapshot = hash(context);
  const assertContextCurrent = (actual: NativeReadContext = context) => {
    original.assertCurrent();
    if (
      hash(actual) !== contextSnapshot ||
      hash(scopeRows()) !== hash(scopeSnapshot) ||
      hash(resolveProjectWorkIdentity(projectPath)) !== hash(work)
    )
      throw new Error('actual-read-context-changed');
  };
  const observer = new NativeResearchManifestCapture(original, context, assertContextCurrent);
  const guards = { assertContextCurrent, captureOriginal: host.captureOriginalRequestBookend };
  const actualRead = async (params: Record<string, unknown>) => {
    const result = await queryArcHandler({
      projectDir: projectPath,
      sessionId: operation.sessionId,
      params,
      abort: new AbortController().signal,
      readContext: context,
      validateReadContext: async () => {
        const current = await host.ports.readNativeReadContext!({
          ...operation,
          source: 'ordinary',
        });
        if (
          current.status !== 'qualified' ||
          current.context.contextSha256 !== context.contextSha256
        )
          throw new Error('native-read-context-changed');
      },
    });
    if (!result.metadata?.researchArchiveRead)
      throw new Error('actual-qualified-producer-missing:' + JSON.stringify(result));
    return result;
  };
  registry.register({
    id: 'query_arc',
    description: 'Actual prepared arc read',
    parameters: (await import('zod')).z.object({}),
    execute: (params) => observeNativeResearchQuery('query_arc', params, () => actualRead(params)),
  });
  let childSequence = 0,
    preparedPrefix = '',
    previous: PiNativeChildInput['contextContinuation'];
  const child = async (
    kind: 'research' | 'verify',
    reads = false,
    includePrepared = true,
    owner = { operation, sourceValidator },
    continuePrevious = false,
  ) => {
    phase = kind;
    query = reads;
    childCalls = 0;
    childSequence++;
    if (continuePrevious && !previous) throw new Error('actual completed predecessor required');
    const input: PiNativeChildInput = {
      projectPath,
      parentSessionId: owner.operation.sessionId,
      childSessionId: `manifest-child-${childSequence}`,
      requestId: `phase-${childSequence}`,
      role: 'writer-selfcheck',
      systemPrompt: 'Actual manifest phase',
      taskPrompt:
        kind === 'research'
          ? 'Produce actual research brief'
          : (includePrepared ? preparedPrefix : '') + 'Verify actual research and prepared ammo',
      tools: [tool],
      permissionMode: 'discussion',
      maxRounds: 3,
      abort: new AbortController().signal,
      ...(continuePrevious ? { contextContinuation: previous } : {}),
      operation: {
        ref: owner.operation,
        role: 'writer-selfcheck',
        source: 'chapter-chain',
        invocationKey: `manifest-phase-${childSequence}`,
        attempt: 1,
        validateSource: () => owner.sourceValidator.validateSource(),
      },
    };
    const result = await host.ports.runNativeChild(input, (call) =>
      actualRead(call.args as Record<string, unknown>),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    previous = { sessionId: input.childSessionId, requestId: input.requestId };
    return result;
  };
  const runtime = observed.runtime!;
  const sealResearch = () =>
    runtime.adapter.transactionSyncQueued((tx) => observer.sealResearchInTx(tx, brief));
  const sealVerified = () =>
    runtime.adapter.transactionSyncQueued((tx) =>
      observer.sealVerificationInTx(tx, { kind: 'pass', verdict }),
    );
  const prepare = async () => {
    const input = {
      brief,
      episodeId: 'target',
      chapterBrief: {},
      sceneGraph: { nodes: [], edges: [] },
      episodeOutlines: [],
    };
    const ammo = await observeNativeResearchPreparedAmmo(input, () =>
      fetchAmmoViaTools(projectPath, input),
    );
    const prefix = [{ content: buildAmmoText(ammo) }];
    observer.bindPreparedPrefix(ammo, prefix);
    preparedPrefix = prefix[0].content + '\n\n';
    return ammo;
  };
  const read = (locator: NativeResearchManifestLocator) =>
    readNativeResearchManifest(locator, guards);
  const later = async () => {
    phase = 'parent';
    parentCalls = 0;
    const operationB = { ...operation, originalRequestId: 'distinct-B' },
      abort = new AbortController();
    const ownCapture = captureNativeAuthorOperation(
      {
        projectPath,
        permissionMode: 'discussion',
        tools,
        roleToolCandidates: { 'writer-selfcheck': [tool] },
      },
      { planId: 'owned-B' },
      () => ({ ceilingTokens: 100000 }),
    );
    if (!ownCapture) throw new Error('genuine B capture required');
    captureNativeOrdinarySource(ownCapture, projectPath);
    expect(
      await host.ports.runNativeTurn(
        {
          ...operationB,
          requestId: operationB.originalRequestId,
          userContent: 'Independent later original with its own selected scope',
          permissionMode: 'discussion',
          modelRef: model,
          tools,
          operationCapture: ownCapture,
          runPlan: { planId: 'owned-B' },
          maxRounds: 3,
          abort: abort.signal,
          onEvent: () => {},
        },
        async (call) => {
          const published = await host.ports.publishNativeReadContextQuestion!({
            operation: operationB,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: call.sourceMessageId,
              callIndex: call.callIndex,
              callId: call.callId,
              toolName: call.toolName,
            },
            params: call.args,
            questionId: 'manifest-scope-B',
            choices,
          });
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: published.candidates[0].headline,
          };
          await host.ports.answerNativeReadContextQuestion!({
            projectPath,
            sessionId: operationB.sessionId,
            ref: published.ref,
            answer,
          });
          return { output: 'Selected B scope', metadata: { authorAnswer: answer } };
        },
      ),
    ).toMatchObject({ status: 'completed' });
    const resolved = await host.ports.readNativeReadContext!({ ...operationB, source: 'ordinary' });
    if (resolved.status !== 'qualified') throw new Error(resolved.reason);
    const contextB = resolved.context,
      originalB = host.captureOriginalRequestBookend(operationB);
    const sourceValidatorB = await createNativeChapterSourceValidator({
      projectPath,
      operation: operationB,
      readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
      readReceipts: host.ports.readNativeOperationSourceReceipts!,
    });
    const rows = () =>
      withNativeReadonlySnapshot(projectPath, (tx) =>
        [contextB.binding!.question.entryId, contextB.binding!.answerEntryId].map(
          (id) =>
            tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', Number(id))
              ?.record,
        ),
      );
    const frozenRows = hash(rows());
    const assertLive = () => {
      abort.signal.throwIfAborted();
      originalB.assertCurrent();
      if (
        hash(rows()) !== frozenRows ||
        hash(resolveProjectWorkIdentity(projectPath)) !== hash(work)
      )
        throw new Error('B-source-or-scope-changed');
    };
    const semantic = (value: NativeReadContext) => [
      value.projectPath,
      value.workId,
      value.target,
      value.h,
      value.t,
      value.pov,
    ];
    const assertCompatible = (historical: NativeReadContext) => {
      assertLive();
      if (hash(semantic(historical)) !== hash(semantic(contextB)))
        throw new Error('B-scope-incompatible');
    };
    return {
      operation: operationB,
      context: contextB,
      sourceValidator: sourceValidatorB,
      original: originalB,
      assertLive,
      abort,
      read: (locator: NativeResearchManifestLocator) =>
        readNativeResearchManifest(locator, {
          captureOriginal: host.captureOriginalRequestBookend,
          assertContextCurrent: assertCompatible,
        }),
    };
  };
  return {
    projectPath,
    operation,
    host,
    context,
    observer,
    guards,
    child,
    sealResearch,
    sealVerified,
    prepare,
    read,
    later,
    runtime,
  };
}

it('API05 exposes only qualified native research briefs for research-only and verified A-to-B reuse', async () => {
  const f = await fixture();
  const { research, full } = await f.observer.run(async () => {
    await f.child('research');
    const research = await f.sealResearch();
    await f.prepare();
    await f.child('verify');
    return { research, full: await f.sealVerified() };
  });
  const b = await f.later();
  expect(b.operation.originalRequestId).not.toBe(research.operation.originalRequestId);
  const researchProof = b.read(research),
    verifiedProof = b.read(full);
  expect(researchProof.disposition).toEqual({ coverage: 'research-only' });
  expect(verifiedProof.disposition).toMatchObject({ coverage: 'verified', outcome: 'pass' });
  expect(verifiedProof.dependencies.map((value) => value.toolId)).toEqual(['query_arc']);
  for (const proof of [researchProof, verifiedProof]) {
    expect(proof.brief).toEqual(brief);
    expect(Object.isFrozen(proof)).toBe(true);
    proof.assertCurrent();
  }
  const archiveCopy = { brief: structuredClone(researchProof.brief), native: research };
  archiveCopy.brief.plan = 'Editable archive replacement';
  researchProof.brief.plan = 'Caller-mutated projection copy';
  expect(verifiedProof.brief).toEqual(brief);
  expect(b.read(archiveCopy.native).brief).toEqual(brief);
  expect(b.read(archiveCopy.native).brief).not.toEqual(archiveCopy.brief);
  expect(b.read(full).brief).toEqual(brief);
  researchProof.assertCurrent();
  verifiedProof.assertCurrent();
  const phase = f.host.captureOriginalRequestBookend(research.phaseOperation);
  // Change only the actual accepted research answer after both qualified reads.
  // Existing native currentness must invalidate the research and inherited full proof.
  await f.runtime.adapter.transactionSyncQueued((tx) => {
    const producer = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', phase.original.taskId)!
        .record,
    );
    const id = producer.state.outcome.result.entryId;
    const entry = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', id)!.record,
    );
    entry.model[0].content = [
      {
        type: 'text',
        text:
          JSON.stringify({ ...brief, plan: 'Changed actual native answer' }) +
          '\n<RESEARCH_BRIEF_READY>',
      },
    ];
    tx.runSync('UPDATE entries SET record=? WHERE id=?', JSON.stringify(entry), id);
  });
  expect(() => researchProof.assertCurrent()).toThrow();
  expect(() => verifiedProof.assertCurrent()).toThrow();
  expect(() => b.read(research)).toThrow();
  expect(() => b.read(full)).toThrow();
}, 30000);

it('API03-NATIVE-01 refuses a second inherited system model before ancestry-only sealing', async () => {
  const f = await fixture();
  // This genuine ancestor completes outside the collector. Only its native
  // continuation is observed, so a root-delivery validator cannot mask the gap.
  await f.child('research');
  const ancestor = f.host.captureOriginalRequestBookend({
    projectPath: f.projectPath,
    sessionId: 'manifest-child-1',
    originalRequestId: 'phase-1',
  });
  await f.observer.run(async () => {
    await f.child('research', false, true, undefined, true);
    // Mutation is after the host accepted/delivered the real continuation, but
    // before its first seal. No successful native records are fabricated.
    await f.runtime.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ id: number; record: string }>(
        "SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.system'",
        Number(ancestor.original.conversationId),
      )!;
      const system = JSON.parse(row.record);
      expect(system.model).toHaveLength(1);
      system.model.push({ ...system.model[0] });
      tx.runSync('UPDATE entries SET record=? WHERE id=?', JSON.stringify(system), row.id);
    });
    await expect(f.sealResearch()).rejects.toThrow(/native-system-unavailable/);
  });
}, 30000);

it('genuine native zero research permits brief resume without a verification grant; actual default ammo closes full proof', async () => {
  const f = await fixture();
  const full = await f.observer.run(async () => {
    await f.child('research');
    const research = await f.sealResearch();
    expect(f.read(research)).toMatchObject({
      disposition: { coverage: 'research-only' },
      dependencies: [],
      prepared: [],
    });
    await f.prepare();
    await f.child('verify');
    return f.sealVerified();
  });
  const proof = f.read(full);
  expect(proof.disposition).toMatchObject({ coverage: 'verified', outcome: 'pass' });
  expect(proof.dependencies.map((value) => value.toolId)).toEqual(['query_arc']);
  expect(proof.prepared).toHaveLength(1);
  expect(proof.prepared[0].input).toMatchObject({ episodeId: 'target' });
  expect(proof.modelInputs.map((value) => value.purpose)).toEqual(['research', 'verification']);
  expect(proof.modelInputs[0].userContent).toBe('Produce actual research brief');
  expect(proof.modelInputs[0].systems).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: 'system',
        sections: expect.objectContaining({
          instructions: expect.stringContaining('Actual manifest phase'),
        }),
        toolsAdded: expect.any(Array),
      }),
    ]),
  );
  await f.later();
  proof.assertCurrent();
  expect(f.read(full).dependencies).toEqual(proof.dependencies);
}, 30000);

it('reopens completed A for a distinct genuinely scoped B with equal actual native inputs; B cancellation stays separate', async () => {
  const f = await fixture(),
    a = await f.observer.run(async () => {
      await f.child('research');
      return f.sealResearch();
    });
  const b = await f.later();
  expect(b.operation.originalRequestId).not.toBe(a.operation.originalRequestId);
  expect(b.context.contextSha256).not.toBe(f.context.contextSha256);
  const historical = b.read(a);
  historical.assertCurrent();
  const captureB = new NativeResearchManifestCapture(b.original, b.context, b.assertLive);
  const current = await captureB.run(async () => {
    await f.child('research', false, true, b);
    return f.runtime.adapter.transactionSyncQueued((tx) => captureB.sealResearchInTx(tx, brief));
  });
  const selectedInputs = (proof: ReturnType<typeof readNativeResearchManifest>) =>
    proof.modelInputs.map(({ userContent, systems, model: assignment, controls }) => {
      const actual = controls as Record<string, unknown>;
      // Native storage time is provenance, not part of the model request recipe.
      const operands = systems.map((system) => {
        const { timestamp: _timestamp, ...input } = system as Record<string, unknown>;
        return input;
      });
      return {
        userContent,
        systems: operands,
        assignment,
        modelRef: actual.modelRef,
        generation: actual.generation,
        thinkingLevel: actual.thinkingLevel,
        toolManifest: actual.toolManifest,
      };
    });
  expect(selectedInputs(b.read(current))).toEqual(selectedInputs(historical));
  writeFileSync(path.join(f.projectPath, 'outside-used-inputs.txt'), 'unrelated local note');
  historical.assertCurrent();
  b.abort.abort();
  expect(() => historical.assertCurrent()).toThrow();
  f.read(a).assertCurrent(); // Historical A was never reactivated or impersonated.
}, 30000);

it('refuses full proof when genuine default ammo was never consumed by the verifier child', async () => {
  const f = await fixture();
  await f.observer.run(async () => {
    await f.child('research');
    await f.sealResearch();
    await f.prepare();
    await f.child('verify', false, false);
    await expect(f.sealVerified()).rejects.toThrow(/prepared-input-unmatched/);
  });
}, 30000);

it('API02-NATIVE-01 refuses a verdict from an unrelated second verifier child', async () => {
  const f = await fixture();
  await f.observer.run(async () => {
    await f.child('research');
    await f.sealResearch();
    await f.prepare();
    await f.child('verify');
    await f.child('verify', false, false);
    await expect(f.sealVerified()).rejects.toThrow(/prepared-input-unmatched/);
  });
}, 30000);

it('API02-NATIVE-02 refuses fresh reopen after stripping the genuine default direct query manifest', async () => {
  const f = await fixture(),
    locator = await f.observer.run(async () => {
      await f.child('research');
      await f.sealResearch();
      await f.prepare();
      await f.child('verify');
      return f.sealVerified();
    });
  expect(f.read(locator)).toMatchObject({
    disposition: { coverage: 'verified', outcome: 'pass' },
    dependencies: [expect.objectContaining({ toolId: 'query_arc' })],
  });
  await f.runtime.adapter.transactionSyncQueued((tx) => {
    const phase = f.host.captureOriginalRequestBookend(locator.phaseOperation);
    const task = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', phase.original.taskId)!
        .record,
    );
    task.memos['closure.research-manifest'].reads = [];
    tx.runSync('UPDATE tasks SET record=? WHERE id=?', JSON.stringify(task), phase.original.taskId);
  });
  expect(() => f.read(locator)).toThrow(/prepared-reads-incomplete/);
}, 30000);

it('API02-NATIVE-01 accepts actual native retry continuations consuming the original preparation; cutoff drift refuses', async () => {
  const f = await fixture(),
    locator = await f.observer.run(async () => {
      await f.child('research');
      await f.sealResearch();
      await f.prepare();
      await f.child('verify');
      await f.child('verify', false, false, undefined, true);
      await f.child('verify', false, false, undefined, true);
      return f.sealVerified();
    });
  const proof = f.read(locator),
    source = f.host.captureOriginalRequestBookend({
      projectPath: f.projectPath,
      sessionId: 'manifest-child-2',
      originalRequestId: 'phase-2',
    });
  expect(proof.disposition).toMatchObject({ coverage: 'verified', outcome: 'pass' });
  expect(proof.prepared[0].inputEntryId).toBe(source.original.inputEntryId);
  expect(proof.prepared[0].directReads).toEqual([0]);
  expect(proof.modelInputs.filter((input) => input.purpose === 'verification')).toHaveLength(3);
  expect(proof.dependencies.map((value) => value.toolId)).toEqual(['query_arc']);
  proof.assertCurrent();
  await f.runtime.adapter.transactionSyncQueued((tx) => {
    const phase = f.host.captureOriginalRequestBookend(locator.phaseOperation);
    const row = tx.getSync<{ record: string }>(
      'SELECT record FROM conversations WHERE id=?',
      Number(phase.original.conversationId),
    )!;
    const conversation = JSON.parse(row.record);
    conversation.parent.at--;
    tx.runSync(
      'UPDATE conversations SET record=? WHERE id=?',
      JSON.stringify(conversation),
      Number(phase.original.conversationId),
    );
  });
  expect(() => proof.assertCurrent()).toThrow();
  expect(() => f.read(locator)).toThrow();
}, 30000);

it('API02-NATIVE-01 fresh reopen refuses rebinding preparation to an unrelated earlier child', async () => {
  const f = await fixture(),
    locator = await f.observer.run(async () => {
      await f.child('research');
      await f.sealResearch();
      await f.prepare();
      await f.child('verify');
      await f.child('verify');
      return f.sealVerified();
    });
  expect(f.read(locator).disposition).toMatchObject({ coverage: 'verified', outcome: 'pass' });
  await f.runtime.adapter.transactionSyncQueued((tx) => {
    const phase = f.host.captureOriginalRequestBookend(locator.phaseOperation);
    const task = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', phase.original.taskId)!
        .record,
    );
    const memo = task.memos['closure.research-manifest'];
    memo.prepared[0].inputEntryId = memo.deliveries.at(-2).inputEntryId;
    tx.runSync('UPDATE tasks SET record=? WHERE id=?', JSON.stringify(task), phase.original.taskId);
  });
  expect(() => f.read(locator)).toThrow(/prepared-input-unmatched/);
}, 30000);

it.each(['stripped', 'missing'] as const)(
  'API02-NATIVE-02 refuses %s closed preparation membership instead of inventing zero',
  async (kind) => {
    const f = await fixture(),
      locator = await f.observer.run(async () => {
        await f.child('research');
        await f.sealResearch();
        await f.prepare();
        await f.child('verify');
        return f.sealVerified();
      });
    await f.runtime.adapter.transactionSyncQueued((tx) => {
      const phase = f.host.captureOriginalRequestBookend(locator.phaseOperation);
      const task = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id=?',
          phase.original.taskId,
        )!.record,
      );
      const prepared = task.memos['closure.research-manifest'].prepared[0];
      if (kind === 'stripped') prepared.directReads = [];
      else delete prepared.directReads;
      tx.runSync(
        'UPDATE tasks SET record=? WHERE id=?',
        JSON.stringify(task),
        phase.original.taskId,
      );
    });
    expect(() => f.read(locator)).toThrow(/prepared-reads-incomplete/);
  },
  30000,
);

it('retains the complete actual native query set independently of a stripped caller list', async () => {
  const f = await fixture(),
    locator = await f.observer.run(async () => {
      await f.child('research', true);
      return f.sealResearch();
    });
  const callerArchive = { dependencies: [], verified: true, native: locator };
  const proof = f.read(callerArchive.native);
  expect(proof.dependencies).toHaveLength(1);
  expect(proof.disposition).toEqual({ coverage: 'research-only' });
  await f.runtime.adapter.transactionSyncQueued((tx) => {
    const phase = f.host.captureOriginalRequestBookend(locator.phaseOperation),
      row = tx.getSync<{ record: string }>(
        'SELECT record FROM tasks WHERE id=?',
        phase.original.taskId,
      )!;
    const task = JSON.parse(row.record);
    task.memos['closure.research-manifest'].reads = [];
    tx.runSync('UPDATE tasks SET record=? WHERE id=?', JSON.stringify(task), phase.original.taskId);
  });
  expect(() => f.read(locator)).toThrow(/query-set-incomplete/);
}, 30000);

it.each(['degraded', 'missing-verdict'] as const)(
  'a %s verifier retains only the genuine research locator',
  async (kind) => {
    const f = await fixture();
    await f.observer.run(async () => {
      await f.child('research');
      const research = await f.sealResearch();
      const preserved = await f.runtime.adapter.transactionSyncQueued((tx) =>
        f.observer.sealVerificationInTx(
          tx,
          kind === 'degraded' ? { kind: 'pass', degraded: true, verdict } : { kind: 'pass' },
        ),
      );
      expect(preserved).toEqual(research);
      expect(f.read(preserved).disposition.coverage).toBe('research-only');
    });
  },
  30000,
);

it.each(['original', 'phase', 'answer', 'scope', 'source', 'model-input', 'permission'] as const)(
  'refuses actual %s drift at final delivery',
  async (kind) => {
    const f = await fixture(),
      locator = await f.observer.run(async () => {
        await f.child('research');
        return f.sealResearch();
      });
    const proof = f.read(locator),
      phase = f.host.captureOriginalRequestBookend(locator.phaseOperation),
      original = f.host.captureOriginalRequestBookend(f.operation);
    if (kind === 'source')
      writeFileSync(path.join(f.projectPath, 'project.yaml'), 'actual project source replaced');
    else
      await f.runtime.adapter.transactionSyncQueued((tx) => {
        if (kind === 'permission')
          tx.runSync(
            "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation' AND scope_id=?",
            original.original.conversationId,
          );
        else if (kind === 'model-input') {
          const row = tx.getSync<{ id: number; record: string }>(
            "SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.system'",
            Number(phase.original.conversationId),
          )!;
          const system = JSON.parse(row.record);
          system.model[0].sections.instructions =
            '<instructions>\nChanged actual research recipe\n</instructions>';
          tx.runSync('UPDATE entries SET record=? WHERE id=?', JSON.stringify(system), row.id);
        } else if (kind === 'phase') {
          const row = tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            phase.original.conversationId,
            locator.phaseOperation.originalRequestId,
          )!;
          const binding = JSON.parse(row.binding_json);
          binding.authority.revisions['closure.operation-call-key'] = 'foreign-phase';
          tx.runSync(
            'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
            JSON.stringify(binding),
            phase.original.conversationId,
            locator.phaseOperation.originalRequestId,
          );
        } else {
          const producer = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM tasks WHERE id=?',
              phase.original.taskId,
            )!.record,
          );
          const id =
            kind === 'original'
              ? original.original.inputEntryId
              : kind === 'scope'
                ? Number(f.context.binding!.answerEntryId)
                : producer.state.outcome.result.entryId;
          const row = tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', id)!;
          const entry = JSON.parse(row.record);
          entry.id++;
          tx.runSync('UPDATE entries SET record=? WHERE id=?', JSON.stringify(entry), id);
        }
      });
    expect(() => proof.assertCurrent()).toThrow();
  },
  30000,
);
