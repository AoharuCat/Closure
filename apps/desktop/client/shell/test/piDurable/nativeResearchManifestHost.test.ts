import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import type {
  ModelRef,
  NativeReadContext,
  PiNativeChildInput,
  PiNativeOperationRef,
  PiNativeResearchManifestCapture,
  PiNativeResearchManifestLocator,
  PiNativeToolCall,
  ResearchBrief,
  VerificationVerdict,
} from '@closure/shared-contracts';
const physicalTarget = vi.hoisted(() => ({
  protocol: 'openai-compatible' as 'openai-compatible' | 'anthropic-compatible',
  baseUrl: 'https://physical.invalid/v1',
  defaultTemperature: undefined as number | undefined,
  extraBody: undefined as Record<string, unknown> | undefined,
}));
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
      ...physicalTarget,
      apiKey: 'synthetic-not-a-real-key',
      capability: 'text',
      limits: { contextWindow: 32768, maxOutputTokens: 4096 },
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
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { registry } from '../../../../agent/src/tool/registry';
import { buildAmmoText, fetchAmmoViaTools } from '../../../../agent/src/nodes/research-verifier';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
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
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { researchArchiveDependencySchema } from '@closure/shared-contracts/server';
import { researchArchiveDependencySchema as agentDependencySchema } from '../../../../agent/src/nodes/research-archive-dependencies';

const hosts: ClosureDialogueHost[] = [],
  roots: string[] = [];
afterEach(async () => {
  physicalTarget.protocol = 'openai-compatible';
  physicalTarget.baseUrl = 'https://physical.invalid/v1';
  physicalTarget.defaultTemperature = undefined;
  physicalTarget.extraBody = undefined;
  setTaskSlotResolver(undefined);
  registry.__clearForTest();
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
  while (roots.length) {
    const root = roots.pop()!;
    revokePath(root);
    rmSync(root, { recursive: true, force: true });
  }
});
const model = { keyId: 'owned', modelId: 'bounded' };
const brief: ResearchBrief = {
  plan: 'Actual native host research',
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
const occurrence = (call: PiNativeToolCall) => ({
  kind: 'live-tool' as const,
  sourceMessageId: call.sourceMessageId,
  callIndex: call.callIndex,
  callId: call.callId,
  toolName: call.toolName,
});
const describe = (error: unknown): string =>
  error instanceof Error
    ? error.message + (error.cause === undefined ? '' : ' <- ' + describe(error.cause))
    : String(error);

async function fixture(
  physical = false,
  unknownUsage = false,
  onChildTool?: (input: PiNativeChildInput, call: PiNativeToolCall) => Promise<void>,
  childSource?: { validate: () => Promise<void>; expectedStatus: 'aborted' },
) {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'manifest-host-'));
  roots.push(projectPath);
  allowPath(projectPath);
  const doc = createEmptyProjectDocument('Actual manifest host', 'novel');
  doc.episode_outlines = [
    { id: 'target', index: 0, title: 'Target' },
  ] as typeof doc.episode_outlines;
  saveProject(projectPath, doc);
  mkdirSync(path.join(projectPath, 'chapters'));
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  let roleModel = { ...model };
  setTaskSlotResolver(() => ({ ...roleModel, thinking: 'off' }));
  registry.__clearForTest();
  const tools = ['ask_author', 'write_chapter'].map((id) => ({
    id,
    description: id,
    parametersJson: { type: 'object' },
  }));
  const queryTool = {
    id: 'query_arc',
    description: 'Actual qualified arc read',
    parametersJson: { type: 'object' },
  };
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
  let phase: 'parent' | 'local' | 'research' | 'verify' = 'parent',
    parentStep = 0,
    childStep = 0,
    query = false,
    sequence = 0;
  const wires: { url: string; body: Record<string, unknown> }[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      const tool = phase === 'parent' && parentStep++ < 2;
      const childQuery = phase === 'research' && query && childStep++ === 0;
      const response: import('@closure/shared-contracts').TextGenerationResponse = {
        model: model.modelId,
        text:
          tool || childQuery
            ? ''
            : phase === 'research'
              ? JSON.stringify(brief) + '\n<RESEARCH_BRIEF_READY>'
              : phase === 'verify'
                ? JSON.stringify(verdict) + '\n<VERIFICATION_VERDICT_READY>'
                : 'Actual writer completed',
        finishReason: tool || childQuery ? 'tool_use' : 'stop',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        ...(tool
          ? {
              toolCalls: [
                {
                  id: parentStep === 1 ? 'ask' : 'write',
                  name: parentStep === 1 ? 'ask_author' : 'write_chapter',
                  arguments: JSON.stringify(parentStep === 1 ? question : { episodeId: 'target' }),
                },
              ],
            }
          : childQuery
            ? { toolCalls: [{ id: 'actual-query', name: 'query_arc', arguments: '{}' }] }
            : {}),
      };
      if (!physical || phase === 'parent' || phase === 'local') return response;
      return generatePiTextAttempt(
        {
          ...call.payload.ref,
          ...physicalTarget,
          apiKey: 'synthetic-not-a-real-key',
          capability: 'text',
          limits: { contextWindow: 32768, maxOutputTokens: 4096 },
        },
        call.payload.request,
        {
          native: call.native,
          signal: call.signal,
          responseMode: call.responseMode,
          fetch: async (input, init) => {
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            wires.push({ url: String(input), body });
            const message = {
              role: 'assistant',
              content: response.text,
              ...(response.toolCalls
                ? {
                    tool_calls: response.toolCalls.map((c) => ({
                      id: c.id,
                      type: 'function',
                      function: { name: c.name, arguments: c.arguments },
                    })),
                  }
                : {}),
            };
            const finish = response.toolCalls ? 'tool_calls' : 'stop';
            if (body.stream) {
              const chunks = [
                {
                  id: 'offline',
                  object: 'chat.completion.chunk',
                  model: call.payload.ref.modelId,
                  choices: [{ index: 0, delta: message, finish_reason: null }],
                },
                {
                  id: 'offline',
                  object: 'chat.completion.chunk',
                  model: call.payload.ref.modelId,
                  choices: [{ index: 0, delta: {}, finish_reason: finish }],
                  ...(unknownUsage
                    ? {}
                    : { usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }),
                },
              ];
              return new Response(
                chunks.map((c) => 'data: ' + JSON.stringify(c) + '\n\n').join('') +
                  'data: [DONE]\n\n',
                { headers: { 'content-type': 'text/event-stream' } },
              );
            }
            return Response.json({
              id: 'offline',
              object: 'chat.completion',
              model: call.payload.ref.modelId,
              choices: [{ index: 0, message, finish_reason: finish }],
              ...(unknownUsage
                ? {}
                : { usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }),
            });
          },
        },
        call.onDelta,
      );
    },
  });
  for (const selected of [model, { keyId: 'default', modelId: 'default' }])
    gateway.setModelHardLimits(selected.keyId, selected.modelId, {
      version: 1,
      provenance: 'manifest-host-native-fixture',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  hosts.push(host);
  type Writer = Parameters<NonNullable<typeof host.ports.captureNativeResearchManifest>>[0];
  const run = async (
    requestId: string,
    execute: (
      capture: PiNativeResearchManifestCapture,
      context: NativeReadContext,
      child: (kind: 'research' | 'verify', reads?: boolean, prefix?: string) => Promise<void>,
      operation: PiNativeOperationRef,
      abort: AbortController,
    ) => Promise<void>,
    expectedStatus: 'completed' | 'aborted' | 'error' = 'completed',
  ) => {
    phase = 'parent';
    parentStep = 0;
    const operation = { projectPath, sessionId: 'original', originalRequestId: requestId },
      abort = new AbortController();
    const captured = captureNativeAuthorOperation(
      {
        projectPath,
        permissionMode: 'discussion',
        tools,
        roleToolCandidates: { 'writer-selfcheck': [queryTool] },
      },
      { planId: 'owned-' + requestId },
      () => ({ ceilingTokens: 1000000 }),
    );
    if (!captured) throw new Error('Actual original capture missing');
    captureNativeOrdinarySource(captured, projectPath);
    const errors: string[] = [];
    const result = await host.ports.runNativeTurn(
      {
        ...operation,
        requestId,
        userContent: 'Perform actual writer research',
        permissionMode: 'discussion',
        modelRef: model,
        tools,
        operationCapture: captured,
        runPlan: { planId: 'owned-' + requestId },
        maxRounds: 4,
        abort: abort.signal,
        onEvent: () => {},
      },
      async (call) => {
        try {
          if (call.toolName === 'ask_author') {
            const published = await host.ports.publishNativeReadContextQuestion!({
              operation,
              toolOccurrence: occurrence(call),
              params: call.args,
              questionId: 'manifest-scope-' + requestId,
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
            return { output: 'Exact author research scope', metadata: { authorAnswer: answer } };
          }
          const resolve = () =>
            host.ports.readNativeReadContext!({
              ...operation,
              source: 'ordinary',
              toolOccurrence: occurrence(call),
            });
          const selected = await resolve();
          if (selected.status !== 'qualified')
            throw new Error('genuine-context-' + selected.reason);
          const context = selected.context;
          // The actual chapter chain first binds a genuine local director original;
          // its later research children use that completed local original, while the
          // accepted author reading decision still belongs to the outer original.
          const parentSource = await createNativeChapterSourceValidator({
            projectPath,
            operation,
            readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
            readReceipts: host.ports.readNativeOperationSourceReceipts!,
          });
          let local: PiNativeOperationRef | undefined;
          phase = 'local';
          const director = await host.ports.runNativeChild(
            {
              projectPath,
              parentSessionId: operation.sessionId,
              childSessionId: 'local-' + requestId,
              requestId: 'local-request-' + requestId,
              role: 'director',
              systemPrompt: 'Actual chapter director',
              taskPrompt: 'Bind actual local chapter operation',
              tools: [],
              permissionMode: 'discussion',
              maxRounds: 2,
              abort: abort.signal,
              operation: {
                ref: operation,
                role: 'director',
                source: 'chapter-chain',
                invocationKey: `chapter:${operation.sessionId}:leaf:${call.sourceMessageId}:${call.callIndex}:${call.callId}`,
                attempt: 1,
                localRoot: true,
                toolOccurrence: occurrence(call),
                sourceRevisions: parentSource.sourceRevisions,
                validateSource: () => parentSource.validateSource(),
                onOperationBound: (ref) => {
                  local = ref;
                },
              },
            },
            async () => {
              throw new Error('director must not execute a tool');
            },
          );
          phase = 'parent';
          expect(director, JSON.stringify(director)).toMatchObject({ status: 'completed' });
          if (!local) throw new Error('actual local binding missing');
          const input: Writer = { operation: local, expectedContextSha256: context.contextSha256 };
          const capture = await host.ports.captureNativeResearchManifest!(input);
          const validateReadContext = async () => {
            const current = await resolve();
            if (
              current.status !== 'qualified' ||
              current.context.contextSha256 !== context.contextSha256
            )
              throw new Error('actual-read-context-changed');
          };
          const actualRead = async (params: Record<string, unknown>) => {
            const actual = await queryArcHandler({
              projectDir: projectPath,
              sessionId: operation.sessionId,
              params,
              abort: abort.signal,
              readContext: context,
              validateReadContext,
            });
            if (!actual.metadata?.researchArchiveRead)
              throw new Error('actual-qualified-producer-missing:' + JSON.stringify(actual));
            return actual;
          };
          registry.register({
            id: 'query_arc',
            description: 'Actual default ammo producer',
            parameters: z.object({}),
            execute: (params) => capture.query('query_arc', params, () => actualRead(params)),
          });
          const source = await createNativeChapterSourceValidator({
            projectPath,
            operation: local,
            readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
            readReceipts: host.ports.readNativeOperationSourceReceipts!,
          });
          const child = async (kind: 'research' | 'verify', reads = false, prefix = '') => {
            phase = kind;
            query = reads;
            childStep = 0;
            sequence++;
            const input: PiNativeChildInput = {
              projectPath,
              parentSessionId: operation.sessionId,
              childSessionId: 'manifest-child-' + sequence,
              requestId: 'phase-' + sequence,
              role: 'writer-selfcheck',
              systemPrompt: 'Actual manifest phase',
              taskPrompt:
                kind === 'research' ? 'Produce actual brief' : prefix + 'Verify actual research',
              tools: [queryTool],
              permissionMode: 'discussion',
              maxRounds: 3,
              abort: abort.signal,
              operation: {
                ref: local!,
                role: 'writer-selfcheck',
                source: 'chapter-chain',
                invocationKey: 'manifest-phase-' + sequence,
                attempt: 1,
                validateSource: childSource
                  ? async () => {
                      await source.validateSource();
                      await childSource.validate();
                    }
                  : () => source.validateSource(),
              },
            };
            const result = await host.ports.runNativeChild(input, async (childCall) => {
              await onChildTool?.(input, childCall);
              return actualRead(childCall.args as Record<string, unknown>);
            });
            phase = 'parent';
            expect(result, JSON.stringify(result)).toMatchObject({
              status: childSource?.expectedStatus ?? 'completed',
            });
          };
          await capture.run(() => execute(capture, context, child, local!, abort));
          return { output: 'Actual research phase sealed' };
        } catch (error) {
          errors.push(describe(error));
          phase = 'parent';
          return { output: errors.at(-1)!, isError: true };
        }
      },
    );
    expect(errors, JSON.stringify({ errors, result })).toEqual([]);
    expect(result, JSON.stringify(result)).toMatchObject({ status: expectedStatus });
    return operation;
  };
  return {
    host,
    projectPath,
    run,
    wires,
    assign(ref: ModelRef) {
      roleModel = { ...ref };
      gateway.setModelHardLimits(ref.keyId, ref.modelId, {
        version: 1,
        provenance: 'manifest-host-native-fixture',
        contextWindow: 32768,
        maxOutputTokens: 4096,
      });
    },
  };
}

it('native research host: real writer seals research and default verifier with native query/child observation', async () => {
  const f = await fixture();
  let research: PiNativeResearchManifestLocator | undefined,
    verified: PiNativeResearchManifestLocator | undefined;
  await f.run('A', async (capture, context, child) => {
    await child('research', true);
    research = await capture.sealResearch(brief);
    const briefProof = await f.host.ports.readNativeResearchManifest!(research);
    expect(briefProof.brief).toEqual(brief);
    expect(briefProof.disposition).toEqual({ coverage: 'research-only' });
    expect(briefProof.context.contextSha256).toBe(context.contextSha256);
    expect(briefProof.dependencies).toHaveLength(1);
    const input = {
      brief,
      episodeId: 'target',
      chapterBrief: {},
      sceneGraph: { nodes: [], edges: [] },
      episodeOutlines: [],
    };
    const ammo = await capture.prepare(input, () => fetchAmmoViaTools(f.projectPath, input));
    const prefix = [{ content: buildAmmoText(ammo) }];
    capture.bindPreparedPrefix(ammo, prefix);
    await child('verify', false, prefix[0].content + '\n\n');
    verified = await capture.sealVerification({ kind: 'pass', verdict });
    const proof = await f.host.ports.readNativeResearchManifest!(verified);
    expect(proof.brief).toEqual(brief);
    expect(proof.disposition).toMatchObject({ coverage: 'verified', outcome: 'pass' });
    expect(proof.prepared).toHaveLength(1);
    expect(proof.prepared[0].directReads).toHaveLength(1);
    expect(proof.prepared[0].inputEntryId).toBeDefined();
    expect(proof.modelInputs.map((i) => i.purpose)).toEqual(['research', 'verification']);
    proof.assertCurrent();
  });
  const historical = await f.host.ports.readNativeResearchManifest!(verified!);
  expect(historical.brief).toEqual(brief);
  historical.assertCurrent();
  // The same query/params appears once in the descriptor set, while the
  // prepared occurrence must still refer to its distinct second native read.
  expect(research).toBeDefined();
  expect(historical.dependencies).toHaveLength(1);
  expect(historical.prepared[0].directReads).toEqual([1]);
}, 30000);

it('native research host: genuine zero research resumes in distinct live writer without full verification', async () => {
  const f = await fixture(true);
  let locator: PiNativeResearchManifestLocator | undefined;
  let escaped: PiNativeResearchManifestCapture | undefined;
  await f.run('A', async (capture, _context, child) => {
    await child('research');
    locator = await capture.sealResearch(brief);
    escaped = capture;
  });
  expect(() => escaped!.reset()).toThrow(/native-research-writer-unavailable/);
  await f.run('B', async (capture, _context, child, operation) => {
    const tools = await f.host.ports.readNativeOperationRoleToolCandidates!({
      operation,
      role: 'writer-selfcheck',
    });
    const current = await capture.prepareModelOperands(tools);
    capture.resumeResearch(locator!, [current]);
    const proof = await f.host.ports.readNativeResearchManifest!(locator!);
    expect(proof.dependencies).toEqual([]);
    expect(proof.disposition).toEqual({ coverage: 'research-only' });
    expect(await capture.sealVerification({ kind: 'pass', degraded: true })).toEqual(locator);
    await child('research');
    const own = await capture.sealResearch(brief);
    expect(own.operation.originalRequestId).toBe('local-request-B');
    proof.assertCurrent();
  });
}, 30000);

it('native research host: absent writer scope and custom prepared DTO cannot create proof', async () => {
  const f = await fixture();
  expect(agentDependencySchema).toBe(researchArchiveDependencySchema);
  const registryPorts = (await import('../../main/runtime/piDurable/dialogueHostRegistry'))
    .nativeDialoguePorts;
  const missing = {
    projectPath: f.projectPath,
    sessionId: 'unsubmitted',
    originalRequestId: 'forged',
  };
  // A directly opened host is not a registry entry: the facade must neither
  // activate another owner nor redirect to one it does not already hold.
  await expect(
    registryPorts.readNativeResearchManifest!({ operation: missing, phaseOperation: missing }),
  ).rejects.toThrow('native-research-owner-unavailable');
  await expect(
    registryPorts.captureNativeResearchManifest!({
      operation: missing,
      expectedContextSha256: '0'.repeat(64),
    }),
  ).rejects.toThrow('native-research-owner-unavailable');
  await expect(
    f.host.ports.captureNativeResearchManifest!({
      operation: {
        projectPath: f.projectPath,
        sessionId: 'unsubmitted',
        originalRequestId: 'forged',
      },
      expectedContextSha256: '0'.repeat(64),
    }),
  ).rejects.toThrow(/native-research-writer-unavailable/);
  await f.run('A', async (capture, _context, child) => {
    await child('research');
    await capture.sealResearch(brief);
    expect(() =>
      capture.bindPreparedPrefix({ intervals: [], stagnantArcs: [], degradedReasons: [] }, [
        { content: 'caller DTO' },
      ]),
    ).toThrow(/prepared/);
  });
}, 30000);

it('native research host: actual originating cancel immediately vetoes B while historical A remains a read fact', async () => {
  const f = await fixture(true);
  let locator: PiNativeResearchManifestLocator | undefined;
  await f.run('A', async (capture, _context, child) => {
    await child('research');
    locator = await capture.sealResearch(brief);
  });
  const historical = await f.host.ports.readNativeResearchManifest!(locator!);
  await f.run(
    'B',
    async (capture, _context, child, operation, abort) => {
      const tools = await f.host.ports.readNativeOperationRoleToolCandidates!({
        operation,
        role: 'writer-selfcheck',
      });
      const current = await capture.prepareModelOperands(tools);
      capture.resumeResearch(locator!, [current]);
      await child('research');
      abort.abort(new Error('actual originating B Stop'));
      // No await/poll for Pi's asynchronous persisted abort mark.
      expect(() => capture.reset()).toThrow('native-original-request-cancelled');
      historical.assertCurrent();
    },
    'aborted',
  );
}, 30000);

it('native research host: original/context mismatch refuses and real project source drift vetoes sealing', async () => {
  const f = await fixture();
  await f.run(
    'A',
    async (capture, context, child, operation) => {
      await expect(
        f.host.ports.captureNativeResearchManifest!({
          operation: { ...operation, originalRequestId: 'unsubmitted' },
          expectedContextSha256: context.contextSha256,
        }),
      ).rejects.toThrow('native-operation-binding-corrupt');
      await expect(
        f.host.ports.captureNativeResearchManifest!({
          operation,
          expectedContextSha256: '0'.repeat(64),
        }),
      ).rejects.toThrow(/context/);
      await child('research');
      const document = loadProject(f.projectPath);
      if (!document) throw new Error('actual project missing');
      document.episode_outlines![0].title = 'Changed after actual child delivery';
      saveProject(f.projectPath, document);
      await expect(capture.sealResearch(brief)).rejects.toThrow(/context|source/);
    },
    'error',
  );
}, 30000);

it('native physical operands: actual A dispatch and distinct B preparation agree without another model call', async () => {
  const f = await fixture(true);
  let locator: PiNativeResearchManifestLocator | undefined;
  await f.run('physical-A', async (capture, _context, child) => {
    await child('research');
    locator = await capture.sealResearch(brief);
  });
  expect(f.wires).toHaveLength(1);
  const proof = await f.host.ports.readNativeResearchManifest!(locator!);
  expect(proof.modelInputs[0].physicalOperands).toHaveLength(1);
  const physical = proof.modelInputs[0].physicalOperands;
  if (!physical) throw new Error('actual physical producer absent');
  const retained = physical[0];
  expect(retained.target).toEqual({
    provider: 'owned',
    protocol: 'openai-compatible',
    endpoint: 'https://physical.invalid/v1/chat/completions',
    modelId: 'bounded',
  });
  expect(JSON.stringify(retained)).not.toContain('synthetic-not-a-real-key');
  await f.run('physical-B', async (capture, _context, _child, operation) => {
    const tools = await f.host.ports.readNativeOperationRoleToolCandidates!({
      operation,
      role: 'writer-selfcheck',
    });
    const current = await capture.prepareModelOperands(tools);
    expect(current.operands).toEqual(retained);
    current.assertCurrent();
    capture.resumeResearch(locator!, [current]);
    proof.assertCurrent();
  });
  expect(f.wires).toHaveLength(1);
  proof.assertCurrent();
}, 30000);

it('native physical operands: target generation and normalized tool changes refuse reuse', async () => {
  const f = await fixture(true);
  let locator: PiNativeResearchManifestLocator | undefined;
  await f.run('drift-A', async (capture, _context, child) => {
    await child('research');
    locator = await capture.sealResearch(brief);
  });
  await f.run('drift-B', async (capture, _context, _child, operation) => {
    const tools = await f.host.ports.readNativeOperationRoleToolCandidates!({
      operation,
      role: 'writer-selfcheck',
    });
    const current = await capture.prepareModelOperands(tools);
    capture.resumeResearch(locator!, [current]);
    expect(() =>
      capture.resumeResearch(locator!, [{ operands: current.operands, assertCurrent() {} }]),
    ).toThrow(/preparation-required/);
    physicalTarget.baseUrl = 'https://replacement.invalid/v1';
    expect(() => current.assertCurrent()).toThrow(/current-model-operands-changed/);
    {
      const changed = await capture.prepareModelOperands(tools);
      expect(() => capture.resumeResearch(locator!, [changed])).toThrow(
        /model-operands-incompatible/,
      );
    }
    physicalTarget.baseUrl = 'https://physical.invalid/v1';
    physicalTarget.protocol = 'anthropic-compatible';
    {
      const changed = await capture.prepareModelOperands(tools);
      expect(() => capture.resumeResearch(locator!, [changed])).toThrow(
        /model-operands-incompatible/,
      );
    }
    physicalTarget.protocol = 'openai-compatible';
    physicalTarget.defaultTemperature = 0.73;
    {
      const changed = await capture.prepareModelOperands(tools);
      expect(() => capture.resumeResearch(locator!, [changed])).toThrow(
        /model-operands-incompatible/,
      );
    }
    physicalTarget.defaultTemperature = undefined;
    {
      const changed = await capture.prepareModelOperands([]);
      expect(() => capture.resumeResearch(locator!, [changed])).toThrow(
        /model-operands-incompatible/,
      );
    }
    await expect(
      capture.prepareModelOperands([
        {
          ...tools[0],
          parametersJson: { type: 'object', properties: { changed: { type: 'string' } } },
        },
      ]),
    ).rejects.toThrow(/tool/);
  });
  f.assign({ keyId: 'different-provider', modelId: 'bounded' });
  await f.run('drift-C', async (capture, _context, _child, operation) => {
    const tools = await f.host.ports.readNativeOperationRoleToolCandidates!({
      operation,
      role: 'writer-selfcheck',
    });
    {
      const changed = await capture.prepareModelOperands(tools);
      expect(() => capture.resumeResearch(locator!, [changed])).toThrow(
        /model-operands-incompatible/,
      );
    }
  });
  f.assign({ keyId: 'owned', modelId: 'different-model' });
  await f.run('drift-D', async (capture, _context, _child, operation) => {
    const tools = await f.host.ports.readNativeOperationRoleToolCandidates!({
      operation,
      role: 'writer-selfcheck',
    });
    {
      const changed = await capture.prepareModelOperands(tools);
      expect(() => capture.resumeResearch(locator!, [changed])).toThrow(
        /model-operands-incompatible/,
      );
    }
  });
  expect(f.wires).toHaveLength(1);
}, 30000);

it('native physical operands: B final owner cancel vetoes while retained A stays historical', async () => {
  const f = await fixture(true);
  let locator: PiNativeResearchManifestLocator | undefined;
  await f.run('cancel-A', async (capture, _context, child) => {
    await child('research');
    locator = await capture.sealResearch(brief);
  });
  const historical = await f.host.ports.readNativeResearchManifest!(locator!);
  await f.run(
    'cancel-B',
    async (capture, _context, _child, operation, abort) => {
      const tools = await f.host.ports.readNativeOperationRoleToolCandidates!({
        operation,
        role: 'writer-selfcheck',
      });
      const current = await capture.prepareModelOperands(tools);
      capture.resumeResearch(locator!, [current]);
      await Promise.resolve();
      abort.abort(new Error('actual B stop'));
      expect(() => current.assertCurrent()).toThrow();
      expect(() => capture.resumeResearch(locator!, [current])).toThrow();
      historical.assertCurrent();
    },
    'aborted',
  );
  historical.assertCurrent();
  expect(f.wires).toHaveLength(1);
}, 30000);

it('native physical operands: absent old dispatch evidence and credential-bearing current targets refuse', async () => {
  const f = await fixture();
  let old: PiNativeResearchManifestLocator | undefined;
  await f.run('old-without-fact', async (capture, _context, child) => {
    await child('research');
    old = await capture.sealResearch(brief);
  });
  const unknown = await f.host.ports.readNativeResearchManifest!(old!);
  expect(unknown.modelInputs[0].physicalOperands).toBeNull();
  await f.run('current-with-old-fact', async (capture) => {
    const current = await capture.prepareModelOperands([]);
    expect(() => capture.resumeResearch(old!, [current])).toThrow(/model-operands-incompatible/);
    physicalTarget.baseUrl = 'https://user:password@physical.invalid/v1';
    await expect(capture.prepareModelOperands([])).rejects.toThrow(/physical-operands-unsupported/);
    physicalTarget.baseUrl = 'https://:fictional-url-only-secret@physical.invalid/v1';
    await expect(capture.prepareModelOperands([])).rejects.toThrow(/physical-operands-unsupported/);
    physicalTarget.baseUrl = 'https://physical.invalid/v1?api_key=must-not-be-evidence';
    await expect(capture.prepareModelOperands([])).rejects.toThrow(/physical-operands-unsupported/);
    physicalTarget.baseUrl = 'https://physical.invalid/%73ynthetic-not-a-real-key/v1';
    await expect(capture.prepareModelOperands([])).rejects.toThrow(/physical-operands-unsupported/);
    physicalTarget.baseUrl = 'https://physical.invalid/v1';
    physicalTarget.extraBody = { chat_template_kwargs: { api_key: 'synthetic-body-credential' } };
    await expect(capture.prepareModelOperands([])).rejects.toThrow(/physical-operands-unsupported/);
  });
}, 30000);

it('native physical operands: B source and displayed preparation drift veto final delivery', async () => {
  const f = await fixture(true);
  let locator: PiNativeResearchManifestLocator | undefined;
  await f.run('source-A', async (capture, _context, child) => {
    await child('research');
    locator = await capture.sealResearch(brief);
  });
  await f.run(
    'source-B',
    async (capture, _context, _child, operation) => {
      const tools = await f.host.ports.readNativeOperationRoleToolCandidates!({
        operation,
        role: 'writer-selfcheck',
      });
      const current = await capture.prepareModelOperands(tools);
      capture.resumeResearch(locator!, [current]);
      Object.defineProperty(current.operands.target, 'modelId', { value: 'caller-replacement' });
      expect(() => current.assertCurrent()).toThrow(/projection-changed/);
      expect(() => capture.resumeResearch(locator!, [current])).toThrow(/projection-changed/);
      const fresh = await capture.prepareModelOperands(tools);
      await Promise.resolve();
      const doc = loadProject(f.projectPath);
      if (!doc) throw new Error('actual owned project missing');
      doc.episode_outlines![0].title = 'Actual relevant source replacement';
      saveProject(f.projectPath, doc);
      expect(() => fresh.assertCurrent()).toThrow(/source/);
    },
    'error',
  ); // Actual continuation also refuses the changed project source.
  expect(f.wires).toHaveLength(1);
}, 30000);

it('native physical operands: known physical facts survive unknown cost without settling its hold', async () => {
  const f = await fixture(true, true);
  let locator: PiNativeResearchManifestLocator | undefined;
  await f.run('unknown-cost-A', async (capture, _context, child) => {
    await child('research');
    locator = await capture.sealResearch(brief);
  });
  const read = () =>
    withNativeReadonlySnapshot(f.projectPath, (tx) =>
      tx.allSync<{ status: string; usage_json: string | null; outcome_json: string }>(
        "SELECT a.status,a.usage_json,a.outcome_json FROM closure_pi_attempts a JOIN closure_pi_session_map m ON m.conversation_id=a.conversation_id WHERE m.project_path=? AND m.business_id=? AND m.map_kind='child' AND a.phase='generation'",
        f.projectPath,
        locator!.phaseOperation.sessionId,
      ),
    );
  // Native completion and accounting certainty are separate existing contracts:
  // a clean terminal is settled, while absent wire usage retains the full hold.
  const before = read();
  expect(before).toHaveLength(1);
  expect(before[0].status).toBe('settled');
  expect(before[0].usage_json).toBeNull();
  const outcome = JSON.parse(before[0].outcome_json);
  expect(outcome.reason).toBe('usage-unknown: usage-absent');
  const hold = outcome.runBudget;
  expect(hold.reservedTokens).toBeGreaterThan(0);
  expect(hold.settledTokens).toBeUndefined();
  const proof = await f.host.ports.readNativeResearchManifest!(locator!);
  expect(proof.modelInputs[0].physicalOperands).not.toBeNull();
  await f.run('unknown-cost-B', async (capture, _context, _child, operation) => {
    const tools = await f.host.ports.readNativeOperationRoleToolCandidates!({
      operation,
      role: 'writer-selfcheck',
    });
    const current = await capture.prepareModelOperands(tools);
    capture.resumeResearch(locator!, [current]);
    proof.assertCurrent();
  });
  expect(read()).toEqual(before);
  expect(f.wires).toHaveLength(1);
}, 30000);

it('native child original: live configured child keeps its own owner and accepted ancestor read context', async () => {
  let calls = 0,
    ownerFailure: unknown,
    selected:
      | Awaited<ReturnType<NonNullable<ClosureDialogueHost['ports']['readNativeReadContext']>>>
      | undefined;
  let retained: ReturnType<ClosureDialogueHost['captureOriginalRequestBookend']> | undefined;
  let expectedContext: NativeReadContext | undefined;
  const refused: string[] = [];
  const f = await fixture(true, false, async (input, call) => {
    calls++;
    const original = {
      projectPath: input.projectPath,
      sessionId: input.childSessionId,
      originalRequestId: input.requestId,
      toolOccurrence: occurrence(call),
    };
    try {
      retained = f.host.captureOriginalRequestBookend(original);
      expect(retained.original.sessionId).toBe(input.childSessionId);
      expect(retained.original.originalRequestId).toBe(input.requestId);
      await Promise.resolve();
      retained.assertCurrent();
    } catch (error) {
      ownerFailure = error;
    }
    selected = await f.host.ports.readNativeReadContext!({ ...original, source: 'ordinary' });
    for (const invalid of [
      { ...original, originalRequestId: 'unsubmitted-child-original' },
      { ...original, toolOccurrence: { ...original.toolOccurrence, toolName: 'query_craft' } },
      {
        ...original,
        sessionId: input.operation!.ref.sessionId,
        originalRequestId: input.operation!.ref.originalRequestId,
      },
    ])
      refused.push(
        (await f.host.ports.readNativeReadContext!({ ...invalid, source: 'ordinary' })).status,
      );
  });
  await f.run('child-owner-A', async (_capture, context, child) => {
    expectedContext = context;
    await child('research', true);
  });
  expect(calls).toBe(1);
  expect(
    ownerFailure,
    JSON.stringify({
      ownerFailure: ownerFailure === undefined ? null : describe(ownerFailure),
      readStatus: selected?.status,
      readReason: selected?.status === 'unavailable' ? selected.reason : undefined,
    }),
  ).toBeUndefined();
  expect(selected).toMatchObject({
    status: 'qualified',
    context: { contextSha256: expectedContext!.contextSha256 },
  });
  expect(refused).toEqual(['unavailable', 'unavailable', 'unavailable']);
  expect(() => retained!.assertCurrent()).toThrow('native-original-request-live-owner-unavailable');
}, 30000);

it('native child original: originating signal during the source await vetoes final read immediately', async () => {
  let reading = false,
    stopped = false,
    origin: AbortController | undefined;
  let owner: ReturnType<ClosureDialogueHost['captureOriginalRequestBookend']> | undefined;
  let selected:
    | Awaited<ReturnType<NonNullable<ClosureDialogueHost['ports']['readNativeReadContext']>>>
    | undefined;
  const f = await fixture(
    true,
    false,
    async (input, call) => {
      const original = {
        projectPath: input.projectPath,
        sessionId: input.childSessionId,
        originalRequestId: input.requestId,
        toolOccurrence: occurrence(call),
      };
      owner = f.host.captureOriginalRequestBookend(original);
      reading = true;
      try {
        selected = await f.host.ports.readNativeReadContext!({ ...original, source: 'ordinary' });
      } finally {
        reading = false;
      }
    },
    {
      expectedStatus: 'aborted',
      validate: async () => {
        if (!reading || stopped) return;
        await Promise.resolve();
        stopped = true;
        origin!.abort(new Error('actual configured child Stop during source await'));
        // The child's genuine owner signal is synchronous; do not wait for Pi's
        // asynchronously persisted task abort mark or use a reader/caller signal.
        expect(() => owner!.assertCurrent()).toThrow('native-original-request-cancelled');
      },
    },
  );
  await f.run(
    'child-source-stop',
    async (_capture, _context, child, _operation, abort) => {
      origin = abort;
      await child('research', true);
    },
    'aborted',
  );
  expect(stopped).toBe(true);
  expect(selected).toMatchObject({ status: 'unavailable' });
}, 30000);
