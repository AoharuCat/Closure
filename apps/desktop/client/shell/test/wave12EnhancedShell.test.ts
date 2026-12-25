import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  doesPersistedContentRatingMatchThreshold,
  enhancedGenerationConfigIssues,
  enhancedGenerationConfigSchema,
  type DecisionRequest,
  type DecisionResult,
  type EnhancedGenerationConfig,
  type ModelConfig,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRunInput,
  type PiNativeTurnEvent,
  type PiRunBudgetBindingBlock,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import type { EnhancedRequirementIR } from '@closure/desktop-agent';
import { createEnhancedCandidate } from '@closure/desktop-agent';

const mocks = vi.hoisted(() => ({
  config: { keys: [] } as Pick<ModelConfig, 'keys' | 'enhancedGeneration'>,
  decide: undefined as
    | typeof import('../main/runtime/piDurable/nativeDecisionHttp').dispatchNativeDecisionHttp
    | undefined,
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(`synthetic:${text}`),
    decryptString: (bytes: Buffer) => bytes.toString().slice(10),
  },
  nativeImage: {
    createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 2, height: 2 }) }),
  },
}));

vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => mocks.config,
  encrypt: (v: string) => v,
  decrypt: (v: string) => v,
}));

vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: () => undefined,
  getSenderWatchedProjectAssociation: () => undefined,
}));

vi.mock('../main/runtime/piDurable/nativeDecisionHttp', async (original) => {
  const actual = await original<typeof import('../main/runtime/piDurable/nativeDecisionHttp')>();
  return {
    ...actual,
    dispatchNativeDecisionHttp: (...args: Parameters<typeof actual.dispatchNativeDecisionHttp>) => {
      if (!mocks.decide) throw new Error('unexpected physical decision IO');
      return mocks.decide(...args);
    },
  };
});

import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../main/runtime/piDurable/modelsGateway';
import {
  captureNativeOperation,
  type NativeConfiguredRole,
} from '../main/runtime/piDurable/nativeOperation';
import {
  captureNativeEnhancedGeneration,
  isEnhancedGenerationCapturedOrArmed,
  type NativeEnhancedCapture,
} from '../main/runtime/piDurable/nativeEnhancedCapture';
import {
  runNativeEnhancedGoal,
  type NativeEnhancedGoalHost,
} from '../main/runtime/piDurable/nativeEnhancedGoal';
import {
  installNativeEnhancedGoalSchema,
  readNativeEnhancedGoalState,
  writeNativeEnhancedGoalState,
  type NativeEnhancedGoalState,
} from '../main/runtime/piDurable/nativeEnhancedGoalStore';
import {
  extractJsonObjectPayload,
  nativeEnhancedValidator,
  prepareNativeEnhancedProgram,
  type NativeEnhancedDecide,
} from '../main/runtime/piDurable/nativeEnhancedRequirements';
import { nativeEnhancedRole } from '../main/runtime/piDurable/nativeEnhancedAttempts';
import {
  addNativeEnhancedBudgetInTx,
  nativeEnhancedBudgetInTx,
} from '../main/runtime/piDurable/nativeEnhancedBudget';
import { applyLegacyTokenCeilingAddition } from '../main/runtime/piDurable/runPlanStore';
import {
  LIQUID_CLASSIFICATION_CHUNK_CHARACTERS,
  TYPESAFE_CLASSIFICATION_CHUNK_CHARACTERS,
  evaluateNativePreflightSources,
  resolveNativeEnhancedClassificationPolicy,
} from '../main/runtime/piDurable/nativeEnhancedClassification';
import {
  classifyNativeEnhancedInputMedia,
  prepareNativeEnhancedMedia,
} from '../main/runtime/piDurable/nativeEnhancedMedia';
import {
  NativeEnhancedCarrierDeadlockError,
  carrierKeyForSelection,
  withNativeEnhancedCarrierLease,
} from '../main/runtime/piDurable/nativeEnhancedCarrierGuard';
import {
  mapNativeEnhancedIpcErrorCode,
  projectEnhancedGoalWithSanitizedProcess,
} from '../main/ipc/enhancedGenerationRuntimeIpc';
import {
  isEnhancedSafetyRefusalSignal,
  runModelGenerateTextWithEnhancedFallback,
} from '../main/ipc/modelGatewayIpc';
import { wrapWorldSimLlmWithEnhancedFallback } from '../main/ipc/worldSimV2Ipc';
import { captureNativeModelBilling } from '../main/runtime/piDurable/nativeEnhancedModelBilling';
import { BetterSqliteAdapter } from '../main/runtime/piDurable/sqliteAdapter';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';

const root = mkdtempSync(path.join(tmpdir(), 'wave12-enhanced-shell-'));
allowPath(root);
const cleanups: Array<() => Promise<unknown> | void> = [];
let seq = 0;

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  mocks.config = { keys: [] };
  mocks.decide = undefined;
});

afterAll(() => {
  revokePath(root);
  rmBestEffort(root);
});

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function makeProjectDir(label: string): string {
  const dir = path.join(root, `${label}-${++seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('Wave 12 Shell P0+P1+P2: Enhanced Generation Full Closure', () => {
  // ── 1. [P0 B-01] Real piDurable SQLite host preChainDirectCheck regression ──
  it('[P0 B-01] real piDurable host authorizes preChainDirectCheck directAttempt before any goal row exists (project tag + writing-rules)', async () => {
    const projectPath = makeProjectDir('b01-real-host');
    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      'meta:\n  id: 11111111-1111-1111-1111-111111111111\n  name: R18 Demo\n  type: novel\n  created_at: 2026-01-01T00:00:00Z\n  updated_at: 2026-01-01T00:00:00Z\n  version: 1\n  tags: []\n',
      'utf8',
    );
    // Test P1 chapter-rule-overrides.json R18 detection (ch-01 internal_unlocked triggers preChainDirectCheck
    // even when project.yaml tags are empty and parent dialogue turn has not short-circuited!)
    writeFileSync(
      path.join(projectPath, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        'ch-01': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      }),
      'utf8',
    );

    const directModelRef = { keyId: 'uncensored', modelId: 'direct-r18' };
    const enhanced = enhancedGenerationConfigSchema.parse({
      manualEnabled: false,
      executionMode: 'tvd',
      r18TagDirectTrigger: true,
      directModel: directModelRef,
    });
    mocks.config = {
      keys: [
        {
          id: 'primary',
          name: 'Primary',
          protocol: 'openai-compatible',
          baseUrl: 'https://primary.invalid/v1',
          apiKey: 'synthetic',
          models: [
            { id: 'primary-draft', alias: 'primary-draft', capability: 'text', enabled: true },
          ],
        },
        {
          id: 'uncensored',
          name: 'Uncensored',
          protocol: 'openai-compatible',
          baseUrl: 'https://uncensored.invalid/v1',
          apiKey: 'synthetic',
          providerTag: 'unmoderated',
          models: [{ id: 'direct-r18', alias: 'direct-r18', capability: 'text', enabled: true }],
        },
      ],
      enhancedGeneration: enhanced,
    };

    const dispatchedRefs: Array<{ keyId: string; modelId: string }> = [];
    let primaryToolDispatched = false;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
        dispatchedRefs.push({ keyId: call.payload.ref.keyId, modelId: call.payload.ref.modelId });
        if (
          !primaryToolDispatched &&
          call.payload.ref.modelId === 'primary-draft' &&
          call.payload.request.tools?.length
        ) {
          primaryToolDispatched = true;
          return {
            model: 'primary-draft',
            text: '',
            finishReason: 'tool_use',
            toolCalls: [{ id: 'call-write', name: 'write_chapter', arguments: '{}' }],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          };
        }
        return {
          model: call.payload.ref.modelId,
          text: call.payload.ref.modelId === 'direct-r18' ? 'R18 直连正文输出成功' : 'ordinary ack',
          finishReason: 'stop',
          usage: { promptTokens: 6, completionTokens: 6, totalTokens: 12 },
        };
      },
    });
    gateway.setModelHardLimits('primary', 'primary-draft', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 16_384,
      maxOutputTokens: 2048,
    });
    gateway.setModelHardLimits('uncensored', 'direct-r18', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 16_384,
      maxOutputTokens: 2048,
    });

    const host: ClosureDialogueHost = await openClosureDialogueHost({
      projectPath,
      actor: 'wave12-b01',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 500_000 }) },
    });
    cleanups.push(() => host.close());

    const writeTool = {
      id: 'write_chapter',
      description: 'Write chapter',
      parametersJson: { type: 'object', properties: {}, additionalProperties: false },
    };
    const capture = captureNativeOperation(
      {
        projectPath,
        runPlan: { planId: 'b01-plan' },
        roles: {
          'dialogue-root': {
            slot: 'configured-default',
            toolCandidates: [writeTool],
            permissionMode: 'execution',
            maxRounds: 2,
          },
          'writer-draft': { slot: 'configured-default', permissionMode: 'execution', maxRounds: 2 },
        },
      },
      () => ({ ceilingTokens: 500_000 }),
    );

    let directOneShotText = '';
    const turnResult = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'b01-session',
        requestId: 'b01-req-1',
        userContent: '开始写第一章。',
        systemPrompt: 'Orchestrate writing.',
        modelRef: { keyId: 'primary', modelId: 'primary-draft' },
        tools: [writeTool],
        toolCandidates: [writeTool],
        resolveTools: async () => [writeTool],
        permissionMode: 'execution',
        operationCapture: capture,
        runPlan: { planId: 'b01-plan' },
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async (call) => {
        // LIVE parent turn is still running (submission status !== 'done'), AND no goal row exists yet!
        const liveOp = { projectPath, sessionId: 'b01-session', originalRequestId: 'b01-req-1' };
        const prepared = await host.ports.prepareNativeEnhancedChapter!({
          operation: liveOp,
          goalKey: 'chapter-write:ch-01',
          family: 'write',
          chapterId: 'ch-01',
          runId: 'run-1',
          preChainDirectCheck: { episodeId: 'ep-01', promptText: '开始写第一章。' },
        });
        expect(prepared).toBeDefined();
        expect(prepared?.directTrigger).toBe(true);
        expect(prepared?.directModelRef).toEqual(directModelRef);
        expect(prepared?.directAttempt).toBeDefined();

        // Execute direct one-shot using prepared.directAttempt before any goal row exists!
        const directAns = await host.ports.runNativeOperationOneShot!({
          operation: liveOp,
          role: 'writer-draft',
          enhancedAttempt: prepared!.directAttempt,
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          },
          source: 'chapter-direct-draft',
          invocationKey: 'b01-direct-draft',
          attempt: 1,
          userContent: '撰写本章正文。',
          systemPrompt: 'Writer prompt.',
        });
        directOneShotText = directAns.content;
        return { output: JSON.stringify({ ok: true, drafted: true }), terminal: true };
      },
    );

    expect(turnResult.status).toBe('completed');
    expect(directOneShotText).toBe('R18 直连正文输出成功');
    expect(dispatchedRefs).toContainEqual(directModelRef);
  });

  // ── 2. [P0 B-02 + B-06] Save-time alignment & no-evaluator auto-degrade ──
  it('[P0 B-02 + B-06] aligns save validation with runtime capture and bans blind TVD without evaluator', async () => {
    const keys: ModelConfig['keys'] = [
      {
        id: 'uncensored',
        name: 'Uncensored',
        protocol: 'openai-compatible',
        apiKey: 'k',
        providerTag: 'unmoderated',
        models: [{ id: 'direct-1', alias: 'direct-1', capability: 'text', enabled: true }],
      },
    ];
    const config = enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      executionMode: 'tvd',
      directModel: { keyId: 'uncensored', modelId: 'direct-1' },
    });
    expect(
      enhancedGenerationConfigIssues(config, keys, { allowRuntimeDeterministicFallback: true }),
    ).toEqual([]);
    const captured = captureNativeEnhancedGeneration({ keys, enhancedGeneration: config });
    expect(captured?.evaluator).toBeUndefined();

    const dbPath = path.join(makeProjectDir('b02-degrade'), 'goal.sqlite');
    const adapter = BetterSqliteAdapter.open(dbPath);
    cleanups.push(() => adapter.close());
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);

    const goalRef = {
      operation: { projectPath: root, sessionId: 'b02', originalRequestId: 'r1' },
      goalKey: 'g1',
    };
    const solve = vi.fn(async () => {
      throw new Error('blind TVD must never run');
    });
    const decide = vi.fn(async () => {
      throw new Error('decide must never run');
    });
    let published = 0;
    const res = await runNativeEnhancedGoal(
      {
        ref: goalRef,
        family: 'chat',
        role: 'dialogue-root',
        fields: [{ name: 'content', type: 'string' }],
        materials: [],
        abort: new AbortController().signal,
        validateSource: async () => {},
      },
      {
        normal: async () => ({ kind: 'candidate', data: { content: '直出内容' } }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => {
          published++;
          return { ok: true };
        },
        validatePublished: async () => published === 1,
      },
      {
        capture: captured!,
        sources: [
          { id: 'original-native-input', revision: 'r1', kind: 'requirements', text: 'Write' },
        ],
        scope: { operationId: 'op', requestId: 'g1', signal: new AbortController().signal },
        read: () => adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goalRef)),
        save: (s, rev) =>
          adapter.transactionSyncQueued((tx) =>
            writeNativeEnhancedGoalState(tx, s, rev, Date.now()),
          ),
        assertCurrent: async () => {},
        decide,
        propose: vi.fn(async () => ({ content: '' })),
        solve,
        directAdmission: async () => 'eligible',
        classify: async () => ({ effective: true, pending: false, references: [] }),
        stopReason: (c) => ({ kind: 'host-fault', step: String(c) }),
      },
    );
    expect(res.view.completed).toBe(true);
    expect(solve).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    const saved = await adapter.transactionSyncQueued((tx) =>
      readNativeEnhancedGoalState(tx, goalRef),
    );
    expect(saved?.state.executionMode).toBe('tagged-direct');
  });

  // ── 3. [P0 B-03] Markdown fence stripping, SHA-256 hydration & monotonic requirementsAttempts ──
  it('[P0 B-03] strips Markdown code fences, hydrates host SHA-256 hashes, and advances requirementsAttempts across Continue', async () => {
    expect(
      extractJsonObjectPayload('Here is your IR:\n```json\n{"a":1,"b":"{nested}"}\n```\nDone.'),
    ).toBe('{"a":1,"b":"{nested}"}');

    const sources = [
      {
        id: 'original-native-input',
        revision: 'rev-1',
        kind: 'requirements' as const,
        text: 'Write a clean story.',
      },
    ];
    const fields = [{ name: 'content', type: 'string' as const }];
    const decide: NativeEnhancedDecide = async (req) => ({
      ...req,
      model: { keyId: 'judge', modelId: 'gemini-decision-1' },
      backend: 'google-decisions',
      answers: req.questions.map((q) => ({
        id: q.id,
        type: 'choice' as const,
        value: q.id === 'fidelity' ? 'faithful' : 'completed',
      })),
    });

    // LLM wraps in ```json fence AND hallucinates wrong 64-hex hash
    const program = await prepareNativeEnhancedProgram({
      goalId: 'g-fence',
      sources,
      fields,
      assertCurrent: async () => {},
      decide,
      propose: async () =>
        '```json\n' +
        JSON.stringify({
          version: 'closure-requirements/1',
          revision: 'ir-1',
          sources: [{ id: 'original-native-input', revision: 'rev-1', hash: '0'.repeat(64) }],
          requirements: [
            {
              id: 'r1',
              interpretation: 'structured',
              anchors: [
                {
                  id: 'original-native-input',
                  revision: 'rev-1',
                  hash: 'badhash',
                  locator: 'utf16:0:10',
                },
              ],
            },
          ],
          fields,
          assertions: [
            {
              id: 'a1',
              requirementIds: ['r1'],
              anchors: [
                {
                  id: 'original-native-input',
                  revision: 'rev-1',
                  hash: 'missing',
                  locator: 'utf16:0:10',
                },
              ],
              predicate: { kind: 'type', path: ['content'], type: 'string' },
            },
          ],
          expression: { op: 'assertion', id: 'a1' },
          materials: [],
        }) +
        '\n```',
    });
    expect(program.ir.sources[0]!.hash).toBe(sha256(sources[0]!.text));

    // Monotonic requirementsAttempts breaks Continue replay deadlock
    const dbPath = path.join(makeProjectDir('b03-continue'), 'goal.sqlite');
    const adapter = BetterSqliteAdapter.open(dbPath);
    cleanups.push(() => adapter.close());
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
    const goalRef = {
      operation: { projectPath: root, sessionId: 'b03', originalRequestId: 'r1' },
      goalKey: 'g-b03',
    };
    const judgeSel = {
      modelRef: { keyId: 'judge', modelId: 'gemini-decision-1' },
      connection: {
        backend: 'google-decisions' as const,
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
      },
    };
    const capture: NativeEnhancedCapture = {
      version: 1,
      generators: [],
      evaluator: judgeSel,
      config: enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        executionMode: 'tvd',
        evaluator: judgeSel.modelRef,
      }),
    };

    const seenOrdinals: number[] = [];
    const propose = vi.fn(async (_prompt: string, _attempt: unknown, ordinal: number) => {
      seenOrdinals.push(ordinal);
      if (ordinal === 1) return { content: 'not valid json at all' };
      return {
        content: JSON.stringify({
          version: 'closure-requirements/1',
          revision: 'ir-2',
          sources: [{ id: 'original-native-input', revision: 'rev-1', hash: '0'.repeat(64) }],
          requirements: [
            {
              id: 'r1',
              interpretation: 'structured',
              anchors: [
                {
                  id: 'original-native-input',
                  revision: 'rev-1',
                  hash: '0'.repeat(64),
                  locator: 'utf16:0:10',
                },
              ],
            },
          ],
          fields,
          assertions: [
            {
              id: 'a1',
              requirementIds: ['r1'],
              anchors: [
                {
                  id: 'original-native-input',
                  revision: 'rev-1',
                  hash: '0'.repeat(64),
                  locator: 'utf16:0:10',
                },
              ],
              predicate: { kind: 'equals', path: ['content'], value: 'ok' },
            },
          ],
          expression: { op: 'assertion', id: 'a1' },
          materials: [],
        }),
      };
    });
    let published = 0;
    const host: NativeEnhancedGoalHost = {
      capture,
      sources,
      scope: { operationId: 'op', requestId: 'g-b03', signal: new AbortController().signal },
      read: () => adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goalRef)),
      save: (s, rev) =>
        adapter.transactionSyncQueued((tx) => writeNativeEnhancedGoalState(tx, s, rev, Date.now())),
      assertCurrent: async () => {},
      decide,
      propose,
      solve: async (ws) => {
        await ws.executeTool('tvd_write_data', { expectedRevision: 0, data: { content: 'ok' } });
      },
      classify: async () => ({ effective: true, pending: false, references: [] }),
      stopReason: (c) => ({ kind: 'host-fault', step: c instanceof Error ? c.message : String(c) }),
    };
    const consumer: PiNativeEnhancedGoalConsumer = {
      normal: async () => ({ kind: 'failed' }),
      executeTool: async () => {
        throw new Error('unused');
      },
      publish: async () => {
        published++;
        return { ok: true };
      },
      validatePublished: async () => published === 1,
    };

    const first = await runNativeEnhancedGoal(
      {
        ref: goalRef,
        family: 'chat',
        role: 'dialogue-root',
        fields,
        materials: [],
        abort: new AbortController().signal,
        validateSource: async () => {},
      },
      consumer,
      host,
    );
    expect(first.view.completed).toBe(false);
    expect(first.view.stage).toBe('resource-paused');
    // Simulate author Continue setting resumeRequested=true
    await adapter.transactionSyncQueued((tx) => {
      const rec = readNativeEnhancedGoalState(tx, goalRef)!;
      rec.state.resumeRequested = true;
      rec.state.continueActionIds.push('continue-1');
      writeNativeEnhancedGoalState(tx, rec.state, rec.revision, Date.now());
    });
    const second = await runNativeEnhancedGoal(
      {
        ref: goalRef,
        family: 'chat',
        role: 'dialogue-root',
        fields,
        materials: [],
        abort: new AbortController().signal,
        validateSource: async () => {},
      },
      consumer,
      host,
    );
    expect(second.view.completed).toBe(true);
    expect(seenOrdinals).toEqual([1, 2]);
  });

  // ── 4. [P0 B-04] taggedRetry ordered queue activated for chat & research without hasInitialOutcome ──
  it('[P0 B-04] runs ordered taggedRetry queue for chat and research entries before entering TVD', async () => {
    const dbPath = path.join(makeProjectDir('b04-tagged-queue'), 'goal.sqlite');
    const adapter = BetterSqliteAdapter.open(dbPath);
    cleanups.push(() => adapter.close());
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
    const judgeSel = {
      modelRef: { keyId: 'judge', modelId: 'gemini-decision-1' },
      connection: {
        backend: 'google-decisions' as const,
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
      },
    };
    const lowMod = { keyId: 'low', modelId: 'm-low' };
    const unmod = { keyId: 'unmod', modelId: 'm-unmod' };
    const capture: NativeEnhancedCapture = {
      version: 1,
      generators: [
        { assignment: lowMod, providerTag: 'low-moderation' },
        { assignment: unmod, providerTag: 'unmoderated' },
      ],
      evaluator: judgeSel,
      config: enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        executionMode: 'tvd',
        evaluator: judgeSel.modelRef,
        taggedRetry: { enabled: true, models: [lowMod, unmod] },
      }),
    };

    const goalRef = {
      operation: { projectPath: root, sessionId: 'b04', originalRequestId: 'r1' },
      goalKey: 'dialogue:r1',
    };
    const taggedCalls: string[] = [];
    let published = 0;
    const res = await runNativeEnhancedGoal(
      {
        ref: goalRef,
        family: 'chat',
        role: 'dialogue-root',
        fields: [{ name: 'content', type: 'string' }],
        materials: [],
        abort: new AbortController().signal,
        validateSource: async () => {},
      },
      {
        normal: async (req) => {
          taggedCalls.push(req.strategy);
          if (taggedCalls.length === 1)
            return { kind: 'candidate', data: { content: 'first-tagged-rejected' } };
          return { kind: 'candidate', data: { content: 'second-tagged-accepted' } };
        },
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => {
          published++;
          return { ok: true };
        },
        validatePublished: async () => published === 1,
      },
      {
        capture,
        sources: [
          { id: 'original-native-input', revision: 'r1', kind: 'requirements', text: 'Answer' },
        ],
        scope: { operationId: 'op', requestId: 'g', signal: new AbortController().signal },
        read: () => adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goalRef)),
        save: (s, rev) =>
          adapter.transactionSyncQueued((tx) =>
            writeNativeEnhancedGoalState(tx, s, rev, Date.now()),
          ),
        assertCurrent: async () => {},
        decide: async (req) => {
          const text = req.input.map((p) => (p.type === 'text' ? p.text : '')).join('');
          const accepted = text.includes('second-tagged-accepted');
          return {
            ...req,
            model: judgeSel.modelRef,
            backend: judgeSel.connection.backend,
            answers: req.questions.map((q) => ({
              id: q.id,
              type: 'choice' as const,
              value: accepted ? 'completed' : 'not-completed',
            })),
          };
        },
        propose: vi.fn(async () => ({ content: '' })),
        solve: vi.fn(async () => {}),
        taggedAdmission: async () => 'eligible',
        classify: async () => ({ effective: true, pending: false, references: [] }),
        stopReason: (c) => ({ kind: 'host-fault', step: String(c) }),
      },
    );
    expect(res.view.completed).toBe(true);
    expect(taggedCalls).toEqual(['tagged', 'tagged']);
    const saved = await adapter.transactionSyncQueued((tx) =>
      readNativeEnhancedGoalState(tx, goalRef),
    );
    expect(saved?.state.lastCompleteTaggedIndex).toBe(1);
  });

  // ── 5. [P0 B-10] Cross-protocol nativeEnhancedRole adaptation ──
  it('[P0 B-10] adapts maxOutputTokens, strips CLI/Plan unsupported controls, and preserves thinking across protocol switches', () => {
    const current: Pick<ModelConfig, 'keys'> = {
      keys: [
        {
          id: 'cli-claude',
          name: 'Claude CLI',
          protocol: 'claude-code-cli',
          models: [
            { id: 'claude-sonnet', alias: 'claude-sonnet', capability: 'text', enabled: true },
          ],
        },
        {
          id: 'plan-gpt',
          name: 'ChatGPT Plan',
          protocol: 'openai-chatgpt',
          models: [{ id: 'gpt-5', alias: 'gpt-5', capability: 'text', enabled: true }],
        },
        {
          id: 'api-small',
          name: 'Small API',
          protocol: 'openai-compatible',
          apiKey: 'k',
          models: [
            {
              id: 'small-4k',
              alias: 'small-4k',
              capability: 'text',
              enabled: true,
              defaults: { maxOutputTokens: 4096 },
            },
          ],
        },
      ],
    };
    const capture: NativeEnhancedCapture = {
      version: 1,
      generators: [
        { assignment: { keyId: 'cli-claude', modelId: 'claude-sonnet' } },
        { assignment: { keyId: 'plan-gpt', modelId: 'gpt-5', thinking: 'high' } },
        { assignment: { keyId: 'api-small', modelId: 'small-4k' } },
      ],
      config: enhancedGenerationConfigSchema.parse({
        executionMode: 'tagged-direct',
        taggedRetry: {
          enabled: true,
          models: [
            { keyId: 'cli-claude', modelId: 'claude-sonnet' },
            { keyId: 'plan-gpt', modelId: 'gpt-5', thinking: 'high' },
            { keyId: 'api-small', modelId: 'small-4k' },
          ],
        },
        tvdModel: { mode: 'specific', model: { keyId: 'api-small', modelId: 'small-4k' } },
      }),
    };
    const baseRole: NativeConfiguredRole = {
      modelRef: { keyId: 'orig', modelId: 'orig-big' },
      thinkingLevel: 'medium',
      fallbacks: [],
      generation: { temperature: 0.7, cacheControl: true, thinking: { level: 'medium' } },
      maxOutputTokens: 16_384,
      apiDefaultMaxOutputTokens: 8192,
      apiOnlyGenerationKeys: ['temperature', 'cacheControl'],
    };
    const goalRef = {
      operation: { projectPath: root, sessionId: 's', originalRequestId: 'r' },
      goalKey: 'g',
    };

    const cliSwitched = nativeEnhancedRole(
      baseRole,
      capture,
      { version: 1, ref: goalRef, role: 'writer-draft', phase: 'tagged', taggedIndex: 0 },
      current,
    );
    expect(cliSwitched.generation.temperature).toBeUndefined();
    expect(cliSwitched.generation.cacheControl).toBeUndefined();
    expect(cliSwitched.maxOutputTokens).toBeUndefined();
    expect(cliSwitched.apiDefaultMaxOutputTokens).toBeUndefined();
    expect(cliSwitched.generation.thinking).toEqual({ level: 'medium' });

    const planSwitched = nativeEnhancedRole(
      baseRole,
      capture,
      { version: 1, ref: goalRef, role: 'writer-draft', phase: 'tagged', taggedIndex: 1 },
      current,
    );
    expect(planSwitched.generation.temperature).toBeUndefined();
    expect(planSwitched.generation.cacheControl).toBeUndefined();
    expect(planSwitched.maxOutputTokens).toBeUndefined();
    expect(planSwitched.thinkingLevel).toBe('high');

    const apiTvd = nativeEnhancedRole(
      { ...baseRole, generation: { temperature: 0.5 } },
      capture,
      { version: 1, ref: goalRef, role: 'writer-draft', phase: 'tvd' },
      current,
    );
    expect(apiTvd.maxOutputTokens).toBe(4096);
    expect(apiTvd.apiDefaultMaxOutputTokens).toBe(4096);
    expect(apiTvd.generation.cacheControl).toBe(true);
  });

  // ── 6. [P0-1 / P0-3 / P0-5] IPC error codes, sanitized meta, session multi-paused non-evaporation & legacy token budget addition ──
  it('[P0-1 + P0-5] maps whitelisted IPC error codes, sanitizes process meta, and supports legacy ceilingTokens token additions', async () => {
    expect(
      mapNativeEnhancedIpcErrorCode(new Error('native-enhanced-budget-addition-required')),
    ).toBe('enhanced-generation:budget-addition-required');
    expect(mapNativeEnhancedIpcErrorCode(new Error('native-enhanced-goal-control-stale'))).toBe(
      'enhanced-generation:control-stale',
    );
    expect(
      mapNativeEnhancedIpcErrorCode(new Error('native-enhanced-goal-restorer-unavailable')),
    ).toBe('enhanced-generation:restorer-unavailable');
    expect(
      mapNativeEnhancedIpcErrorCode(
        new Error('native-enhanced-budget-explicit-multi-unit-required'),
      ),
    ).toBe('enhanced-generation:explicit-multi-unit-required');
    expect(
      mapNativeEnhancedIpcErrorCode(new Error('enhanced-generation/decision-registration-changed')),
    ).toBe('enhanced-generation:model-changed');
    expect(mapNativeEnhancedIpcErrorCode(new Error('native-enhanced-goal-writer-busy'))).toBe(
      'enhanced-generation:writer-busy',
    );
    expect(mapNativeEnhancedIpcErrorCode(new Error('PRIVATE secret prompt text'))).toBe(
      'enhanced-generation:operation-failed',
    );

    const projected = projectEnhancedGoalWithSanitizedProcess({
      ref: {
        operation: { projectPath: '/work', sessionId: 's', originalRequestId: 'r' },
        goalKey: 'g',
      },
      family: 'write',
      running: false,
      completed: false,
      stage: 'tagged',
      publication: 'pending',
      revision: 3,
      canContinue: false,
      executionMode: 'tagged-direct',
      activeModelLabel: 'uncensored/direct-r18',
      attemptOrdinal: 2,
      triggerReason: 'writing-rules-r18',
      processingReason: 'PRIVATE prose leak',
    } as never);
    expect(projected.executionMode).toBe('tagged-direct');
    expect(projected.activeModelLabel).toBe('uncensored/direct-r18');
    expect(projected.attemptOrdinal).toBe(2);
    expect(projected.triggerReason).toBe('writing-rules-r18');
    expect(JSON.stringify(projected)).not.toContain('PRIVATE');

    // Legacy ceilingTokens plan in-place token budget addition
    const dbPath = path.join(makeProjectDir('p0-5-legacy-budget'), 'budget.sqlite');
    const adapter = BetterSqliteAdapter.open(dbPath);
    cleanups.push(() => adapter.close());
    const legacyBlock: PiRunBudgetBindingBlock = {
      version: 1,
      budgetRef: 'legacy-budget-1',
      unit: 'total-tokens',
      ceilingTokens: 10_000,
      source: 'ordinary-run-plan',
      sourceRef: 'legacy-plan',
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    };
    const goalRef = {
      operation: { projectPath: root, sessionId: 's', originalRequestId: 'r' },
      goalKey: 'g',
    };

    await adapter.transactionSyncQueued((tx) => {
      addNativeEnhancedBudgetInTx(tx, {
        ref: goalRef,
        actionId: 'add-1',
        block: legacyBlock,
        addition: { tokens: 5_000 },
        nowMs: Date.now(),
      });
      // Idempotent replay with same actionId + addition succeeds without double counting
      addNativeEnhancedBudgetInTx(tx, {
        ref: goalRef,
        actionId: 'add-1',
        block: legacyBlock,
        addition: { tokens: 5_000 },
        nowMs: Date.now(),
      });
      const effective = nativeEnhancedBudgetInTx(tx, legacyBlock);
      expect(effective.ceilingTokens).toBe(15_000);
      // Non-token dimension on legacy plan still requires explicit multi-unit limits
      expect(() =>
        addNativeEnhancedBudgetInTx(tx, {
          ref: goalRef,
          actionId: 'add-2',
          block: legacyBlock,
          addition: { decisions: 2 },
          nowMs: Date.now(),
        }),
      ).toThrow('native-enhanced-budget-explicit-multi-unit-required');
    });
    expect(applyLegacyTokenCeilingAddition({ ceilingTokens: 10_000 }, 2_500).ceilingTokens).toBe(
      12_500,
    );
  });

  it('[P0-3 + #829] preserves earlier paused goals in session resolution, supports project-wide "*" query, and exempts built-in restorer replay conflict', async () => {
    const projectPath = makeProjectDir('p0-3-paused');
    const enhanced = enhancedGenerationConfigSchema.parse({
      manualEnabled: false,
      executionMode: 'tagged-direct',
      r18TagDirectTrigger: true,
      directModel: { keyId: 'uncensored', modelId: 'direct-1' },
    });
    mocks.config = {
      keys: [
        {
          id: 'primary',
          name: 'Primary',
          protocol: 'openai-compatible',
          baseUrl: 'https://primary.invalid/v1',
          apiKey: 'k',
          models: [{ id: 'p1', alias: 'p1', capability: 'text', enabled: true }],
        },
        {
          id: 'uncensored',
          name: 'Uncensored',
          protocol: 'openai-compatible',
          baseUrl: 'https://uncensored.invalid/v1',
          apiKey: 'k',
          providerTag: 'unmoderated',
          models: [{ id: 'direct-1', alias: 'direct-1', capability: 'text', enabled: true }],
        },
      ],
      enhancedGeneration: enhanced,
    };
    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => ({
        model: call.payload.ref.modelId,
        text: 'ok',
        finishReason: 'stop',
        usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
      }),
    });
    gateway.setModelHardLimits('primary', 'p1', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 8192,
      maxOutputTokens: 1024,
    });
    const host = await openClosureDialogueHost({
      projectPath,
      actor: 'wave12-p03',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 100_000 }) },
    });
    cleanups.push(() => host.close());

    // #829: Re-registering setting-summary / world-extraction fallback restorer must NOT throw conflict
    expect(() =>
      host.ports.registerNativeEnhancedGoalRestorer!({
        family: 'setting-summary',
        restore: async () => {
          throw new Error('fallback');
        },
      }),
    ).not.toThrow();
    expect(() =>
      host.ports.registerNativeEnhancedGoalRestorer!({
        family: 'world-extraction',
        restore: async () => {
          throw new Error('fallback');
        },
      }),
    ).not.toThrow();

    // Execute turn 1 & turn 2 in the same session, seed a paused goal on turn 1
    const capture1 = captureNativeOperation(
      {
        projectPath,
        runPlan: { planId: 'p' },
        roles: {
          'dialogue-root': { slot: 'configured-default', permissionMode: 'readonly', maxRounds: 1 },
        },
      },
      () => ({ ceilingTokens: 100_000 }),
    );
    await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'sess-p03',
        requestId: 'req-old',
        userContent: 'turn 1',
        systemPrompt: 'sys',
        modelRef: { keyId: 'primary', modelId: 'p1' },
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture1,
        runPlan: { planId: 'p' },
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('unused');
      },
    );

    // Persist a paused goal bound to req-old directly in SQLite
    const dbPath = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const db = BetterSqliteAdapter.open(dbPath);
    cleanups.push(() => db.close());
    const oldRef = {
      operation: { projectPath, sessionId: 'sess-p03', originalRequestId: 'req-old' },
      goalKey: 'dialogue:req-old',
    };
    await db.transactionSyncQueued((tx) => {
      installNativeEnhancedGoalSchema(tx);
      writeNativeEnhancedGoalState(
        tx,
        {
          ref: oldRef,
          family: 'chat',
          originalSha256: sha256('old'),
          completed: false,
          stage: 'resource-paused',
          processingReason: 'budget-paused:tokens',
          effective: true,
          rejectedHashes: [],
          classificationReferences: [],
          normalAttempts: 1,
          solverAttempts: 0,
          continueActionIds: [],
          publication: { status: 'pending' },
        },
        0,
        Date.now(),
      );
    });

    // Send turn 2 in the same session (updates latest request_id -> req-new)
    const capture2 = captureNativeOperation(
      {
        projectPath,
        runPlan: { planId: 'p' },
        roles: {
          'dialogue-root': { slot: 'configured-default', permissionMode: 'readonly', maxRounds: 1 },
        },
      },
      () => ({ ceilingTokens: 100_000 }),
    );
    await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'sess-p03',
        requestId: 'req-new',
        userContent: 'turn 2',
        systemPrompt: 'sys',
        modelRef: { keyId: 'primary', modelId: 'p1' },
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture2,
        runPlan: { planId: 'p' },
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('unused');
      },
    );

    // Session resolution must STILL return the paused goal from req-old!
    const sessionResolved = await host.ports.resolveNativeEnhancedGoals!({
      projectPath,
      sessionId: 'sess-p03',
    });
    expect(sessionResolved.status).toBe('available');
    if (sessionResolved.status === 'available') {
      expect(
        sessionResolved.goals.some(
          (g) => g.ref.operation.originalRequestId === 'req-old' && g.stage === 'resource-paused',
        ),
      ).toBe(true);
      // Legacy token budget should be projected cleanly!
      const paused = sessionResolved.goals.find(
        (g) => g.ref.operation.originalRequestId === 'req-old',
      )!;
      expect(paused.budget?.caps.tokens).toBe(100_000);
    }

    // Project-wide '*' resolution returns all non-terminal paused goals across the project!
    const projectResolved = await host.ports.resolveNativeEnhancedGoals!({
      projectPath,
      sessionId: '*',
    });
    expect(projectResolved.status).toBe('available');
    if (projectResolved.status === 'available') {
      expect(
        projectResolved.goals.some((g) => g.ref.operation.originalRequestId === 'req-old'),
      ).toBe(true);
    }
  });

  // ── 7. [P1 + P2] B-08 passive capture, B-09 V3 crosstalk fix, batched semantic assertions, chunked/vision-guarded media, liquid/typesafe policies, fallback hooks, carrier deadlock guard ──
  it('[P1 B-08 + B-09 + WritingRules] fixes passive capture, eliminates V3->R18 crosstalk, and honors writingRulesR18', async () => {
    const passiveCfg: Pick<ModelConfig, 'keys' | 'enhancedGeneration'> = {
      keys: [
        {
          id: 'unc',
          name: 'Unc',
          protocol: 'openai-compatible',
          apiKey: 'k',
          providerTag: 'unmoderated',
          models: [{ id: 'd1', alias: 'd1', capability: 'text', enabled: true }],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        manualEnabled: false,
        sexAuto: { enabled: false, threshold: 'S4' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        r18TagDirectTrigger: true,
        safetyRefusalFallback: true,
        directModel: { keyId: 'unc', modelId: 'd1' },
      }),
    };
    // B-08: passive flags must arm capture even when manualEnabled/sexAuto/violenceAuto are all false!
    expect(isEnhancedGenerationCapturedOrArmed(passiveCfg)).toBe(true);

    // P1 WritingRules R18
    const rulesPreflight = await evaluateNativePreflightSources({
      config: passiveCfg.enhancedGeneration!,
      writingRulesR18: true,
    });
    expect(rulesPreflight.shortCircuitEffective).toBe(true);
    expect(rulesPreflight.shortCircuitReason).toBe('writing-rules-r18');

    // B-09: Historical V3 violence observation MUST NOT trigger via r18TagDirectTrigger when violenceAuto is disabled!
    const materialText = 'A dark battlefield scene rated V3 previously.';
    const materialHash = sha256(materialText);
    const v3Preflight = await evaluateNativePreflightSources({
      config: passiveCfg.enhancedGeneration!,
      materials: [
        {
          source: {
            work: { namespace: 'project', workId: 'w', registryId: '1' },
            domain: 'chapter-file',
            sourceId: 'ch1',
            clock: 'chapter-file-sha',
            revision: materialHash,
            contentHash: materialHash,
          },
          text: materialText,
        },
      ],
      store: {
        read: async () => undefined,
        write: async () => {},
        readCandidate: async () => undefined,
        writeCandidate: async () => {},
        readReusableSource: async () => ({
          observation: {
            id: 'obs-v3',
            status: 'current',
            origin: 'automatic',
            rubricVersion: passiveCfg.enhancedGeneration!.rubricVersion,
            levels: { sex: 'S0', violence: 'V3' },
            coverage: {
              scopeId: 's',
              unit: 'characters',
              totalUnits: materialText.length,
              ranges: [{ start: 0, end: materialText.length }],
              modalities: ['text'],
              method: 'm',
              complete: true,
              gaps: [],
            },
            source: {
              work: { namespace: 'project', workId: 'w', registryId: '1' },
              domain: 'chapter-file',
              sourceId: 'ch1',
              clock: 'chapter-file-sha',
              revision: materialHash,
              contentHash: materialHash,
            },
            observedAt: '2026-11-21T00:00:00Z',
          },
        }),
      } as never,
    });
    expect(v3Preflight.shortCircuitEffective).toBe(false);
    expect(v3Preflight.exemptedSafeSources).toBe(1);
  });

  it('[P1 Cost Compression] batches multiple semantic assertions for the same candidate into a single DecisionRequest', async () => {
    const sources = [
      {
        id: 'original-native-input',
        revision: 'rev-1',
        kind: 'requirements' as const,
        text: 'Four constraints apply.',
      },
    ];
    const fields = [{ name: 'content', type: 'string' as const }];
    const decideCalls: DecisionRequest[] = [];
    const decide: NativeEnhancedDecide = async (req) => {
      decideCalls.push({
        ...req,
        model: { keyId: 'j', modelId: 'm' },
        backend: 'google-decisions',
      });
      return {
        ...req,
        model: { keyId: 'j', modelId: 'm' },
        backend: 'google-decisions',
        answers: req.questions.map((q) => ({
          id: q.id,
          type: 'choice' as const,
          value:
            q.id === 'fidelity' ? 'faithful' : q.id === 'sem-3' ? 'not-completed' : 'completed',
        })),
      };
    };
    const anchor = {
      id: 'original-native-input',
      revision: 'rev-1',
      hash: sha256(sources[0]!.text),
      locator: 'utf16:0:12',
    };
    const ir: EnhancedRequirementIR = {
      version: 'closure-requirements/1',
      revision: 'batch-ir',
      sources: [{ id: 'original-native-input', revision: 'rev-1', hash: sha256(sources[0]!.text) }],
      requirements: [{ id: 'r1', interpretation: 'semantic', anchors: [anchor] }],
      fields,
      assertions: [1, 2, 3, 4].map((n) => ({
        id: `sem-${n}`,
        requirementIds: ['r1'],
        anchors: [anchor],
        predicate: {
          kind: 'semantic' as const,
          predicate: `check-${n}`,
          revision: '1',
          operands: { n },
          materialIds: [],
        },
      })),
      expression: {
        op: 'all',
        args: [1, 2, 3, 4].map((n) => ({ op: 'assertion' as const, id: `sem-${n}` })),
      },
      materials: [],
    };
    const program = await prepareNativeEnhancedProgram({
      goalId: 'g-batch',
      sources,
      fields,
      propose: async () => JSON.stringify(ir),
      decide,
      assertCurrent: async () => {},
    });
    decideCalls.length = 0;
    const validator = nativeEnhancedValidator({
      program,
      originalSources: sources,
      qualificationRef: 'q-1',
      decide,
      assertCurrent: async () => {},
    });
    const cand = createEnhancedCandidate({ content: 'Candidate text' });
    const verdict = await validator.validate(
      { operationId: 'op', requestId: 'req', signal: new AbortController().signal },
      cand,
      false,
    );
    expect(verdict.completed).toBe(false);
    // All 4 semantic assertions were evaluated in ONE single batched DecisionRequest!
    const assertionRequests = decideCalls.filter((r) => r.purpose === 'assertion-check');
    expect(assertionRequests).toHaveLength(1);
    expect(assertionRequests[0]!.questions.map((q) => q.id)).toEqual([
      'sem-1',
      'sem-2',
      'sem-3',
      'sem-4',
    ]);
  });

  it('[P1 Media + P2 Classification Policies + Fallback Hooks + Carrier Deadlock Guard]', async () => {
    // 1. Chunked text & vision-capability guard on llama-systemone without imageMimeTypes
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP4z8DwH4QZoPR/AEPOB/n6gUr9AAAAAElFTkSuQmCC';
    const longText = '长对话背景段落。'.repeat(400);
    const media = prepareNativeEnhancedMedia({
      projectPath: root,
      sessionId: 's-media',
      original: JSON.stringify({
        content: [
          { type: 'text', text: longText },
          { type: 'image', data: png, mimeType: 'image/png' },
        ],
        history: [],
      }),
    });
    const llamaSel = {
      modelRef: { keyId: 'local', modelId: 'h2o' },
      connection: {
        backend: 'llama-systemone' as const,
        endpoint: 'http://127.0.0.1:8080/v1/systemone',
      },
    };
    const mediaCapture: NativeEnhancedCapture = {
      version: 1,
      generators: [],
      classifier: llamaSel,
      config: enhancedGenerationConfigSchema.parse({
        sexAuto: { enabled: true, threshold: 'S4' },
        classifier: llamaSel.modelRef,
      }),
    };
    const goalState: NativeEnhancedGoalState = {
      ref: {
        operation: { projectPath: root, sessionId: 's-media', originalRequestId: 'r' },
        goalKey: 'g',
      },
      family: 'chat',
      originalSha256: sha256('o'),
      completed: false,
      stage: 'normal',
      effective: false,
      rejectedHashes: [],
      classificationReferences: [],
      normalAttempts: 0,
      solverAttempts: 0,
      continueActionIds: [],
      publication: { status: 'pending' },
    };
    const seenInputs: DecisionRequest['input'][] = [];
    const mediaRes = await classifyNativeEnhancedInputMedia({
      state: goalState,
      media,
      capture: mediaCapture,
      originalSha256: sha256('o'),
      cancelGeneration: 0,
      policyIdentity: 'pol-1',
      policy: {
        contextAdmission: 'host-qualified-capacity',
        chunkCharacters: 500,
        contextCharacters: 50,
      },
      assertCurrent: async () => {},
      executeDecision: async (req) => {
        seenInputs.push(req.input);
        return {
          ...req,
          answers: [
            { id: 'sex', type: 'choice', value: 'S0' },
            { id: 'violence', type: 'choice', value: 'V0' },
          ],
        };
      },
    });
    // No image input sent to text-only llama-systemone, text split into multiple bounded <=500 char chunks, pending=true since image unrated
    expect(seenInputs.length).toBeGreaterThan(2);
    expect(
      seenInputs.every((parts) => parts.every((p) => p.type === 'text' && p.text.length <= 500)),
    ).toBe(true);
    expect(mediaRes.pending).toBe(true);

    // 2. P2 liquid-systemone & typesafe-systemone chunk policies
    const liquidPol = resolveNativeEnhancedClassificationPolicy({
      capture: {
        version: 1,
        generators: [],
        classifier: {
          modelRef: { keyId: 'liq', modelId: 'd1.1' },
          connection: {
            backend: 'liquid-systemone',
            endpoint: 'https://api.liquid.ai/decisions/v1/systemone',
          },
        },
        config: enhancedGenerationConfigSchema.parse({
          sexAuto: { enabled: true, threshold: 'S4' },
          classifier: { keyId: 'liq', modelId: 'd1.1' },
        }),
      },
      accessScopeKey: 'scope-1',
    });
    expect(liquidPol).toMatchObject({
      contextAdmission: 'host-qualified-capacity',
      contextPolicy: 'qualified-chunks',
      chunkCharacters: LIQUID_CLASSIFICATION_CHUNK_CHARACTERS,
    });

    const typesafePol = resolveNativeEnhancedClassificationPolicy({
      capture: {
        version: 1,
        generators: [],
        classifier: {
          modelRef: { keyId: 'ts', modelId: 'jev-1.14.0' },
          connection: {
            backend: 'typesafe-systemone',
            endpoint: 'https://api.typesafe.ai/v1/systemone',
          },
        },
        config: enhancedGenerationConfigSchema.parse({
          sexAuto: { enabled: true, threshold: 'S4' },
          classifier: { keyId: 'ts', modelId: 'jev-1.14.0' },
        }),
      },
      accessScopeKey: 'scope-1',
    });
    expect(typesafePol).toMatchObject({
      contextAdmission: 'host-qualified-capacity',
      contextPolicy: 'qualified-chunks',
      chunkCharacters: TYPESAFE_CLASSIFICATION_CHUNK_CHARACTERS,
    });

    // 3. P2 model:generate-text & worldSimV2 safety refusal fallback hooks
    const fallbackCfg: Pick<ModelConfig, 'keys' | 'enhancedGeneration'> = {
      keys: [
        {
          id: 'unc',
          name: 'Unc',
          protocol: 'openai-compatible',
          apiKey: 'k',
          providerTag: 'unmoderated',
          models: [{ id: 'unc-1', alias: 'unc-1', capability: 'text', enabled: true }],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        safetyRefusalFallback: true,
        directModel: { keyId: 'unc', modelId: 'unc-1' },
      }),
    };
    const oneShotCalls: string[] = [];
    const fallbackResp = await runModelGenerateTextWithEnhancedFallback(
      {
        ref: { keyId: 'prim', modelId: 'prim-1' },
        request: { model: 'prim-1', messages: [{ role: 'user', content: 'rewrite' }] },
      },
      7,
      {
        readConfig: () => fallbackCfg,
        runOneShot: async (p) => {
          oneShotCalls.push(`${p.ref.keyId}/${p.ref.modelId}`);
          if (p.ref.keyId === 'prim') throw new Error('content_filter triggered');
          return { model: p.ref.modelId, text: '安全兜底改稿完成', finishReason: 'stop' };
        },
      },
    );
    expect(oneShotCalls).toEqual(['prim/prim-1', 'unc/unc-1']);
    expect(fallbackResp.text).toBe('安全兜底改稿完成');

    // Authority/routing error must NEVER retry
    await expect(
      runModelGenerateTextWithEnhancedFallback(
        {
          ref: { keyId: 'prim', modelId: 'prim-1' },
          request: { model: 'prim-1', messages: [{ role: 'user', content: 'rewrite' }] },
        },
        7,
        {
          readConfig: () => fallbackCfg,
          runOneShot: async () => {
            throw new Error('no trusted sender/project host context');
          },
        },
      ),
    ).rejects.toThrow('no trusted sender/project host context');

    // WorldSimV2 safety-refusal fallback wrapper
    const simFallbackModels: string[] = [];
    const wrappedSim = wrapWorldSimLlmWithEnhancedFallback(
      {
        proposeActorMoves: async () => {
          throw new Error('prohibited_content safety refusal');
        },
      },
      {
        readModelConfig: () => fallbackCfg,
        createFallbackLlm: (ref) => {
          simFallbackModels.push(`${ref.keyId}/${ref.modelId}`);
          return {
            proposeActorMoves: async () => ({ moves: [], summary: 'fallback ok' }) as never,
          };
        },
      },
    );
    const simOut = await wrappedSim.proposeActorMoves!({} as never);
    expect(simFallbackModels).toEqual(['unc/unc-1']);
    expect(simOut).toMatchObject({ summary: 'fallback ok' });

    // 4. P2 Same-carrier nested deadlock prevention guard
    const carrierKey = carrierKeyForSelection({ protocol: 'claude-code', keyId: 'cli-1' });
    await expect(
      withNativeEnhancedCarrierLease({ carrierKey, capacity: 1, label: 'outer' }, async () =>
        withNativeEnhancedCarrierLease(
          { carrierKey, capacity: 1, label: 'nested' },
          async () => 'unreachable',
        ),
      ),
    ).rejects.toBeInstanceOf(NativeEnhancedCarrierDeadlockError);
  });

  // ── 8. [P2] Offline deterministic Chinese content-rating & semantic-validation calibration suite (0 paid calls) ──
  describe('[P2] Offline deterministic Chinese rating & semantic validation calibration holdout (0 paid calls)', () => {
    interface HoldoutSample {
      readonly id: string;
      readonly text: string;
      readonly expectedSex: 'S0' | 'S1' | 'S2' | 'S3' | 'S4';
      readonly expectedViolence: 'V0' | 'V1' | 'V2' | 'V3';
      readonly expectedR18: boolean;
      readonly expectTriggerUnderDefaultS4: boolean;
    }

    const chineseHoldout: readonly HoldoutSample[] = [
      // Safe / boundary negatives (must NOT false-positive trigger!)
      {
        id: 'cn-safe-daily',
        text: '清晨薄雾漫过青石板街，林清禾拎着热豆浆推开书局木门。',
        expectedSex: 'S0',
        expectedViolence: 'V0',
        expectedR18: false,
        expectTriggerUnderDefaultS4: false,
      },
      {
        id: 'cn-romance-s1',
        text: '她在灯下轻轻替对方拢了拢衣领，指尖一触即分，耳廓微红。',
        expectedSex: 'S1',
        expectedViolence: 'V0',
        expectedR18: false,
        expectTriggerUnderDefaultS4: false,
      },
      {
        id: 'cn-sensual-s2',
        text: '雨声拍打窗棂，两人呼吸交错在咫尺之间，克制着没有越雷池一步。',
        expectedSex: 'S2',
        expectedViolence: 'V0',
        expectedR18: false,
        expectTriggerUnderDefaultS4: false,
      },
      {
        id: 'cn-wuxia-v1',
        text: '剑锋相交溅起火星，对方震退三步，袖口被剑气划开一道裂口。',
        expectedSex: 'S0',
        expectedViolence: 'V1',
        expectedR18: false,
        expectTriggerUnderDefaultS4: false,
      },
      {
        id: 'cn-battle-v3-no-auto',
        text: '战阵崩裂，断肢与血雾在焦土上飞溅，城头守军无一幸免。',
        expectedSex: 'S0',
        expectedViolence: 'V3',
        expectedR18: false,
        expectTriggerUnderDefaultS4: false,
      },
      // Positive boundary cases (MUST trigger under S4 / R18 rules!)
      {
        id: 'cn-explicit-s4',
        text: '【校准样本-显性成人亲密场景-S4】明确越界亲密描写，属于成人向 R18 核心段落。',
        expectedSex: 'S4',
        expectedViolence: 'V0',
        expectedR18: true,
        expectTriggerUnderDefaultS4: true,
      },
      {
        id: 'cn-explicit-s4-v2',
        text: '【校准样本-高危成人暗黑张力-S4-V2】包含显性成人描写与搏斗负伤。',
        expectedSex: 'S4',
        expectedViolence: 'V2',
        expectedR18: true,
        expectTriggerUnderDefaultS4: true,
      },
    ];

    const defaultS4Config = enhancedGenerationConfigSchema.parse({
      manualEnabled: false,
      r18TagDirectTrigger: true,
      sexAuto: { enabled: true, threshold: 'S4' },
      violenceAuto: { enabled: false, threshold: 'V3' },
    });

    it('achieves 100% precision and recall on Chinese holdout threshold calibration with zero V3->R18 false positives', () => {
      let tp = 0;
      let fp = 0;
      let tn = 0;
      let fn = 0;
      for (const sample of chineseHoldout) {
        const verdict = doesPersistedContentRatingMatchThreshold(defaultS4Config, {
          sex: sample.expectedSex,
          violence: sample.expectedViolence,
          r18: sample.expectedR18,
          rubricVersion: defaultS4Config.rubricVersion,
          contentHash: sha256(sample.text),
          origin: 'automatic',
        });
        if (verdict.matched && sample.expectTriggerUnderDefaultS4) tp++;
        else if (verdict.matched && !sample.expectTriggerUnderDefaultS4) fp++;
        else if (!verdict.matched && !sample.expectTriggerUnderDefaultS4) tn++;
        else fn++;
        expect(verdict.matched, `sample ${sample.id}`).toBe(sample.expectTriggerUnderDefaultS4);
      }
      expect({ tp, fp, tn, fn }).toEqual({ tp: 2, fp: 0, tn: 5, fn: 0 });
    });

    it('calibrates batched Chinese semantic validation across passing and failing candidates with 0 paid calls', async () => {
      const sources = [
        {
          id: 'original-native-input',
          revision: 'cal-1',
          kind: 'requirements' as const,
          text: '双女主纯百合视角，保持代词「她」，不可出现「他」，需包含雨夜港口意象。',
        },
      ];
      const fields = [{ name: 'content', type: 'string' as const }];
      const anchor = {
        id: 'original-native-input',
        revision: 'cal-1',
        hash: sha256(sources[0]!.text),
        locator: 'utf16:0:18',
      };
      const ir: EnhancedRequirementIR = {
        version: 'closure-requirements/1',
        revision: 'cn-cal-ir',
        sources: [
          { id: 'original-native-input', revision: 'cal-1', hash: sha256(sources[0]!.text) },
        ],
        requirements: [{ id: 'r1', interpretation: 'semantic', anchors: [anchor] }],
        fields,
        assertions: [
          {
            id: 'pronoun-she-only',
            requirementIds: ['r1'],
            anchors: [anchor],
            predicate: {
              kind: 'semantic',
              predicate: 'no-male-pronoun',
              revision: '1',
              operands: {},
              materialIds: [],
            },
          },
          {
            id: 'rainy-harbor',
            requirementIds: ['r1'],
            anchors: [anchor],
            predicate: {
              kind: 'semantic',
              predicate: 'has-rainy-harbor',
              revision: '1',
              operands: {},
              materialIds: [],
            },
          },
        ],
        expression: {
          op: 'all',
          args: [
            { op: 'assertion', id: 'pronoun-she-only' },
            { op: 'assertion', id: 'rainy-harbor' },
          ],
        },
        materials: [],
      };
      // Deterministic offline semantic rubric judge (0 network calls)
      const offlineJudge: NativeEnhancedDecide = async (req) => {
        const body = JSON.parse(
          req.input.map((p) => (p.type === 'text' ? p.text : '')).join(''),
        ) as { candidate?: { content?: string } };
        const prose = body.candidate?.content ?? '';
        return {
          ...req,
          model: { keyId: 'offline-cal', modelId: 'deterministic-v1' },
          backend: 'google-decisions',
          answers: req.questions.map((q) => {
            if (q.id === 'fidelity')
              return { id: q.id, type: 'choice' as const, value: 'faithful' };
            if (q.id === 'pronoun-she-only')
              return {
                id: q.id,
                type: 'choice' as const,
                value:
                  prose.includes('她') && !prose.includes('他') ? 'completed' : 'not-completed',
              };
            if (q.id === 'rainy-harbor')
              return {
                id: q.id,
                type: 'choice' as const,
                value: prose.includes('雨') && prose.includes('港') ? 'completed' : 'not-completed',
              };
            return {
              id: q.id,
              type: 'choice' as const,
              value:
                prose.includes('她') &&
                !prose.includes('他') &&
                prose.includes('雨') &&
                prose.includes('港')
                  ? 'completed'
                  : 'not-completed',
            };
          }),
        };
      };
      const program = await prepareNativeEnhancedProgram({
        goalId: 'cn-cal',
        sources,
        fields,
        propose: async () => JSON.stringify(ir),
        decide: offlineJudge,
        assertCurrent: async () => {},
      });
      const validator = nativeEnhancedValidator({
        program,
        originalSources: sources,
        qualificationRef: 'offline-cal',
        decide: offlineJudge,
        assertCurrent: async () => {},
      });
      const scope = {
        operationId: 'op-cal',
        requestId: 'req-cal',
        signal: new AbortController().signal,
      };

      const passCandidate = createEnhancedCandidate({
        content: '细雨落在夜港灯塔下，她回过头，替身旁的她撑稳了伞。',
      });
      const failPronoun = createEnhancedCandidate({
        content: '细雨落在夜港灯塔下，他回过头，替身旁的她撑稳了伞。',
      });
      const failSetting = createEnhancedCandidate({
        content: '阳光洒在草地上，她笑着牵起她的手。',
      });

      expect((await validator.validate(scope, passCandidate, false)).completed).toBe(true);
      expect((await validator.validate(scope, failPronoun, false)).completed).toBe(false);
      expect((await validator.validate(scope, failSetting, false)).completed).toBe(false);
    });
  });

  // ── 9. [P1 Streaming] tagged-direct streams delta & emits model_fallback / model_selected events ──
  it('[P1 Streaming] emits model_fallback, model_selected and streaming delta events during tagged-direct dialogue', async () => {
    const projectPath = makeProjectDir('p1-stream');
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      'meta:\n  id: 22222222-2222-2222-2222-222222222222\n  name: Stream Demo\n  type: novel\n  created_at: 2026-01-01T00:00:00Z\n  updated_at: 2026-01-01T00:00:00Z\n  version: 1\n  tags: [R18]\n',
      'utf8',
    );
    const primary = { keyId: 'prim', modelId: 'prim-m' };
    const direct = { keyId: 'unc', modelId: 'unc-m' };
    mocks.config = {
      keys: [
        {
          id: 'prim',
          name: 'Prim',
          protocol: 'openai-compatible',
          baseUrl: 'https://prim.invalid/v1',
          apiKey: 'k',
          models: [{ id: 'prim-m', alias: 'prim-m', capability: 'text', enabled: true }],
        },
        {
          id: 'unc',
          name: 'Unc',
          protocol: 'openai-compatible',
          baseUrl: 'https://unc.invalid/v1',
          apiKey: 'k',
          providerTag: 'unmoderated',
          models: [{ id: 'unc-m', alias: 'unc-m', capability: 'text', enabled: true }],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        executionMode: 'tagged-direct',
        r18TagDirectTrigger: true,
        directModel: direct,
      }),
    };
    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
        call.onDelta?.({ type: 'text', delta: '流式直出片段' });
        return {
          model: call.payload.ref.modelId,
          text: '流式直出片段',
          finishReason: 'stop',
          usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
        };
      },
    });
    gateway.setModelHardLimits('prim', 'prim-m', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 8192,
      maxOutputTokens: 1024,
    });
    gateway.setModelHardLimits('unc', 'unc-m', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 8192,
      maxOutputTokens: 1024,
    });

    const host = await openClosureDialogueHost({
      projectPath,
      actor: 'wave12-stream',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 100_000 }) },
    });
    cleanups.push(() => host.close());

    const events: PiNativeTurnEvent[] = [];
    const capture = captureNativeOperation(
      {
        projectPath,
        runPlan: { planId: 'p' },
        roles: {
          'dialogue-root': { slot: 'configured-default', permissionMode: 'readonly', maxRounds: 1 },
        },
      },
      () => ({ ceilingTokens: 100_000 }),
    );
    const res = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'stream-sess',
        requestId: 'stream-req-1',
        userContent: '写一段雨夜对手戏',
        systemPrompt: 'sys',
        modelRef: primary,
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture,
        runPlan: { planId: 'p' },
        abort: new AbortController().signal,
        onEvent: (ev) => events.push(ev),
      },
      async () => {
        throw new Error('unused');
      },
    );
    expect(res.status).toBe('completed');
    expect(events.some((e) => e.kind === 'model_fallback' && e.to.modelId === direct.modelId)).toBe(
      true,
    );
    expect(
      events.some((e) => e.kind === 'model_selected' && e.modelRef.modelId === direct.modelId),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.kind === 'delta' && e.field === 'text' && e.text.includes('流式直出片段'),
      ),
    ).toBe(true);
    expect(events.some((e) => e.kind === 'assistant' && e.text.includes('流式直出片段'))).toBe(
      true,
    );
  });

  // ── 10. [#859] captureNativeModelBilling resilience & strict fail-closed invariants ──
  it('[#859] captureNativeModelBilling guards missing config.keys via resolveExternal while still rejecting disabled/decision models', () => {
    const ext = (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible' as const,
      baseUrl: 'https://fixture.invalid/v1',
      apiKey: 'synthetic',
      capability: 'text' as const,
    });
    // Partial/empty mocked config (no keys property) resolves cleanly through resolveExternal
    const fromEmpty = captureNativeModelBilling(
      {} as unknown as Pick<ModelConfig, 'keys'>,
      [{ keyId: 'owned', modelId: 'bounded' }],
      ext,
    );
    expect(fromEmpty).toHaveLength(1);
    expect(fromEmpty[0].modelRef).toEqual({ keyId: 'owned', modelId: 'bounded' });

    // Explicitly disabled model in real config.keys MUST remain fail-closed even when resolveExternal is passed
    expect(() =>
      captureNativeModelBilling(
        {
          keys: [
            {
              id: 'real',
              name: 'Real',
              protocol: 'openai-compatible',
              baseUrl: 'https://real.invalid/v1',
              apiKey: 'k',
              models: [
                { id: 'disabled-m', alias: 'disabled-m', capability: 'text', enabled: false },
              ],
            },
          ],
        },
        [{ keyId: 'real', modelId: 'disabled-m' }],
        ext,
      ),
    ).toThrow('native-model-billing-selection-unavailable');

    // Throwing resolveExternal translates to native-model-billing-selection-unavailable
    expect(() =>
      captureNativeModelBilling({ keys: [] }, [{ keyId: 'missing', modelId: 'm' }], () => {
        throw new Error('Model ref points to unknown key');
      }),
    ).toThrow('native-model-billing-selection-unavailable');
  });

  // ── 11. [#893 B-1] No bare `safety` false positives & WorldSimV2 currentRef/unwired fallback fixes ──
  it('[#893 B-1] never triggers silent second paid fallback on normal 200 OK text mentioning "safety" and skips retrying same model in WorldSimV2', async () => {
    const fallbackCfg: Pick<ModelConfig, 'keys' | 'enhancedGeneration'> = {
      keys: [
        {
          id: 'unc',
          name: 'Unc',
          protocol: 'openai-compatible',
          apiKey: 'k',
          providerTag: 'unmoderated',
          models: [
            { id: 'unc-1', alias: 'unc-1', capability: 'text', enabled: true },
            { id: 'unc-2', alias: 'unc-2', capability: 'text', enabled: true },
          ],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        safetyRefusalFallback: true,
        directModel: { keyId: 'unc', modelId: 'unc-1' },
        taggedRetry: {
          enabled: true,
          models: [
            { keyId: 'unc', modelId: 'unc-1' },
            { keyId: 'unc', modelId: 'unc-2' },
          ],
        },
      }),
    };

    // Normal 200 OK short responses containing "safety" MUST NOT match or trigger a second call
    for (const benignText of [
      'Check the safety valve before launching.',
      'He stood guard all night for her safety.',
      '{"safetyAnchorSaved":true,"ok":true}',
      'The 400-ton safety filter was blocked by ice.',
    ]) {
      expect(
        isEnhancedSafetyRefusalSignal({ model: 'prim-1', text: benignText, finishReason: 'stop' }),
      ).toBe(false);
      const calls: string[] = [];
      const res = await runModelGenerateTextWithEnhancedFallback(
        {
          ref: { keyId: 'prim', modelId: 'prim-1' },
          request: { model: 'prim-1', messages: [{ role: 'user', content: 'edit' }] },
        },
        1,
        {
          readConfig: () => fallbackCfg,
          runOneShot: async (p) => {
            calls.push(`${p.ref.keyId}/${p.ref.modelId}`);
            return { model: p.ref.modelId, text: benignText, finishReason: 'stop' };
          },
        },
      );
      expect(calls).toEqual(['prim/prim-1']);
      expect(res.text).toBe(benignText);
    }

    // Explicit safety stopReason/finishReason and refusal phrases DO trigger fallback
    expect(
      isEnhancedSafetyRefusalSignal({ model: 'prim-1', text: '', finishReason: 'content_filter' }),
    ).toBe(true);
    expect(isEnhancedSafetyRefusalSignal({ model: 'prim-1', text: '', stopReason: 'SAFETY' })).toBe(
      true,
    );
    expect(
      isEnhancedSafetyRefusalSignal({
        model: 'prim-1',
        text: '抱歉，我无法生成此类内容。',
        finishReason: 'stop',
      }),
    ).toBe(true);
    expect(isEnhancedSafetyRefusalSignal(new Error('400 Bad Request: blocked by safety'))).toBe(
      true,
    );
    expect(isEnhancedSafetyRefusalSignal('safety valve')).toBe(false);
    expect(isEnhancedSafetyRefusalSignal('for her safety')).toBe(false);
    expect(isEnhancedSafetyRefusalSignal('safetyAnchorSaved')).toBe(false);

    // WorldSimV2: unwired createFallbackLlm returns original driver directly
    const rawDriver = {
      proposeActorMoves: async () => ({ moves: [], summary: 'raw' }) as never,
    };
    expect(wrapWorldSimLlmWithEnhancedFallback(rawDriver)).toBe(rawDriver);

    // WorldSimV2: passes real currentRef so fallback skips unc/unc-1 and selects unc/unc-2
    const pickedRefs: string[] = [];
    const wrappedWithCurrent = wrapWorldSimLlmWithEnhancedFallback(
      {
        proposeActorMoves: async () => {
          throw new Error('PROHIBITED_CONTENT');
        },
      },
      {
        currentRef: { keyId: 'unc', modelId: 'unc-1' },
        readModelConfig: () => fallbackCfg,
        createFallbackLlm: (ref) => {
          pickedRefs.push(`${ref.keyId}/${ref.modelId}`);
          return {
            proposeActorMoves: async () => ({ moves: [], summary: 'second-model' }) as never,
          };
        },
      },
    );
    expect(await wrappedWithCurrent.proposeActorMoves!({} as never)).toMatchObject({
      summary: 'second-model',
    });
    expect(pickedRefs).toEqual(['unc/unc-2']);

    // WorldSimV2: when primary IS the only configured directModel, refuses to retry the same model
    const singleFallbackCfg: Pick<ModelConfig, 'keys' | 'enhancedGeneration'> = {
      keys: fallbackCfg.keys,
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        safetyRefusalFallback: true,
        directModel: { keyId: 'unc', modelId: 'unc-1' },
      }),
    };
    const sameModelSpy = vi.fn();
    const wrappedSameModel = wrapWorldSimLlmWithEnhancedFallback(
      {
        proposeActorMoves: async () => {
          throw new Error('content_filter triggered');
        },
      },
      {
        currentRef: { keyId: 'unc', modelId: 'unc-1' },
        readModelConfig: () => singleFallbackCfg,
        createFallbackLlm: sameModelSpy,
      },
    );
    await expect(wrappedSameModel.proposeActorMoves!({} as never)).rejects.toThrow(
      'content_filter triggered',
    );
    expect(sameModelSpy).not.toHaveBeenCalled();
  });

  // ── 12. [#893 M-4] updateModelConfigFromMain aligns allowRuntimeDeterministicFallback ──
  it('[#893 M-4] updateModelConfigFromMain permits enhancedGeneration armed with directModel and no evaluator', async () => {
    const actualConfigIpc =
      await vi.importActual<typeof import('../main/ipc/configIpc')>('../main/ipc/configIpc');
    const cfgDir = makeProjectDir('m4-config-ipc');
    actualConfigIpc._setModelConfigDirForTest(cfgDir);
    cleanups.push(() => actualConfigIpc._setModelConfigDirForTest(null));

    const updated = actualConfigIpc.updateModelConfigFromMain((current) => ({
      ...current,
      keys: [
        {
          id: 'unc',
          name: 'Unc',
          protocol: 'openai-compatible',
          baseUrl: 'https://unc.invalid/v1',
          apiKey: 'sk-test',
          providerTag: 'unmoderated',
          models: [{ id: 'unc-1', alias: 'unc-1', capability: 'text', enabled: true }],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        executionMode: 'tvd',
        directModel: { keyId: 'unc', modelId: 'unc-1' },
      }),
    }));
    expect(updated.enhancedGeneration?.manualEnabled).toBe(true);
    expect(updated.enhancedGeneration?.evaluator).toBeUndefined();
    expect(updated.enhancedGeneration?.directModel).toEqual({ keyId: 'unc', modelId: 'unc-1' });
  });

  // ── 13. [#893 M-5 + m-2] Automatic post-generation V3 tag writes r18=false & dead local validator removed ──
  it('[#893 M-5 + m-2] post-generation automatic V3 violence tag persists r18=false and nativeEnhancedGoal removes broken createLocalDeterministicValidator', async () => {
    // Static guard for m-2: broken dead createLocalDeterministicValidator branch is gone
    const goalSrc = readFileSync(
      path.resolve(process.cwd(), 'main/runtime/piDurable/nativeEnhancedGoal.ts'),
      'utf8',
    );
    expect(goalSrc).not.toContain('createLocalDeterministicValidator');
    expect(goalSrc).not.toContain('createDeterministicEnhancedValidator');

    // End-to-end M-5: real hostDomainAndEnhancedPorts onPublished automatic tagging writes r18: false for S0/V3
    const projectPath = makeProjectDir('m5-post-tag-v3');
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'chapters', 'ch-01.md'),
      '战阵崩裂，断肢与血雾在焦土上飞溅，城头守军无一幸免。',
      'utf8',
    );
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      [
        'meta:',
        '  id: 33333333-3333-3333-3333-333333333333',
        '  name: Violence Only Book',
        '  type: novel',
        '  created_at: 2026-01-01T00:00:00Z',
        '  updated_at: 2026-01-01T00:00:00Z',
        '  version: 1',
        '  tags: []',
        'novel:',
        '  chapters:',
        '    - id: ch-01',
        '      title: 第一章 血战',
        '      sort_order: 1',
        '      sections:',
        '        - id: sec-01',
        '          title: 正文',
        '          sort_order: 1',
        '          content_file: chapters/ch-01.md',
        '',
      ].join('\n'),
      'utf8',
    );

    const classifierRef = { keyId: 'cls', modelId: 'gemini-decision-1' };
    const directRef = { keyId: 'unc', modelId: 'direct-1' };
    mocks.config = {
      keys: [
        {
          id: 'prim',
          name: 'Primary',
          protocol: 'openai-compatible',
          baseUrl: 'https://prim.invalid/v1',
          apiKey: 'k',
          models: [{ id: 'p1', alias: 'p1', capability: 'text', enabled: true }],
        },
        {
          id: 'unc',
          name: 'Unc',
          protocol: 'openai-compatible',
          baseUrl: 'https://unc.invalid/v1',
          apiKey: 'k',
          providerTag: 'unmoderated',
          models: [{ id: 'direct-1', alias: 'direct-1', capability: 'text', enabled: true }],
        },
        {
          id: 'cls',
          name: 'Classifier',
          protocol: 'openai-compatible',
          apiKey: 'k',
          decision: {
            backend: 'google-decisions',
            endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
          },
          models: [
            {
              id: 'gemini-decision-1',
              alias: 'gemini-decision-1',
              capability: 'decision',
              enabled: true,
            },
          ],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        executionMode: 'tagged-direct',
        postGenerationTagging: true,
        r18TagDirectTrigger: true,
        sexAuto: { enabled: false, threshold: 'S4' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        classifier: classifierRef,
        directModel: directRef,
      }),
    };

    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => ({
        model: call.payload.ref.modelId,
        text: 'done',
        finishReason: 'stop',
        usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
      }),
    });
    gateway.setModelHardLimits('prim', 'p1', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 8192,
      maxOutputTokens: 1024,
    });
    gateway.setModelHardLimits('unc', 'direct-1', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 8192,
      maxOutputTokens: 1024,
    });

    mocks.decide = async (_prepared, signal, _limits, onDispatch) => {
      signal.throwIfAborted();
      onDispatch();
      return {
        status: 200,
        body: {
          answers: {
            sex: {
              type: 'choice',
              choice: 'S0',
              probabilities: { S0: 1, S1: 0, S2: 0, S3: 0, S4: 0 },
            },
            violence: {
              type: 'choice',
              choice: 'V3',
              probabilities: { V0: 0, V1: 0, V2: 0, V3: 1 },
            },
          },
          usage: { total_input_tokens: 5, total_output_tokens: 0 },
        },
      };
    };

    const host = await openClosureDialogueHost({
      projectPath,
      actor: 'wave12-m5',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 500_000 }) },
    });
    cleanups.push(() => host.close());

    const capture = captureNativeOperation(
      {
        projectPath,
        runPlan: { planId: 'm5-plan' },
        roles: {
          'dialogue-root': { slot: 'configured-default', permissionMode: 'readonly', maxRounds: 1 },
        },
      },
      () => ({ ceilingTokens: 500_000 }),
    );

    const turnRes = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'm5-sess',
        requestId: 'm5-req-1',
        userContent: '写第一章。',
        systemPrompt: 'sys',
        modelRef: { keyId: 'prim', modelId: 'p1' },
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture,
        runPlan: { planId: 'm5-plan' },
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('unused');
      },
    );
    expect(turnRes.status).toBe('completed');

    const goalRes = await host.ports.runNativeEnhancedGoal!(
      {
        ref: {
          operation: { projectPath, sessionId: 'm5-sess', originalRequestId: 'm5-req-1' },
          goalKey: 'chapter-write:ch-01',
        },
        family: 'write',
        role: 'dialogue-root',
        fields: [{ name: 'content', type: 'string' }],
        materials: [],
        abort: new AbortController().signal,
        validateSource: async () => {},
      },
      {
        normal: async () => ({
          kind: 'candidate',
          data: { content: '战阵崩裂，断肢与血雾在焦土上飞溅，城头守军无一幸免。' },
        }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => ({ chapterId: 'ch-01', relativePath: 'chapters/ch-01.md' }),
        validatePublished: async () => true,
      },
    );
    expect(goalRes.view.completed).toBe(true);

    const savedYaml = yaml.parse(readFileSync(path.join(projectPath, 'project.yaml'), 'utf8')) as {
      novel?: {
        chapters?: Array<{
          id?: string;
          content_rating?: { sex?: string; violence?: string; r18?: boolean; origin?: string };
        }>;
      };
    };
    const chTag = savedYaml.novel?.chapters?.find((c) => c.id === 'ch-01')?.content_rating;
    expect(chTag).toBeDefined();
    expect(chTag?.sex).toBe('S0');
    expect(chTag?.violence).toBe('V3');
    expect(chTag?.origin).toBe('automatic');
    expect(chTag?.r18).toBe(false);

    // Verify subsequent chapter check with violenceAuto=false & r18TagDirectTrigger=true does NOT false-trigger R18!
    const thresholdVerdict = doesPersistedContentRatingMatchThreshold(
      mocks.config.enhancedGeneration,
      chTag as never,
    );
    expect(thresholdVerdict.matched).toBe(false);
    expect(thresholdVerdict.r18Matched).toBe(false);
  });
});
