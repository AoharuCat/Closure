import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  installGatewayServices,
  registerBuiltinTools,
  registry,
  setTaskSlotResolver,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import type {
  ModelRef,
  NativeDialoguePorts,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import type {
  WorkbenchDiscussionPlan,
  WorkbenchDiscussionPlanRef,
  WorkbenchDiscussionRequest,
} from '../../../../../../packages/shared-contracts/src/contracts/workbench-discussion';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
const route = vi.hoisted(() => ({
  home: '',
  ports: {} as NativeDialoguePorts,
  baseUrl: 'http://owned.invalid',
}));
// Capture the actual native plan store and its native write/transaction ports. Legacy
// fixtures append old-format facts; they never update an entry, binding or ledger.
const observed = vi.hoisted(() => ({
  plans: undefined as
    | ReturnType<
        typeof import('@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans').createWorkbenchDiscussionPlans
      >
    | undefined,
  ports: undefined as
    | Parameters<
        typeof import('@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans').createWorkbenchDiscussionPlans
      >[0]
    | undefined,
  validationFailures: [] as string[],
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans', async (original) => {
  const actual =
    await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans')>();
  return {
    ...actual,
    createWorkbenchDiscussionPlans: (
      ports: Parameters<typeof actual.createWorkbenchDiscussionPlans>[0],
    ) => {
      observed.ports = ports;
      observed.plans = actual.createWorkbenchDiscussionPlans(ports);
      return observed.plans;
    },
  };
});
// Observe real validation failures without substituting source/receipt behavior.
vi.mock('../../main/runtime/nativeChapterSourceReceipt', async (original) => {
  const actual = await original<typeof import('../../main/runtime/nativeChapterSourceReceipt')>();
  return {
    ...actual,
    createNativeChapterSourceValidator: async (
      input: Parameters<typeof actual.createNativeChapterSourceValidator>[0],
    ) => {
      const source = await actual.createNativeChapterSourceValidator(input);
      return {
        ...source,
        validateSource: async () => {
          try {
            await source.validateSource();
          } catch (error) {
            observed.validationFailures.push(String(error));
            throw error;
          }
        },
      };
    },
  };
});
vi.mock('node:os', async (original) => {
  const module = await original<typeof import('node:os')>();
  const homedir = () => route.home || process.env.HOME!;
  return { ...module, homedir, default: { ...module, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => route.ports[key as keyof NativeDialoguePorts] },
  ),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: route.baseUrl,
      apiKey: 'offline',
      capability: 'text',
    }),
    handleGenerateText: () => {
      throw new Error('No real provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('No real provider');
    },
  })),
);
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import { resolveTurnControlsToolManifest } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import type { DiscussionClaimOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import { WORKBENCH_DISCUSSION_READ_TOOLS } from '../../../../../../packages/shared-contracts/src/contracts/workbench-discussion';
const hosts: ClosureDialogueHost[] = [],
  roots: string[] = [],
  aborts: AbortController[] = [];
let priorTools: ReturnType<typeof registry.all> = [];
beforeEach(() => {
  priorTools = registry.all();
  observed.validationFailures = [];
});
afterEach(async () => {
  try {
    for (const abort of aborts.splice(0)) abort.abort();
    setTaskSlotResolver(undefined);
    setExecuteToolFn(undefined);
    __clearGatewayServicesForTest();
    while (hosts.length) await hosts.pop()!.close();
    for (const root of roots.splice(0)) revokePath(root);
    closeDb();
  } finally {
    route.baseUrl = 'http://owned.invalid';
    route.home = '';
    route.ports = {} as NativeDialoguePorts;
    observed.ports = undefined;
    observed.plans = undefined;
    registry.__clearForTest();
    for (const tool of priorTools) registry.register(tool);
    expect(registry.all()).toEqual(priorTools);
  }
});
const ref = { keyId: 'owned', modelId: 'bounded' };
const scenarios = [
  'cold',
  'legacy-history',
  'third-round',
  'late-source-drift',
  'late-settings-drift',
  'write-attempt',
  'decline',
  'old-answer',
  'source-drift',
  'settings-drift',
  'source-tools-changed',
  'rounds-exceeded',
  'model-drift',
  'wrong-parent',
  'wrong-cutoff',
  'unknown-usage',
  'new-round-unknown',
  'missing-current-source',
  'insufficient-budget',
] as const;
it.each(scenarios)(
  'ordinary new-message continuation retains B1 while planning spends B2: %s',
  async (scenario) => {
    route.home = mkdtempSync(path.join(tmpdir(), 'ordinary-source-budget-'));
    const root = path.join(route.home, 'work');
    mkdirSync(path.join(root, 'chapters'), { recursive: true });
    mkdirSync(path.join(root, 'settings'));
    roots.push(root);
    allowPath(root);
    const doc = createEmptyProjectDocument('Owned continuation');
    doc.novel = {
      chapters: [
        {
          id: 'owned',
          title: 'Owned',
          sort_order: 0,
          status: 'draft',
          sections: [{ id: 'owned-section', sort_order: 0, content_file: 'chapters/owned.md' }],
        },
      ],
      story_decisions: [],
    };
    doc.episode_outlines = [
      {
        id: 'ep1',
        index: 0,
        title: 'Owned',
        character_progressions: [],
        emotional_beats: [],
        pacing_beats: [],
        foreshadowing: [],
        payoffs: [],
        dependsOn: [],
        status: 'drafted',
      },
    ];
    saveProject(root, doc);
    writeFileSync(path.join(root, 'chapters/owned.md'), 'Actual saved source.');
    writeFileSync(path.join(root, 'settings/style.md'), '# Exact original style\n');
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    const profile = path.join(
      resolveClosureConfigDir({ homedir: route.home }),
      'author_profile.md',
    );
    mkdirSync(path.dirname(profile), { recursive: true });
    writeFileSync(profile, 'Original profile\n'); // The scoped homedir mock supplies this path; no singleton override.
    const formalBefore = readFileSync(path.join(root, 'project.yaml'));
    registerBuiltinTools();
    setTaskSlotResolver(() => ref);
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    let phase = 1,
      rootStep = 0,
      rootCalls = 0,
      memberCalls = 0,
      sourceReads = 0;
    let lateDriftInjected = false;
    setExecuteToolFn(async (id, params, ctx) => {
      if (id === 'chapter_read') sourceReads++;
      const result = await handleToolExecute({
        toolId: id,
        params: params as Record<string, unknown>,
        ...ctx,
      });
      return result;
    });
    let request: WorkbenchDiscussionRequest = {
      id: 'first-plan',
      topic: 'Motive',
      objective: 'Read the exact source',
      method: 'One skeptical view',
      round: 1,
      maxRounds: 3,
      members: [
        {
          id: 'skeptic',
          perspective: 'Skeptic',
          instruction: 'Read chapter owned, then give one answer.',
        },
      ],
      basis: {
        kind: 'interpreted-current-author-request',
        excerpt: 'Ask one skeptic to read the source.',
        explanation: 'The current author requests this exact readonly member.',
      },
    };
    const response = (text: string, unknown = false) => ({
      model: 'bounded',
      text,
      finishReason: 'stop' as const,
      ...(unknown
        ? {}
        : {
            usage: {
              promptTokens: scenario === 'insufficient-budget' ? 29999 : 2,
              completionTokens: 1,
              totalTokens: scenario === 'insufficient-budget' ? 30000 : 3,
            },
          }),
    });
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        const messages = call.payload.request.messages;
        if (
          messages.some(
            (message) =>
              message.role === 'user' &&
              typeof message.content === 'string' &&
              message.content.includes('**council-member-agent**'),
          )
        ) {
          memberCalls++;
          if (scenario === 'write-attempt' && memberCalls === 3)
            return {
              ...response('Attempt a forbidden formal write.'),
              finishReason: 'tool_use',
              toolCalls: [
                {
                  id: 'forbidden-write',
                  name: 'chapter_write',
                  arguments: JSON.stringify({ chapterId: 'owned', content: 'Must never persist.' }),
                },
              ],
            };
          if (memberCalls % 2 === 1)
            return {
              ...response(
                'Read the exact native source.',
                scenario === 'new-round-unknown' && phase === 2,
              ),
              finishReason: 'tool_use',
              toolCalls: [
                {
                  id: `read-${memberCalls}`,
                  name: 'read_chapters',
                  arguments: JSON.stringify({ mode: 'full_text', chapterId: 'owned' }),
                },
              ],
            };
          return response(
            `Preserved member answer ${memberCalls / 2}.`,
            scenario === 'unknown-usage' && phase === 1,
          );
        }
        rootCalls++;
        rootStep++;
        if (phase === 1 && rootStep === 1)
          return {
            ...response('Discover discussion planning tools.'),
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'discover-discussion',
                name: 'discover_tools',
                arguments: JSON.stringify({
                  toolIds: ['workbench_plan_discussion', 'dispatch_council_member'],
                }),
              },
            ],
          };
        const planStep = phase === 1 ? 2 : 1;
        const dispatchStep = phase === 1 ? 3 : 2;
        if (rootStep === planStep)
          return {
            ...response('Freeze the requested member plan.'),
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: `plan-${phase}`,
                name: 'workbench_plan_discussion',
                arguments: JSON.stringify(request),
              },
            ],
          };
        const result = messages
          .filter(
            (message) =>
              message.role === 'tool' &&
              typeof message.content === 'string' &&
              message.content.includes('"admission"'),
          )
          .at(-1);
        const plan =
          result && (JSON.parse(result.content as string) as WorkbenchDiscussionPlan | undefined);
        if (
          rootStep === dispatchStep &&
          plan?.ref.id === request.id &&
          ['interpreted-current-author-request', 'author-candidate'].includes(plan.admission)
        )
          return {
            ...response('Dispatch only the admitted exact member.'),
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: `dispatch-${phase}`,
                name: 'dispatch_council_member',
                arguments: JSON.stringify({ plan: plan.ref, memberId: 'skeptic' }),
              },
            ],
          };
        return {
          ...response('Leader synthesis; no implicit replay or author grant.'),
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: `present-${phase}`,
              name: 'present_result',
              arguments: JSON.stringify({ awaiting_intent_confirmation: false }),
            },
          ],
        };
      },
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'ordinary-continuation-owned',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const open = async () => {
      const host = await openClosureDialogueHost({
        projectPath: root,
        gateway,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
      });
      hosts.push(host);
      route.ports = host.ports;
      return host;
    };
    let host = await open();
    const nativeDialogue = new Proxy({} as NativeDialoguePorts, {
      get: (_, key) =>
        key === 'captureNativeAuthorOperation'
          ? (input: Parameters<typeof captureNativeAuthorOperation>[0]) => {
              const token = captureNativeAuthorOperation(input, { planId: 'owned' }, () => ({
                ceilingTokens:
                  phase === 1 && scenario === 'insufficient-budget' ? 170000 : 1_000_000,
              }));
              if (token && !(scenario === 'missing-current-source' && phase === 2))
                captureNativeOrdinarySource(token, root);
              return token;
            }
          : key === 'runNativeChild'
            ? (
                input: Parameters<NativeDialoguePorts['runNativeChild']>[0],
                execute: Parameters<NativeDialoguePorts['runNativeChild']>[1],
              ) =>
                route.ports.runNativeChild(
                  {
                    ...input,
                    ...(scenario === 'legacy-history'
                      ? {
                          tools: input.tools.filter(
                            (tool) => tool.id === 'read_chapters' || tool.id === 'chapter_read',
                          ),
                          toolCandidates: input.toolCandidates?.filter(
                            (tool) => tool.id === 'read_chapters' || tool.id === 'chapter_read',
                          ),
                          resolveTools: input.resolveTools
                            ? async () =>
                                (await input.resolveTools!()).filter(
                                  (tool) =>
                                    tool.id === 'read_chapters' || tool.id === 'chapter_read',
                                )
                            : undefined,
                        }
                      : {}),
                    ...(scenario === 'late-source-drift' || scenario === 'late-settings-drift'
                      ? {
                          resolveTools: async () => {
                            const tools = await input.resolveTools!();
                            if (phase === 2 && memberCalls === 3 && !lateDriftInjected) {
                              // Native beforeRequest has observed the first genuine completed tool result.
                              // Inject saved-file drift during its refresh, before the next physical call.
                              expect(sourceReads).toBe(2);
                              const file =
                                scenario === 'late-source-drift'
                                  ? 'chapters/owned.md'
                                  : 'settings/style.md';
                              writeFileSync(
                                path.join(root, file),
                                'Drift between continued native generations.',
                              );
                              lateDriftInjected = true;
                            }
                            return tools;
                          },
                        }
                      : {}),
                  },
                  execute,
                )
            : key === 'createNativeDiscussionPlan' && scenario === 'legacy-history'
              ? (
                  input: Parameters<
                    NonNullable<NativeDialoguePorts['createNativeDiscussionPlan']>
                  >[0],
                ) =>
                  route.ports.createNativeDiscussionPlan!({
                    ...input,
                    tools: input.tools.filter(
                      (tool) => tool.id === 'read_chapters' || tool.id === 'chapter_read',
                    ),
                  })
              : route.ports[key as keyof NativeDialoguePorts],
    });
    const runtime = createWorkflowRuntime({
      nativeDialogue,
      generate: async () => {
        throw new Error('No second model runner');
      },
    });
    const session = runtime.createSession({
      agentName: 'author',
      projectPath: root,
      mode: 'discussion',
      creationMode: true,
    });
    const abort = new AbortController();
    aborts.push(abort);
    const send = (content: string) =>
      runtime.streamMessage({
        sessionId: session.id,
        content,
        runPlan: { planId: 'owned' },
        abortSignal: abort.signal,
        sendEvent: () => undefined,
      });
    await send('Ask one skeptic to read the source.');
    expect(memberCalls, JSON.stringify(runtime.getSession(session.id)!.messages.slice(-3))).toBe(2);
    expect(rootCalls, JSON.stringify(runtime.getSession(session.id)!.messages.slice(-4))).toBe(4);
    const oldChild = runtime.getSession(session.id)!.children[0];
    const target = await host.ports.readNativeWorkbenchChildRoundTarget!({
      projectPath: root,
      parentSessionId: session.id,
      sessionId: oldChild,
    });
    const firstPlan = await host.ports.readNativeDiscussionPlan!({
      projectPath: root,
      sessionId: session.id,
      id: request.id,
    });
    const firstRaw = JSON.parse(
      await host.ports.readNativeWorkbenchDiscussion!({
        projectPath: root,
        sessionId: session.id,
        ref: { conversationId: firstPlan.ref.conversationId, entryId: firstPlan.ref.entryId },
      }),
    );
    const b1: PiNativeOperationRef = firstRaw.data.operation;
    const beforeUsage = await host.ports.readNativeOperationUsage!({ operation: b1 });
    expect(beforeUsage.hasUnknown).toBe(scenario === 'unknown-usage');
    expect(beforeUsage.hasViolation).toBe(false);
    // 9ac45cc8c: terminal unknown attempts release in-flight heldTokens while retaining hasUnknown=true.
    if (scenario === 'unknown-usage') expect(beforeUsage.heldTokens).toBe(0);
    const originalDb = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    const originalBinding = (
      originalDb
        .prepare(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        )
        .get(firstPlan.ref.conversationId, b1.originalRequestId) as { binding_json: string }
    ).binding_json;
    const resolveOriginalBlob = (sha256: string) =>
      (
        originalDb
          .prepare('SELECT payload_json FROM closure_pi_blobs WHERE sha256=?')
          .get(sha256) as { payload_json: string } | undefined
      )?.payload_json;
    const originalRootTools = resolveTurnControlsToolManifest(
      JSON.parse(JSON.parse(originalBinding).authority.revisions['closure.turn-controls']),
      { resolveBlob: resolveOriginalBlob },
    );
    originalDb.close();
    if (scenario === 'legacy-history') {
      const priorReceipts = await host.ports.readNativeOperationSourceReceipts!({ operation: b1 });
      expect(priorReceipts).toHaveLength(1);
      const stored = structuredClone(firstRaw.data);
      const rootTools = originalRootTools as typeof stored.tools;
      const extra = rootTools.find(
        (tool: { id: string }) =>
          tool.id !== 'read_chapters' &&
          tool.id !== 'chapter_read' &&
          (WORKBENCH_DISCUSSION_READ_TOOLS as readonly string[]).includes(tool.id),
      );
      expect(extra).toBeDefined();
      expect(stored.tools.map((tool: { id: string }) => tool.id)).toEqual(['read_chapters']);
      stored.request = {
        ...stored.request,
        id: 'persisted-legacy-same-domain',
        members: [{ ...stored.request.members[0], continueFrom: target }],
      };
      stored.tools = [...stored.tools, extra];
      stored.members[0].selection.toolCandidates = stored.tools;
      expect(stored.members[0]).not.toHaveProperty('executionBudget');
      const readRows = () => {
        const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          return db.prepare('SELECT id,record FROM entries ORDER BY id').all() as {
            id: number;
            record: string;
          }[];
        } finally {
          db.close();
        }
      };
      const beforeRows = readRows();
      const firstClaim = beforeRows
        .map((row) => JSON.parse(row.record))
        .find((entry) => entry.kind === 'closure.workbench-discussion-claim')
        .data as DiscussionClaimOrigin;
      const persist = async (data: typeof stored) => {
        const ports = observed.ports!;
        const entryId = await ports.write(session.id, `discussion-plan:${data.request.id}`, {
          kind: 'closure.workbench-discussion-plan',
          data,
        });
        const plan: WorkbenchDiscussionPlanRef = {
          ...firstPlan.ref,
          id: data.request.id,
          entryId,
          sha256: nativeSourceHash(data),
        };
        const origin: DiscussionClaimOrigin = {
          ...firstClaim,
          plan,
          nonce: data.request.id,
          params: { plan, memberId: firstClaim.memberId },
        };
        await ports.write(session.id, `discussion-member:${entryId}:${origin.memberId}`, {
          kind: 'closure.workbench-discussion-claim',
          data: JSON.parse(JSON.stringify(origin)),
        });
        return origin;
      };
      const legacy = await persist(stored);
      const readHistory = (origin: DiscussionClaimOrigin) =>
        observed.ports!.transaction((tx) => observed.plans!.history(tx, origin));
      expect(await readHistory(legacy)).toEqual({
        selection: stored.members[0].selection,
        bindingHash: stored.root.bindingHash,
      });
      const current = structuredClone(stored);
      current.request.id = 'persisted-associated-same-domain';
      current.members[0].executionBudget = await observed.ports!.transaction(
        (tx) => observed.ports!.continuation(tx, target).executionBudget,
      );
      const associated = await persist(current);
      await expect(readHistory(associated)).rejects.toThrow('continuation-source-tools-changed');
      const counts = { rootCalls, memberCalls, sourceReads };
      await host.close();
      hosts.splice(hosts.indexOf(host), 1);
      host = await open();
      // Cold reads use committed original-format facts, without executing or granting them.
      expect(await readHistory(legacy)).toEqual({
        selection: stored.members[0].selection,
        bindingHash: stored.root.bindingHash,
      });
      await expect(readHistory(associated)).rejects.toThrow('continuation-source-tools-changed');
      expect(await host.ports.readNativeOperationUsage!({ operation: b1 })).toEqual(beforeUsage);
      expect(await host.ports.readNativeOperationSourceReceipts!({ operation: b1 })).toEqual(
        priorReceipts,
      );
      const afterRows = readRows();
      expect(afterRows.filter((row) => beforeRows.some((prior) => prior.id === row.id))).toEqual(
        beforeRows,
      );
      expect({ rootCalls, memberCalls, sourceReads }).toEqual(counts);
      return;
    }
    if (scenario === 'cold' || scenario === 'third-round' || scenario === 'source-tools-changed') {
      await host.close();
      hosts.splice(hosts.indexOf(host), 1);
      host = await open();
    }
    if (scenario === 'source-drift')
      writeFileSync(path.join(root, 'chapters/owned.md'), 'A later saved author source.');
    if (scenario === 'settings-drift')
      writeFileSync(path.join(root, 'settings/style.md'), '# Later author style\n');
    if (scenario === 'source-tools-changed') {
      const tool = registry.get('read_chapters') ?? registry.get('chapter_read');
      if (!tool) throw new Error('Missing actual source reader');
      // read_chapters uses a compact resident description override; mutate parameters so the
      // projected native tool spec genuinely changes.
      const { z } = await import('zod');
      registry.register({
        ...tool,
        description: tool.description + ' Changed current manifest.',
        parameters: z.object({
          ...(tool.parameters as { shape?: Record<string, import('zod').ZodTypeAny> }).shape,
          changedManifestProbe: z.string().optional().describe('Changed current manifest.'),
        }),
      });
    }
    phase = 2;
    rootStep = 0;
    const secondStart = runtime.getSession(session.id)!.messages.length;
    request = {
      ...request,
      id: 'new-natural-language-plan',
      maxRounds: scenario === 'rounds-exceeded' ? 4 : 2,
      members: [
        {
          ...request.members[0],
          continueFrom:
            scenario === 'wrong-parent'
              ? { ...target, leaderSessionId: 'foreign-parent' }
              : scenario === 'wrong-cutoff'
                ? { ...target, answerSha256: 'b'.repeat(64) }
                : target,
        },
      ],
      basis: { kind: 'proposal' },
    };
    let done = false,
      failure: unknown;
    const run = send(
      'Continue that completed skeptic on its exact saved source, preserving the previous result.',
    );
    void run.then(
      () => {
        done = true;
      },
      (error) => {
        failure = error;
        done = true;
      },
    );
    const failsBeforeQuestion = ['wrong-parent', 'wrong-cutoff', 'source-tools-changed'].includes(
      scenario,
    );
    if (!failsBeforeQuestion) {
      await vi.waitFor(
        () => {
          if (done)
            throw new Error(
              JSON.stringify({
                failure: String(failure),
                messages: runtime.getSession(session.id)!.messages.slice(-4),
              }),
            );
          expect(runtime.listPendingQuestions(session.id)).toHaveLength(1);
        },
        { timeout: 10000 },
      );
      const question = runtime.listPendingQuestions(session.id)[0];
      expect(question.discussionPlan).toBeDefined();
      expect(memberCalls).toBe(2);
      expect(rootCalls).toBe(5);
      if (scenario === 'old-answer') {
        await expect(
          host.ports.answerNativeDiscussionPlan!({
            projectPath: root,
            sessionId: session.id,
            plan: firstPlan.ref,
            questionId: question.questionId,
            answerId: 'old-answer',
            answer: { kind: 'candidate', index: 0, text: '启动这份讨论计划' },
          }),
        ).rejects.toThrow('answer-target-mismatch');
        expect(
          (
            await host.ports.readNativeDiscussionPlan!({
              projectPath: root,
              sessionId: session.id,
              id: request.id,
            })
          ).admission,
        ).toBe('proposed');
        expect(memberCalls).toBe(2);
      }
      if (scenario === 'model-drift') route.baseUrl = 'http://changed.invalid';
      const index = scenario === 'decline' || scenario === 'old-answer' ? 1 : 0,
        text = question.candidates![index].headline;
      await host.ports.answerNativeDiscussionPlan!({
        projectPath: root,
        sessionId: session.id,
        plan: question.discussionPlan!,
        questionId: question.questionId,
        answerId: 'genuine-new-author-answer',
        answer: { kind: 'candidate', index, text },
      });
      await runtime.resolveQuestion(session.id, question.questionId, {
        kind: 'candidate',
        index,
        text,
      });
    }
    if (scenario === 'late-source-drift' || scenario === 'late-settings-drift')
      await run.catch((error) => {
        failure = error;
      });
    else await run;
    const secondTools = runtime
      .getSession(session.id)!
      .messages.slice(secondStart)
      .filter((message) => message.role === 'tool')
      .map((message) => message.content)
      .join('\n');
    // Under observational text run-budget & continuation rounds (1f06a0fa), rounds-exceeded / unknown-usage / new-round-unknown / insufficient-budget proceed cleanly while retaining B1 provenance & spending B2 on planning.
    const observationalPass =
      scenario === 'rounds-exceeded' ||
      scenario === 'unknown-usage' ||
      scenario === 'new-round-unknown' ||
      scenario === 'insufficient-budget';
    // pi-runtime 1.8.0 handles unexposed/hidden write tool calls as isError=true pi.tool tasks
    // with zero handler execution, so write-attempt completes its follow-up answer with 0 disk writes.
    const successful =
        scenario === 'cold' ||
        scenario === 'third-round' ||
        scenario === 'write-attempt' ||
        observationalPass,
      lateDrift = scenario === 'late-source-drift' || scenario === 'late-settings-drift',
      partial = lateDrift;
    expect(memberCalls, secondTools).toBe(successful ? 4 : partial ? 3 : 2);
    const refusal = {
      'source-drift': 'drift',
      'settings-drift': 'drift',
      'model-drift': 'selected-source-changed',
      'source-tools-changed': 'continuation-source-tools-changed',
      'wrong-parent': 'continuation-parent-mismatch',
      'wrong-cutoff': 'target-changed',
      'missing-current-source': 'continuation-original-source-required',
      'late-source-drift': 'native-chapter-source-prior-chapter-drift',
      'late-settings-drift': 'native-chapter-source-style-drift',
    };
    if (scenario in refusal)
      expect(secondTools).toContain(refusal[scenario as keyof typeof refusal]);
    expect(
      await host.ports.readNativeWorkbenchChildRoundTarget!({
        projectPath: root,
        parentSessionId: session.id,
        sessionId: oldChild,
      }),
    ).toEqual(target);
    expect(
      (await host.ports.readNativeWorkbench!({ projectPath: root, sessionId: session.id }))!.state,
    ).toBe('discussion');
    expect(readFileSync(path.join(root, 'project.yaml'))).toEqual(formalBefore);
    const afterUsage = await host.ports.readNativeOperationUsage!({ operation: b1 });
    const perCallTokens = scenario === 'insufficient-budget' ? 30000 : 3;
    const expectedAddedTokens =
      scenario === 'new-round-unknown'
        ? perCallTokens
        : successful
          ? perCallTokens * 2
          : lateDrift
            ? perCallTokens
            : 0;
    expect(afterUsage.totalTokens).toBe(beforeUsage.totalTokens + expectedAddedTokens);
    expect(afterUsage.calls).toBe(beforeUsage.calls + (successful ? 2 : partial ? 1 : 0));
    if (scenario === 'new-round-unknown' || scenario === 'unknown-usage') {
      expect(afterUsage.hasUnknown).toBe(true);
      expect(afterUsage.heldTokens).toBe(0);
    }
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(
        (
          db
            .prepare(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            )
            .get(firstPlan.ref.conversationId, b1.originalRequestId) as { binding_json: string }
        ).binding_json,
      ).toBe(originalBinding);
      const planning = db
        .prepare(
          "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.workbench-discussion-plan' AND json_extract(record,'$.data.request.id')=?",
        )
        .get(request.id) as { record: string } | undefined;
      if (planning) {
        const stored = JSON.parse(planning.record).data;
        const b2 = stored.operation as PiNativeOperationRef;
        const b2Binding = (
          db
            .prepare(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            )
            .get(firstPlan.ref.conversationId, b2.originalRequestId) as { binding_json: string }
        ).binding_json;
        expect(JSON.parse(b2Binding).runBudget.budgetRef).not.toBe(
          JSON.parse(originalBinding).runBudget.budgetRef,
        );
        const b2Usage = await host.ports.readNativeOperationUsage!({ operation: b2 });
        expect(b2Usage.calls).toBe(
          scenario === 'decline' || scenario === 'old-answer' ? 2 : lateDrift && failure ? 2 : 3,
        );
        if (successful) {
          expect(stored.members[0].executionBudget.operation).toEqual(b1);
          expect(stored.members[0].executionBudget.block).toEqual(
            JSON.parse(originalBinding).runBudget,
          );
          const receipts = await host.ports.readNativeOperationSourceReceipts!({ operation: b2 });
          if (scenario === 'new-round-unknown' || scenario === 'write-attempt') {
            expect(receipts).toHaveLength(0);
          } else {
            expect(receipts).toHaveLength(1);
            expect(receipts[0]).toMatchObject({
              kind: 'native-chapter-source-read',
              toolId: 'read_chapters',
              read: { chapterId: 'owned' },
            });
          }
        }
      }
    } finally {
      db.close();
    }
    if (scenario !== 'source-drift' && scenario !== 'late-source-drift')
      expect(readFileSync(path.join(root, 'chapters/owned.md'), 'utf8')).toBe(
        'Actual saved source.',
      );
    if (lateDrift) {
      expect(lateDriftInjected).toBe(true);
      expect(sourceReads).toBe(2);
      expect(rootCalls).toBe(6);
      expect(String(failure)).toContain(
        scenario === 'late-source-drift'
          ? 'native-chapter-source-prior-chapter-drift'
          : 'native-chapter-source-style-drift',
      );
      expect(observed.validationFailures.join('\n')).toContain(
        scenario === 'late-source-drift'
          ? 'native-chapter-source-prior-chapter-drift'
          : 'native-chapter-source-style-drift',
      );
      expect(afterUsage.hasUnknown).toBe(false);
      expect(afterUsage.heldTokens).toBe(0);
      expect(afterUsage.totalTokens).toBe(beforeUsage.totalTokens + 3);
      const priorReceipts = await host.ports.readNativeOperationSourceReceipts!({ operation: b1 });
      expect(priorReceipts).toHaveLength(1);
      expect(priorReceipts[0]).toMatchObject({
        kind: 'native-chapter-source-read',
        read: { chapterId: 'owned' },
      });
      const counts = { rootCalls, memberCalls, sourceReads };
      await host.close();
      hosts.splice(hosts.indexOf(host), 1);
      host = await open();
      expect(await host.ports.readNativeOperationUsage!({ operation: b1 })).toEqual(afterUsage);
      expect(await host.ports.readNativeOperationSourceReceipts!({ operation: b1 })).toEqual(
        priorReceipts,
      );
      expect({ rootCalls, memberCalls, sourceReads }).toEqual(counts);
    }
    if (successful) {
      expect(readFileSync(path.join(root, 'chapters/owned.md'), 'utf8')).toBe(
        'Actual saved source.',
      );
      const children = runtime.getSession(session.id)!.children;
      expect(children).toHaveLength(2);
      expect(children[1]).not.toBe(oldChild);
      const view = await host.ports.readNativeWorkbenchTaskView!({
        projectPath: root,
        parentSessionId: session.id,
        sessionId: children[1],
      });
      if (view.status !== 'ok') throw new Error(JSON.stringify(view));
      expect(view.view.usage).toMatchObject({ status: 'available', value: { calls: 2 } });
      expect(view.view.boundary).toMatchObject({
        status: 'available',
        value: {
          sourceConstraints: { status: 'available', value: [{ target, budgetOperation: b1 }] },
        },
      });
      const callsBeforeRead = { rootCalls, memberCalls };
      await host.close();
      hosts.splice(hosts.indexOf(host), 1);
      host = await open();
      const coldView = await host.ports.readNativeWorkbenchTaskView!({
        projectPath: root,
        parentSessionId: session.id,
        sessionId: children[1],
      });
      if (coldView.status !== 'ok') throw new Error(JSON.stringify(coldView));
      expect(coldView.view.observedAtMs).toBeGreaterThanOrEqual(view.view.observedAtMs);
      expect({ ...coldView.view, observedAtMs: view.view.observedAtMs }).toEqual(view.view);
      expect(await host.ports.readNativeOperationUsage!({ operation: b1 })).toEqual(afterUsage);
      expect(
        await host.ports.runNativeChild(
          {
            projectPath: root,
            childSessionId: 'unowned-replay',
            parentSessionId: session.id,
            requestId: 'unowned-replay',
            role: 'council-member-agent',
            systemPrompt: 'No replay',
            taskPrompt: 'No replay',
            permissionMode: 'discussion',
            tools: [],
            maxRounds: 2,
            discussionClaim: { kind: 'native-discussion-claim' },
            abort: abort.signal,
          },
          async () => {
            throw new Error('No tools');
          },
        ),
      ).toMatchObject({ status: 'error', error: 'workbench-discussion-claim-unavailable' });
      expect({ rootCalls, memberCalls }).toEqual(callsBeforeRead);
      if (scenario === 'third-round') {
        const b2Child = children[1];
        const b2Target = await host.ports.readNativeWorkbenchChildRoundTarget!({
          projectPath: root,
          parentSessionId: session.id,
          sessionId: b2Child,
        });
        const b2Plan = await host.ports.readNativeDiscussionPlan!({
          projectPath: root,
          sessionId: session.id,
          id: request.id,
        });
        const b2Raw = JSON.parse(
          await host.ports.readNativeWorkbenchDiscussion!({
            projectPath: root,
            sessionId: session.id,
            ref: { conversationId: b2Plan.ref.conversationId, entryId: b2Plan.ref.entryId },
          }),
        );
        const b2Usage = await host.ports.readNativeOperationUsage!({
          operation: b2Raw.data.operation,
        });
        const b2Receipts = await host.ports.readNativeOperationSourceReceipts!({
          operation: b2Raw.data.operation,
        });
        phase = 3;
        rootStep = 0;
        request = {
          ...request,
          id: 'third-natural-language-plan',
          members: [{ ...request.members[0], continueFrom: b2Target }],
          basis: { kind: 'proposal' },
        };
        let thirdDone = false;
        const third = send(
          'Continue the newly completed skeptic again, using its exact saved result and remaining original budget.',
        );
        void third
          .finally(() => {
            thirdDone = true;
          })
          .catch(() => undefined);
        await vi.waitFor(
          () => {
            if (thirdDone)
              throw new Error(JSON.stringify(runtime.getSession(session.id)!.messages.slice(-4)));
            expect(runtime.listPendingQuestions(session.id)).toHaveLength(1);
          },
          { timeout: 10000 },
        );
        expect(memberCalls).toBe(4);
        expect(rootCalls).toBe(8);
        const question = runtime.listPendingQuestions(session.id)[0];
        expect(question.discussionPlan!.id).toBe(request.id);
        const text = question.candidates![0].headline;
        await host.ports.answerNativeDiscussionPlan!({
          projectPath: root,
          sessionId: session.id,
          plan: question.discussionPlan!,
          questionId: question.questionId,
          answerId: 'genuine-third-author-answer',
          answer: { kind: 'candidate', index: 0, text },
        });
        await runtime.resolveQuestion(session.id, question.questionId, {
          kind: 'candidate',
          index: 0,
          text,
        });
        await third;
        expect(
          memberCalls,
          JSON.stringify(runtime.getSession(session.id)!.messages.slice(-4)),
        ).toBe(6);
        expect(rootCalls).toBe(10);
        expect(sourceReads).toBe(3);
        const allChildren = runtime.getSession(session.id)!.children;
        expect(allChildren).toHaveLength(3);
        expect(new Set(allChildren).size).toBe(3);
        const thirdPlan = await host.ports.readNativeDiscussionPlan!({
          projectPath: root,
          sessionId: session.id,
          id: request.id,
        });
        const thirdRaw = JSON.parse(
          await host.ports.readNativeWorkbenchDiscussion!({
            projectPath: root,
            sessionId: session.id,
            ref: { conversationId: thirdPlan.ref.conversationId, entryId: thirdPlan.ref.entryId },
          }),
        );
        expect(thirdRaw.data.request.members[0].continueFrom).toEqual(b2Target);
        expect(thirdRaw.data.members[0].executionBudget).toEqual(
          b2Raw.data.members[0].executionBudget,
        );
        expect(thirdRaw.data.members[0].executionBudget.operation).toEqual(b1);
        expect(thirdRaw.data.operation).not.toEqual(b1);
        expect(thirdRaw.data.operation).not.toEqual(b2Raw.data.operation);
        const b3Usage = await host.ports.readNativeOperationUsage!({
          operation: thirdRaw.data.operation,
        });
        expect(b3Usage.calls).toBe(3);
        expect(b3Usage.totalTokens).toBe(9);
        expect(
          await host.ports.readNativeOperationUsage!({ operation: b2Raw.data.operation }),
        ).toEqual(b2Usage);
        expect(
          await host.ports.readNativeOperationSourceReceipts!({ operation: b2Raw.data.operation }),
        ).toEqual(b2Receipts);
        const b3Receipts = await host.ports.readNativeOperationSourceReceipts!({
          operation: thirdRaw.data.operation,
        });
        expect(b3Receipts).toHaveLength(1);
        const cumulative = await host.ports.readNativeOperationUsage!({ operation: b1 });
        expect(cumulative.calls).toBe(beforeUsage.calls + 4);
        expect(cumulative.totalTokens).toBe(beforeUsage.totalTokens + 12);
        expect(cumulative.hasUnknown).toBe(false);
        const b3View = await host.ports.readNativeWorkbenchTaskView!({
          projectPath: root,
          parentSessionId: session.id,
          sessionId: allChildren[2],
        });
        if (b3View.status !== 'ok') throw new Error(JSON.stringify(b3View));
        expect(b3View.view.boundary).toMatchObject({
          status: 'available',
          value: {
            sourceConstraints: {
              status: 'available',
              value: [
                { target: b2Target, budgetOperation: b1 },
                { target, budgetOperation: b1 },
              ],
            },
          },
        });
        expect(
          await host.ports.readNativeWorkbenchChildRoundTarget!({
            projectPath: root,
            parentSessionId: session.id,
            sessionId: oldChild,
          }),
        ).toEqual(target);
        expect(
          await host.ports.readNativeWorkbenchChildRoundTarget!({
            projectPath: root,
            parentSessionId: session.id,
            sessionId: b2Child,
          }),
        ).toEqual(b2Target);
        const frozen = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          const bindingFor = (conversationId: string, requestId: string) =>
            (
              frozen
                .prepare(
                  'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                )
                .get(conversationId, requestId) as { binding_json: string }
            ).binding_json;
          const b3Binding = JSON.parse(
            bindingFor(thirdPlan.ref.conversationId, thirdRaw.data.operation.originalRequestId),
          );
          const b2Binding = JSON.parse(
            bindingFor(b2Plan.ref.conversationId, b2Raw.data.operation.originalRequestId),
          );
          expect(b3Binding.runBudget.budgetRef).not.toBe(
            JSON.parse(originalBinding).runBudget.budgetRef,
          );
          expect(b3Binding.runBudget.budgetRef).not.toBe(b2Binding.runBudget.budgetRef);
          expect(bindingFor(firstPlan.ref.conversationId, b1.originalRequestId)).toBe(
            originalBinding,
          );
          const latestTarget = await host.ports.readNativeWorkbenchChildRoundTarget!({
            projectPath: root,
            parentSessionId: session.id,
            sessionId: allChildren[2],
          });
          const childBinding = JSON.parse(
            bindingFor(latestTarget.conversationId, latestTarget.requestId),
          );
          expect(childBinding.runBudget).toEqual(JSON.parse(originalBinding).runBudget);
          expect(JSON.parse(childBinding.authority.revisions['closure.operation-lineage'])).toEqual(
            thirdRaw.data.members[0].executionBudget.lineage,
          );
        } finally {
          frozen.close();
        }
        const counts = { rootCalls, memberCalls, sourceReads };
        await host.close();
        hosts.splice(hosts.indexOf(host), 1);
        host = await open();
        const reopenedView = await host.ports.readNativeWorkbenchTaskView!({
          projectPath: root,
          parentSessionId: session.id,
          sessionId: allChildren[2],
        });
        if (reopenedView.status !== 'ok') throw new Error(JSON.stringify(reopenedView));
        expect({ ...reopenedView.view, observedAtMs: b3View.view.observedAtMs }).toEqual(
          b3View.view,
        );
        expect(await host.ports.readNativeOperationUsage!({ operation: b1 })).toEqual(cumulative);
        expect(
          await host.ports.readNativeOperationUsage!({ operation: b2Raw.data.operation }),
        ).toEqual(b2Usage);
        expect(
          await host.ports.readNativeOperationUsage!({ operation: thirdRaw.data.operation }),
        ).toEqual(b3Usage);
        expect(
          await host.ports.readNativeOperationSourceReceipts!({
            operation: thirdRaw.data.operation,
          }),
        ).toEqual(b3Receipts);
        expect({ rootCalls, memberCalls, sourceReads }).toEqual(counts);
      }
    }
  },
  60000,
);
