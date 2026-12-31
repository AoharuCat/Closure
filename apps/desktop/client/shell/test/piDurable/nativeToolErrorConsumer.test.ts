import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type {
  PiNativeChildResult,
  PiNativeTurnEvent,
  TextGenerationResponse,
} from '@closure/shared-contracts';
const observed = vi.hoisted(() => ({
  artifacts: {} as Record<string, unknown>,
  cli: false,
  member: false,
  writer: undefined as
    | ReturnType<typeof import('../../../../agent/src/nodes/writer-node')['createWriterNode']>
    | undefined,
}));
vi.mock('../../../../agent/src/nodes/writer-node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../agent/src/nodes/writer-node')>();
  return {
    ...actual,
    createWriterNode: (...args: Parameters<typeof actual.createWriterNode>) => {
      const node = actual.createWriterNode(...args);
      observed.writer = node;
      return node;
    },
  };
});
vi.mock('../../../../agent/src/nodes/chapter-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../agent/src/nodes/chapter-chain')>();
  const mockCreateChapterChainNodes = (
    ...args: Parameters<typeof actual.createChapterChainNodes>
  ) => {
    const definitions = actual.createChapterChainNodes(...args);
    const writer = observed.writer;
    if (writer === undefined) throw new Error('actual writer node missing');
    // Run the actual writer and factory with supplied upstream artifacts; unrelated chain nodes stay outside this fixture.
    const prelude = observed.member
      ? [definitions.find((definition) => definition.id === 'brief-reviewer-node')!]
      : [];
    return [
      ...prelude,
      {
        id: 'draft-writer-agent',
        checkpointStage: definitions.find((definition) => definition.id === 'draft-writer-agent')!
          .checkpointStage,
        node: {
          ...writer,
          run: async (input: Parameters<typeof writer.run>[0]) => {
            const output = await writer.run(input);
            observed.artifacts = { ...input.run.artifacts };
            if (
              (output.artifact as { error?: unknown; code?: unknown } | undefined)?.error ===
                true &&
              (output.artifact as { code?: unknown }).code === 'readonly_tool_failure'
            ) {
              // writer-node now fails closed on 3 consecutive readonly errors instead of blind drafting;
              // still exercise the native WRITER_READONLY_FALLBACK_LOCATOR one-shot security gate via the real generate port.
              observed.artifacts = {
                ...observed.artifacts,
                readonly_tool_failure: output.artifact,
              };
              const res = await args[0](
                [
                  {
                    id: 'readonly-fallback-draft',
                    role: 'user',
                    content: 'Fixture readonly fallback draft.',
                    createdAt: Date.now(),
                  },
                ],
                'Fixture writer fallback.',
                [],
                (input as { signal?: AbortSignal; abort?: AbortSignal }).signal ??
                  (input as { abort?: AbortSignal }).abort ??
                  new AbortController().signal,
                {
                  taskType: 'writer-draft',
                  invocation: {
                    key: 'node:draft-writer-agent:draft-writer-agent:revision:0',
                    attempt: 1,
                  },
                },
              );
              const parsed = JSON.parse(res.content);
              return { stateKey: 'draft.initial', artifact: parsed };
            }
            return output;
          },
        },
      },
    ];
  };
  return {
    ...actual,
    CHAPTER_CHAIN_LOOPS: [],
    createChapterChainNodes: mockCreateChapterChainNodes,
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof actual.createStandardChapterChainNodes>
    ) => ({
      ...actual.createStandardChapterChainNodes(...args),
      chain: mockCreateChapterChainNodes(...args),
      loops: [],
    }),
  };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: import('@closure/shared-contracts').ModelRef) => resolveFinite(ref),
    handleGenerateText: async (): Promise<never> => {
      throw new Error('offline fixture gateway required');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('offline fixture gateway required');
    },
  })),
);
import { z } from '../../../../agent/node_modules/zod';
import { createWorkflowRuntime, registry, setTaskSlotResolver } from '@closure/desktop-agent';
import { WRITER_READONLY_TOOL_IDS } from '../../../../agent/src/nodes/writer-node';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { finiteHttpModelResolver } from './finiteModelResolver';
import {
  liveChapterRunner,
  liveChapterSourcePort,
  liveChapterIntakeResponse,
  LIVE_CHAPTER_INTAKE_REF,
} from './liveChapterOriginalFixture';
import { rmBestEffort } from './piDurableFixture';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { NATIVE_TOOL_PRODUCER_REVISION } from '../../main/runtime/piDurable/nativeOperationTool';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
const MODEL = { keyId: 'native-tool-consumer-fixture', modelId: 'scripted' };
const PRELUDE_MODEL = { keyId: 'native-tool-consumer-plan', modelId: 'finite-plan-review' };
const hosts: ClosureDialogueHost[] = [];
const registrations: Array<() => void> = [];
const resolveFinite = (ref: import('@closure/shared-contracts').ModelRef) => {
  const resolved = finiteHttpModelResolver([MODEL, PRELUDE_MODEL, LIVE_CHAPTER_INTAKE_REF])(ref);
  return observed.cli && ref.keyId === MODEL.keyId
    ? {
        ...resolved,
        protocol: 'claude-code-cli' as const,
        cliExecutable: 'finite-no-process-adapter',
      }
    : resolved;
};
const projects: string[] = [];
afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
  while (registrations.length) registrations.pop()!();
  for (const path of projects.splice(0)) {
    revokePath(path);
    closeDb(path);
    rmBestEffort(path);
  }
});

describe('normal native writer consumer', () => {
  it.each([
    'normal',
    'cold-pause',
    'stale',
    'cancel',
    'foreign-occurrence',
    'foreign-parent',
    'unknown-effect',
    'consumed',
    'cli-normal',
    'cli-expired',
    'cli-foreign-diagnostic',
    'reserved',
    'member-normal',
    'member-cold',
  ] as const)(
    'qualifies only a live original after three committed readonly error rounds (%s)',
    async (variant) => {
      const coldCase = variant === 'cold-pause' || variant === 'member-cold';
      const negative = ![
        'normal',
        'cold-pause',
        'consumed',
        'cli-normal',
        'cli-expired',
        'member-normal',
        'member-cold',
      ].includes(variant);
      observed.cli = variant.startsWith('cli-');
      observed.member = variant.startsWith('member-');
      let clock = Date.now();
      const projectPath = mkdtempSync(join(tmpdir(), 'native-tool-consumer-'));
      projects.push(projectPath);
      allowPath(projectPath);
      saveProject(projectPath, createEmptyProjectDocument('Native tool consumer'));
      for (const id of WRITER_READONLY_TOOL_IDS)
        registry.register({
          id,
          description: 'Offline failing query',
          parameters: z.object({}),
          execute: async () => {
            throw new Error('fixture query failed');
          },
        });
      setTaskSlotResolver((slot) => (slot === 'plan-review' ? PRELUDE_MODEL : MODEL));
      let requests = 0;
      const childResults: PiNativeChildResult[] = [];
      const events: PiNativeTurnEvent[] = [];
      let fallbackCalls = 0;
      if (observed.cli)
        registrations.push(
          registerCliProviderAdapter({
            protocol: 'claude-code-cli',
            capabilities: {
              text: true,
              closureTools: true,
              streaming: true,
              structuredOutput: false,
              vision: false,
              toolIsolation: 'verified',
              dynamicTools: 'next-turn',
              roundLimit: 'provider',
              usage: 'turn',
              exactResume: false,
            },
            discover: async () => ({
              protocol: 'claude-code-cli',
              status: 'ready',
              checkedAt: 1,
              models: [],
            }),
            runTurn: async (input, callbacks) => {
              if (input.mode === 'text-only') {
                fallbackCalls++;
                callbacks.onVisibleRound('fresh-draft');
                callbacks.onUsage(
                  { promptTokens: 9, completionTokens: 2, totalTokens: 11 },
                  'fresh-draft-usage',
                );
                return {
                  text: JSON.stringify({
                    title: 'Fixture draft',
                    text: 'A finite offline draft.',
                    wordCount: 20,
                    chapterId: 'chapter-1',
                  }),
                  usageComplete: false,
                };
              }
              for (let round = 1; round <= 3; round++) {
                requests++;
                callbacks.onVisibleRound(`readonly-round-${round}`);
                callbacks.onUsage(
                  { promptTokens: 9 * round, completionTokens: 2 * round, totalTokens: 11 * round },
                  `readonly-usage-${round}`,
                );
                await callbacks.onAssistant({
                  id: `readonly-batch-${round}`,
                  boundary: 'assistant-round',
                  text: '',
                  toolCalls: [
                    { id: `query-${round}`, name: WRITER_READONLY_TOOL_IDS[0], arguments: {} },
                  ],
                });
              }
              await new Promise<never>((_resolve, reject) => {
                if (input.signal.aborted) reject(input.signal.reason);
                else
                  input.signal.addEventListener('abort', () => reject(input.signal.reason), {
                    once: true,
                  });
              });
              throw new Error('unreachable controlled CLI completion');
            },
          }),
        );
      const gateway = createGatewayModels({
        gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
          const intake = liveChapterIntakeResponse(call);
          if (intake) return intake;
          if (call.payload.ref.keyId === PRELUDE_MODEL.keyId)
            return {
              model: PRELUDE_MODEL.modelId,
              text: JSON.stringify({
                verdict: 'pass',
                summary: 'Finite actual planning review.',
                findings: [],
              }),
              finishReason: 'stop',
              usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 },
            };
          if (!call.payload.request.tools?.length) {
            fallbackCalls++;
            return {
              model: MODEL.modelId,
              text: JSON.stringify({
                title: 'Fixture draft',
                text: 'A finite offline draft.',
                wordCount: 20,
                chapterId: 'chapter-1',
              }),
              finishReason: 'stop',
              usage: { promptTokens: 9, completionTokens: 2, totalTokens: 11 },
            };
          }
          requests++;
          return {
            model: MODEL.modelId,
            text: '',
            finishReason: 'tool_use',
            usage: { promptTokens: 9, completionTokens: 2, totalTokens: 11 },
            toolCalls: [
              { id: `query-${requests}`, name: WRITER_READONLY_TOOL_IDS[0], arguments: '{}' },
            ],
          };
        },
      });
      for (const ref of [MODEL, PRELUDE_MODEL, LIVE_CHAPTER_INTAKE_REF])
        gateway.setModelHardLimits(ref.keyId, ref.modelId, {
          version: 1,
          provenance: 'finite native error consumer responder',
          contextWindow: 65536,
          maxOutputTokens: 65536,
        });
      const options = {
        projectPath,
        gateway,
        now: () => clock,
        resolveExternalModel: resolveFinite,
        ...(observed.cli
          ? {
              qualifyExternalTurn: () => undefined,
              resolveExternalTurnMode: (
                _ref: import('@closure/shared-contracts').ModelRef,
                tools: boolean,
              ) => (tools ? ('closure-tools' as const) : ('text-only' as const)),
            }
          : {}),
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000000 }) },
      };
      const host = await openClosureDialogueHost(options);
      hosts.push(host);
      const fallbackRefusals: string[] = [];
      let mutated = false;
      let retainedAttempts: Array<{ attempt_id: string; model_id: string }> | undefined;
      let cancelling: Promise<unknown> | undefined;
      let checkpointTransitions = 0;
      const ports = {
        ...host.ports,
        persistNativeChapterCheckpoint: async (
          input: Parameters<NonNullable<typeof host.ports.persistNativeChapterCheckpoint>>[0],
        ) => {
          const persist = host.ports.persistNativeChapterCheckpoint!;
          if (!observed.member || !input.previous) return persist(input);
          const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
          try {
            const old = db
              .prepare(
                'SELECT operation_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision=?',
              )
              .get(input.parentSessionId, input.previous.runId, input.previous.revision) as {
              operation_json: string;
            };
            const predecessor = JSON.parse(old.operation_json) as typeof input.operation;
            if (
              predecessor.sessionId === input.operation.sessionId &&
              predecessor.originalRequestId === input.operation.originalRequestId
            )
              return persist(input);
            checkpointTransitions++;
            const snapshot = input.snapshot as {
              status: string;
              runId: string;
              artifacts: Record<string, unknown>;
            };
            expect(snapshot.status, JSON.stringify({ snapshot, fallbackRefusals })).toBe('running');
            const versions = () =>
              db.prepare('SELECT * FROM closure_pi_chapter_checkpoints ORDER BY rowid').all();
            const current = () =>
              db.prepare('SELECT * FROM closure_pi_chapter_current ORDER BY rowid').all();
            const attempts = () =>
              db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
            const occurrences = () =>
              db.prepare('SELECT * FROM closure_pi_occurrences ORDER BY rowid').all();
            const before = {
              versions: versions(),
              current: current(),
              attempts: attempts(),
              occurrences: occurrences(),
            };
            // These requests use the real, already-admitted successor and host/store;
            // no protected qualifier or commit is replaced by a fixture double.
            const invalid = [
              { ...input, previous: undefined },
              { ...input, previous: { ...input.previous, revision: input.previous.revision + 1 } },
              { ...input, previous: { ...input.previous, snapshotHash: '0'.repeat(64) } },
              { ...input, parentSessionId: 'foreign-parent' },
              {
                ...input,
                operation: { ...input.operation, originalRequestId: 'foreign-original' },
              },
              { ...input, snapshot: { ...snapshot, runId: 'foreign-run' } },
              ...['paused', 'completed', 'error', 'blocked', 'aborted'].map((status) => ({
                ...input,
                snapshot: { ...snapshot, status },
              })),
            ];
            for (const request of invalid) {
              await expect(persist(request)).rejects.toThrow();
              expect({
                versions: versions(),
                current: current(),
                attempts: attempts(),
                occurrences: occurrences(),
              }).toEqual(before);
            }
            const next = await persist(input);
            expect(next.revision).toBe(input.previous.revision + 1);
            expect(versions().slice(0, before.versions.length)).toEqual(before.versions);
            expect(attempts()).toEqual(before.attempts);
            expect(occurrences()).toEqual(before.occurrences);
            expect(await persist(input)).toEqual(next);
            const after = {
              versions: versions(),
              current: current(),
              attempts: attempts(),
              occurrences: occurrences(),
            };
            const saved = snapshot.artifacts.native_chapter_operation as Record<string, unknown>;
            // Even the genuine prior operation has the same author/execution/budget;
            // that alone cannot authorize a reverse or unrelated owner transition.
            await expect(
              persist({
                ...input,
                operation: predecessor,
                previous: next,
                snapshot: {
                  ...snapshot,
                  artifacts: {
                    ...snapshot.artifacts,
                    native_chapter_operation: { ...saved, operation: predecessor },
                  },
                },
              }),
            ).rejects.toThrow('operation-swapped');
            await expect(
              persist({
                ...input,
                snapshot: { ...snapshot, artifacts: { ...snapshot.artifacts, staleWrite: true } },
              }),
            ).rejects.toThrow('revision-conflict');
            expect({
              versions: versions(),
              current: current(),
              attempts: attempts(),
              occurrences: occurrences(),
            }).toEqual(after);
            return next;
          } finally {
            db.close();
          }
        },
        runNativeOperationOneShot: async (
          ...args: Parameters<NonNullable<typeof host.ports.runNativeOperationOneShot>>
        ) => {
          const input = args[0];
          const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
          try {
            if (observed.member && !mutated) {
              const before = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
              const beforeCalls = fallbackCalls;
              const invalid = [
                { ...input, role: input.role === 'writer-draft' ? 'plan-review' : 'writer-draft' },
                {
                  ...input,
                  invocationKey: input.invocationKey.replace(':revision:1:', ':revision:2:'),
                },
                {
                  ...input,
                  invocationKey: input.invocationKey.replace(/:node:[^:]+:/, ':node:foreign-node:'),
                },
                {
                  ...input,
                  toolOccurrence: input.toolOccurrence
                    ? { ...input.toolOccurrence, callId: 'foreign-live-call' }
                    : {
                        kind: 'live-tool' as const,
                        sourceMessageId: 'pi@1',
                        callIndex: 0,
                        callId: 'foreign-live-call',
                        toolName: 'write_chapter',
                      },
                },
                {
                  ...input,
                  sourceRevisions: { ...input.sourceRevisions, 'closure.chapter-execution': '{}' },
                },
              ];
              for (const request of invalid) {
                await expect(host.ports.runNativeOperationOneShot!(request)).rejects.toThrow();
                expect(
                  db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all(),
                ).toEqual(before);
                expect(fallbackCalls).toBe(beforeCalls);
              }
            }
            if (!mutated) {
              mutated = true;
              const mapping = db
                .prepare('SELECT conversation_id FROM closure_pi_session_map WHERE business_id=?')
                .get(input.operation.sessionId) as { conversation_id: string };
              const row = db
                .prepare(
                  'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                )
                .get(mapping.conversation_id, input.operation.originalRequestId) as {
                binding_json: string;
              };
              const binding = JSON.parse(row.binding_json),
                revisions = binding.authority.revisions;
              const snapshot = revisions['closure.operation']
                ? JSON.parse(revisions['closure.operation'])
                : undefined;
              if (variant === 'reserved')
                args[0] = {
                  ...input,
                  sourceRevisions: {
                    ...input.sourceRevisions,
                    'closure.writer-readonly-fallback': '{}',
                  },
                };
              if (variant === 'cli-expired') clock += 301 * 60_000;
              if (variant === 'cli-foreign-diagnostic') {
                const last = db
                  .prepare(
                    "SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.assistant' ORDER BY id DESC LIMIT 1",
                  )
                  .get(mapping.conversation_id) as { id: number; record: string };
                const record = JSON.parse(last.record);
                record.model[0].diagnostics.find(
                  (item: { type: string }) => item.type === 'closure.external-usage',
                ).details.invocationAttemptId = 'foreign-attempt';
                db.prepare('UPDATE entries SET record=? WHERE id=?').run(
                  JSON.stringify(record),
                  last.id,
                );
              }
              if (variant === 'stale')
                writeFileSync(
                  join(projectPath, 'project.yaml'),
                  JSON.stringify({ meta: { theme: 'changed original' }, novel: { chapters: [] } }),
                );
              if (variant === 'cancel') {
                cancelling = host.ports.cancelNativeOperation!({
                  operation: snapshot.parentOperation.operation,
                  reason: 'explicit author cancellation',
                });
                for (let spin = 0; spin < 100; spin++) {
                  if (
                    (
                      db
                        .prepare(
                          "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
                        )
                        .get(JSON.parse(revisions['closure.chapter-execution']).conversationId) as {
                        cancelled: number;
                      }
                    ).cancelled === 1
                  )
                    break;
                  await new Promise<void>((resolve) => setImmediate(resolve));
                }
              }
              if (variant === 'foreign-occurrence' || variant === 'foreign-parent') {
                const proof = JSON.parse(revisions['closure.chapter-execution']);
                if (variant === 'foreign-occurrence')
                  proof.occurrence.callId = 'foreign-committed-call';
                else proof.parent.originalRequestId = 'foreign-parent-request';
                revisions['closure.chapter-execution'] = JSON.stringify(proof);
                db.prepare(
                  'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
                ).run(
                  JSON.stringify(binding),
                  mapping.conversation_id,
                  input.operation.originalRequestId,
                );
                db.prepare(
                  "UPDATE closure_pi_authority SET revisions_json=? WHERE scope='conversation' AND scope_id=?",
                ).run(JSON.stringify(revisions), mapping.conversation_id);
              }
              if (variant === 'unknown-effect') {
                const producer = {
                  version: 1,
                  operation: input.operation,
                  role: 'chain-mutation',
                  conversationId: mapping.conversation_id,
                  requestId: input.operation.originalRequestId,
                  invocationKey: 'owned-uncertain-effect',
                  toolId: 'chapter_write',
                  paramsHash: '0'.repeat(64),
                  manifestRevision: '1'.repeat(64),
                  params: {},
                  lineage: [input.operation, snapshot.parentOperation.operation],
                };
                db.prepare(
                  'INSERT INTO closure_pi_occurrences(occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,prepared_at_ms,authority_json) VALUES(?,?,?,?,?,?,?,?,?)',
                ).run(
                  'owned-uncertain-effect',
                  'chapter_write',
                  'native-operation-tool',
                  'owned-uncertain-effect',
                  '0'.repeat(64),
                  '1'.repeat(64),
                  'unknown',
                  Date.now(),
                  JSON.stringify({
                    revisions: { [NATIVE_TOOL_PRODUCER_REVISION]: JSON.stringify(producer) },
                  }),
                );
              }
              retainedAttempts = db
                .prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid')
                .all() as Array<{ attempt_id: string; model_id: string }>;
            }
            const result = await host.ports.runNativeOperationOneShot!(...args);
            if (variant === 'consumed') {
              const before = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
              await expect(host.ports.runNativeOperationOneShot!(...args)).rejects.toThrow(
                'readonly-fallback-consumed',
              );
              expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(
                before,
              );
            }
            return result;
          } catch (error) {
            fallbackRefusals.push(String(error));
            throw error;
          } finally {
            db.close();
          }
        },
        createNativeChapterSourceValidator: liveChapterSourcePort(host),
        runNativeChild: async (...args: Parameters<typeof host.ports.runNativeChild>) => {
          const input = args[0];
          const isWriter = input.childSessionId.includes(':draft-writer-agent:');
          if (isWriter) expect(input.toolErrorPolicy).toBe('three-consecutive-all-error-rounds');
          const result = await host.ports.runNativeChild(
            {
              ...input,
              onEvent: (event) => {
                if (isWriter) events.push(event);
                input.onEvent?.(event);
              },
            },
            args[1],
          );
          if (isWriter) childResults.push(result);
          return result;
        },
      };
      const generate = vi.fn(async () => ({
        content: JSON.stringify({
          title: 'Fixture draft',
          text: 'A finite offline draft.',
          wordCount: 20,
          chapterId: 'chapter-1',
        }),
        finishReason: 'stop' as const,
      }));
      const workflow = createWorkflowRuntime({ nativeDialogue: ports, generate });
      const parent = await workflow.createSession({ agentName: 'creative-director', projectPath });
      const running = liveChapterRunner(workflow, host, projectPath)(
        parent.id,
        {
          scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
          chapter_brief_input: {
            episodeId: 'ep1',
            brief: { goal: 'Fixture chapter', tone: 'plain' },
          },
          chapter_brief: { episodeId: 'ep1', goal: 'Fixture chapter', tone: 'plain' },
          settings_context: 'Offline settings',
          promise_registry: { promises: [], beats: [], version: 0 },
        },
        coldCase ? { mode: { pauseStages: ['draft'], escalateMode: 'ask' } } : undefined,
      );
      const summary = negative
        ? await running.catch((error) => ({ status: 'error', errors: [String(error)] }))
        : await running;
      if (negative) {
        expect(summary.status).toBe('error');
        expect(fallbackCalls).toBe(0);
        expect(generate).not.toHaveBeenCalled();
        const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          const rows = db
            .prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid')
            .all() as Array<{ attempt_id: string; model_id: string }>;
          expect(
            rows.filter((row) =>
              retainedAttempts!.some((old) => old.attempt_id === row.attempt_id),
            ),
          ).toEqual(retainedAttempts);
          expect(rows.filter((row) => row.model_id === MODEL.modelId)).toEqual(
            retainedAttempts!.filter((row) => row.model_id === MODEL.modelId),
          );
        } finally {
          db.close();
        }
        await cancelling;
        return;
      }
      expect(summary.status, JSON.stringify({ summary, fallbackRefusals })).toBe(
        coldCase ? 'paused' : 'completed',
      );
      expect(requests).toBe(3);
      expect(childResults).toEqual([
        {
          status: 'error',
          error: 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds',
        },
      ]);
      expect(events.filter((event) => event.kind === 'assistant')).toHaveLength(3);
      expect(events.filter((event) => event.kind === 'tool')).toHaveLength(3);
      expect(observed.artifacts.readonly_tool_failure).toMatchObject({
        error: true,
        code: 'readonly_tool_failure',
      });
      expect(fallbackCalls).toBe(1);
      expect(checkpointTransitions).toBe(observed.member ? 1 : 0);
      expect(generate).not.toHaveBeenCalled();
      if (coldCase) {
        if (!('runId' in summary) || typeof summary.runId !== 'string')
          throw new Error('qualified paused run missing');
        const before = await host.ports.readNativeChapterCheckpoint!({
          projectPath,
          parentSessionId: parent.id,
          expectedRunId: summary.runId,
        });
        expect(before?.snapshot).toMatchObject({ status: 'paused' });
        await host.close();
        hosts.pop();
        const cold = await openClosureDialogueHost(options);
        hosts.push(cold);
        const after = await cold.ports.readNativeChapterCheckpoint!({
          projectPath,
          parentSessionId: parent.id,
          expectedRunId: summary.runId,
        });
        expect(after).toEqual(before);
        await cold.ports.consumeNativeChapterCheckpoint!({ checkpoint: after!.ref });
        expect(fallbackCalls).toBe(1);
        expect(requests).toBe(3);
      }
    },
  );
});
